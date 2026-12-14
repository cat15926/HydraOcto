"""Local synthetic SQLite rejection lifetime; no VM or model."""
import base64,errno,hashlib,importlib.util,json,os,shutil,signal,sqlite3,subprocess,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
HELPER=Path(__file__).resolve().parents[1]/'scripts/runtime/project-readonly-host.py'
spec=importlib.util.spec_from_file_location('ro_rejection',HELPER);host=importlib.util.module_from_spec(spec);spec.loader.exec_module(host)
def database(path,mode='DELETE'):
    db=sqlite3.connect(path)
    try:
        assert db.execute('PRAGMA journal_mode='+mode).fetchone()[0]==mode.lower()
        db.execute('CREATE TABLE orders(amount INTEGER)');db.execute('INSERT INTO orders VALUES(17)');db.commit()
        if mode=='WAL':db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()
    finally:db.close()
    if mode=='WAL':
        for suffix in ('-wal','-shm'):Path(str(path)+suffix).unlink(missing_ok=True)
def writable(path):
    db=sqlite3.connect(path,timeout=0)
    try:db.execute('BEGIN IMMEDIATE');db.rollback()
    finally:db.close()
def convert_delete(path):
    db=sqlite3.connect(path,timeout=0)
    try:assert db.execute('PRAGMA journal_mode=DELETE').fetchone()[0]=='delete'
    finally:db.close()
def digest(path):return hashlib.sha256(path.read_bytes()).hexdigest()
class RejectionLifetime(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='r5-sqlite-rejection-');self.root=Path(self.temp.name);info=self.root.stat();self.project=host.ReadOnlyProject(str(self.root),info.st_dev,info.st_ino);self.clean=False
        self.signals={s:signal.getsignal(s) for s in (signal.SIGTERM,signal.SIGINT)}
    def tearDown(self):
        try:
            if not self.clean:
                try:self.project.shutdown()
                except host.Rejected:
                    if not self.project.cleanup_uncertain:raise
        finally:
            for sig,handler in self.signals.items():signal.signal(sig,handler)
            self.temp.cleanup()
    def rejected(self,call,code):
        with self.assertRaises(host.Rejected) as caught:call()
        self.assertEqual(caught.exception.code,code)
    def test_sixteen_wal_rejections_reclaim_capacity_and_real_sqlite_locks(self):
        for n in range(16):database(self.root/('wal-%s.db'%n),'WAL')
        database(self.root/'normal.db');before={p.name:digest(p) for p in self.root.iterdir()}
        for n in range(16):
            self.rejected(lambda:self.project.opening('wal-%s.db'%n),'sqlite_format_unsupported');self.assertEqual(self.project.keepers,{});self.assertEqual(self.project.handles,{})
        result=self.project.opening('normal.db');self.assertIn(result['handle'],self.project.handles)
        self.assertEqual(before,{p.name:digest(p) for p in self.root.iterdir()})
        for n in range(16):convert_delete(self.root/('wal-%s.db'%n))
    def test_sidecar_rejections_release_new_lock(self):
        path=self.root/'orders.db';database(path);before=digest(path)
        for suffix in ('-wal','-shm','-journal'):
            sidecar=self.root/(path.name+suffix);sidecar.write_bytes(b'synthetic')
            self.rejected(lambda:self.project.opening(path.name),'sqlite_sidecar_unsupported');self.assertEqual(self.project.keepers,{});self.assertEqual(self.project.handles,{})
            sidecar.unlink();writable(path)
        self.assertEqual(digest(path),before)
    def test_directory_replacement_releases_original_inode_new_keeper(self):
        parent=self.root/'dbs';parent.mkdir();database(parent/'orders.db');original=self.project.current;changed=False
        def replace_once(name,info):
            nonlocal changed
            if not changed:changed=True;parent.rename(self.root/'old-dbs');shutil.copytree(self.root/'old-dbs',parent)
            return original(name,info)
        with patch.object(self.project,'current',replace_once):self.rejected(lambda:self.project.opening('dbs/orders.db'),'entry_identity_changed')
        self.assertEqual(self.project.keepers,{});self.assertEqual(self.project.handles,{})
        writable(self.root/'old-dbs/orders.db');writable(parent/'orders.db')
    def test_attributes_failure_cannot_publish_handle_or_retain_new_keeper(self):
        path=self.root/'orders.db';database(path)
        with patch.object(host,'attributes',side_effect=host.Rejected(errno.EOVERFLOW,'file_size')):self.rejected(lambda:self.project.opening(path.name),'file_size')
        self.assertEqual(self.project.keepers,{});self.assertEqual(self.project.handles,{});writable(path)
        handle=self.project.opening(path.name)['handle'];self.assertEqual(len(self.project.handles),1)
        self.assertEqual(base64.b64decode(self.project.reading(handle,16,0)['dataBase64']),host.SQLITE_MAGIC)
    def test_oserror_after_lock_acquisition_reclaims_new_keeper(self):
        path=self.root/'orders.db';database(path)
        with patch.object(self.project,'current',side_effect=OSError(errno.EACCES,'synthetic')):
            with self.assertRaises(OSError):self.project.opening(path.name)
        self.assertEqual(self.project.keepers,{});self.assertEqual(self.project.handles,{});writable(path)
    def test_failed_second_open_keeps_successful_lease_even_after_handle_close(self):
        for closed in (False,True):
            with self.subTest(handle_already_closed=closed):
                path=self.root/('orders-%s.db'%closed);database(path);handle=self.project.opening(path.name)['handle'];key=host.identity(path.stat());keeper=self.project.keepers[key]
                if closed:self.project.close_handle(handle)
                with patch.object(host,'attributes',side_effect=host.Rejected(errno.EOVERFLOW,'file_size')):self.rejected(lambda:self.project.opening(path.name),'file_size')
                self.assertIs(self.project.keepers[key],keeper);self.assertIsNone(keeper.poll())
                with self.assertRaises(sqlite3.OperationalError):writable(path)
                if not closed:self.assertEqual(base64.b64decode(self.project.reading(handle,16,0)['dataBase64']),host.SQLITE_MAGIC)
        self.project.shutdown();self.clean=True
        for path in self.root.glob('*.db'):writable(path)
    def test_read_sidecar_rejection_preserves_prior_keeper_and_handle(self):
        path=self.root/'orders.db';database(path);handle=self.project.opening(path.name)['handle'];key=host.identity(path.stat());keeper=self.project.keepers[key]
        sidecar=self.root/'orders.db-wal';sidecar.write_bytes(b'blocked');self.rejected(lambda:self.project.reading(handle,16,0),'sqlite_sidecar_unsupported')
        self.assertIs(self.project.keepers[key],keeper);self.assertIn(handle,self.project.handles);sidecar.unlink()
        with self.assertRaises(sqlite3.OperationalError):writable(path)
        self.assertEqual(base64.b64decode(self.project.reading(handle,16,0)['dataBase64']),host.SQLITE_MAGIC)
    def test_unknown_cleanup_stays_tracked_fatal_and_never_claims_closed(self):
        path=self.root/'wal.db';database(path,'WAL')
        with patch.object(self.project,'end_keeper',side_effect=subprocess.TimeoutExpired('synthetic keeper',2)):self.rejected(lambda:self.project.opening(path.name),'teardown_unconfirmed')
        self.assertTrue(self.project.cleanup_uncertain);self.assertEqual(len(self.project.keepers),1);self.assertEqual(self.project.handles,{})
        keeper=next(iter(self.project.keepers.values()));self.assertIsNone(keeper.poll())
        self.rejected(lambda:self.project.request({'id':'next','op':'stat','path':path.name}),'teardown_unconfirmed')
        with self.assertRaises(sqlite3.OperationalError):convert_delete(path)
        self.rejected(self.project.shutdown,'teardown_unconfirmed');self.clean=True
        self.assertIsNotNone(keeper.returncode);self.assertFalse(self.project.closed);convert_delete(path)
    def test_refusal_returns_only_after_exact_child_wait(self):
        path=self.root/'wal.db';database(path,'WAL');started=[];real=host.subprocess.Popen
        def spawn(*a,**kw):p=real(*a,**kw);started.append(p);return p
        with patch.object(host.subprocess,'Popen',spawn):self.rejected(lambda:self.project.opening(path.name),'sqlite_format_unsupported')
        self.assertEqual(len(started),1);self.assertEqual(started[0].returncode,0);self.assertTrue(started[0].stdin.closed);self.assertTrue(started[0].stdout.closed);self.assertEqual(self.project.keepers,{})
    def test_sigterm_during_failed_open_rollback_cannot_orphan_or_skip_wait(self):
        path=self.root/'wal.db';database(path,'WAL');info=self.root.stat()
        program=r"""
import importlib.util,os,signal,sys
spec=importlib.util.spec_from_file_location('ro_signal',sys.argv[1]);h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h)
original=h.ReadOnlyProject.end_keeper
def stop_during_wait(keeper):
    os.kill(os.getpid(),signal.SIGTERM)
    original(keeper)
    os.kill(os.getpid(),signal.SIGTERM)
h.ReadOnlyProject.end_keeper=staticmethod(stop_during_wait)
sys.argv=[sys.argv[1],*sys.argv[2:]]
sys.exit(h.main())
"""
        proc=subprocess.Popen([sys.executable,'-B','-c',program,str(HELPER),str(self.root),str(info.st_dev),str(info.st_ino)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            out,err=proc.communicate(json.dumps({'id':'failed-open','op':'open','path':'wal.db'})+'\n',timeout=8)
            self.assertEqual(proc.returncode,0,err)
            frames=[json.loads(line) for line in out.splitlines()]
            self.assertEqual([f.get('type') for f in frames],['ready','closed'])
            self.assertEqual(frames[-1],{'type':'closed','childrenExited':True})
            convert_delete(path)
        finally:
            if proc.poll() is None:proc.kill();proc.wait(timeout=3)
if __name__=='__main__':unittest.main()
