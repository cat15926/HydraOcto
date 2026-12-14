"""Local event-loop/stdio regression; no mounts, VM, CLI or model invocation."""
import asyncio
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch

RUNNER=Path(__file__).resolve().parents[1]/'scripts/runtime/project-vm-runner.py'
spec=importlib.util.spec_from_file_location('guest_startup',RUNNER)
guest=importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)
MOUNT='282 281 0:60 / /run/project-readonly-view ro,nosuid,nodev,noexec,relatime - fuse ReadOnlyProject ro,user_id=0,group_id=0,allow_other\n'

class MountMetadata(unittest.TestCase):
    def test_mountinfo_never_stats_fuse_and_requires_exact_identity(self):
        with patch.object(guest.Path,'read_text',return_value=MOUNT),patch.object(guest.os,'lstat',side_effect=AssertionError('must not stat FUSE')):
            self.assertTrue(guest.fuse_mount_ready('/run/project-readonly-view','ReadOnlyProject',True))
            self.assertFalse(guest.fuse_mount_ready('/run/project-readonly','ReadOnlyProject',True))
        for table in (MOUNT.replace(' - fuse ',' - virtiofs '),MOUNT.replace('ReadOnlyProject','Other'),MOUNT.replace(' ro,nosuid',' rw,nosuid'),MOUNT+MOUNT):
            with self.subTest(table=table),patch.object(guest.Path,'read_text',return_value=table),self.assertRaises(ValueError):
                guest.fuse_mount_ready('/run/project-readonly-view','ReadOnlyProject',True)

    def test_history_and_fd_view_retain_exact_fuse_readiness(self):
        for path,source,readonly in (('/run/project-history-view','History',False),('/run/project-fd-paths','project-fd-paths',True)):
            table=MOUNT.replace('/run/project-readonly-view',path).replace('ReadOnlyProject',source)
            with patch.object(guest.Path,'read_text',return_value=table):
                self.assertTrue(guest.fuse_mount_ready(path,source,readonly))

class Scheduling(unittest.IsolatedAsyncioTestCase):
    async def test_old_synchronous_ismount_blocks_same_loop_pump(self):
        release=threading.Event();pump=[]
        asyncio.get_running_loop().call_soon(lambda:pump.append('response'))
        watchdog=threading.Timer(.08,release.set);watchdog.start()
        def getattr_block(*args,**kwargs):
            release.wait(1)
            raise FileNotFoundError()
        try:
            with patch.object(guest.os,'lstat',side_effect=getattr_block):
                self.assertFalse(guest.os.path.ismount('/synthetic-fuse-root'))
            self.assertEqual(pump,[]) # timer/deadline/pump all share the blocked loop
            await asyncio.sleep(0)
            self.assertEqual(pump,['response'])
        finally:
            release.set();watchdog.join()

    async def test_threaded_metadata_allows_same_loop_request_response_pump(self):
        response=threading.Event();requested=threading.Event();trace=[]
        async def pump():
            while not requested.is_set(): await asyncio.sleep(.001)
            trace.append('host-response');response.set()
            await asyncio.Future()
        def blocking_stat():
            requested.set()
            if not response.wait(1): raise AssertionError('pump did not respond')
            return 'opened-original-fd'
        control=asyncio.create_task(pump())
        try:
            result=await asyncio.wait_for(guest.guarded_preparation(asyncio.to_thread(blocking_stat),[control]),1)
            self.assertEqual(result,'opened-original-fd');self.assertEqual(trace,['host-response'])
        finally:
            response.set();control.cancel();await asyncio.gather(control,return_exceptions=True)

    async def test_stop_wins_even_when_open_completed_same_turn(self):
        async def stopped(): return 125
        async def opened(): return 17
        control=asyncio.create_task(stopped());await control
        with self.assertRaisesRegex(ValueError,'stopped during preparation'):
            await guest.guarded_preparation(opened(),[control])

    async def test_service_failure_interrupts_pending_metadata(self):
        async def fault(): raise ValueError('synthetic service failure')
        control=asyncio.create_task(fault())
        with self.assertRaisesRegex(ValueError,'synthetic service failure'):
            await guest.guarded_preparation(asyncio.sleep(20),[control])

    async def test_sandbox_metadata_stop_does_not_wait_for_fuse_worker(self):
        entered=threading.Event();released=threading.Event()
        def samefile(*args):
            entered.set();released.wait(2);raise FileNotFoundError()
        async def stop():
            while not entered.is_set(): await asyncio.sleep(.001)
            return 125
        control=asyncio.create_task(stop());begin=time.monotonic()
        try:
            with patch.object(guest.os.path,'samefile',samefile),patch.object(guest.select,'select',return_value=([],[],[])):
                with self.assertRaisesRegex(ValueError,'stopped during preparation'):
                    await guest.guarded_preparation(guest.await_sandbox(17,23,42,'codex',Path('/synthetic/cli'),read_only=True),[control])
            self.assertLess(time.monotonic()-begin,.5)
        finally:
            released.set();await asyncio.gather(control,return_exceptions=True)

    async def test_cleanup_keeps_unopened_gate_intact_and_does_not_emit_tree_exit(self):
        r,w=os.pipe();os.set_blocking(r,False);trace=[]
        class Process:
            returncode=None
            def kill(self):
                os.fstat(w);trace.append('kill');self.returncode=-9
            async def wait(self): trace.append('wait');return self.returncode
        server=types.SimpleNamespace(close=lambda:trace.append('server-close'))
        try:
            with patch.object(guest,'emit',side_effect=AssertionError('cleanup cannot emit tree proof')):
                await guest.close_supervised_resources(server,[Process()],[])
            os.fstat(w)
            with self.assertRaises(BlockingIOError): os.read(r,1)
            self.assertEqual(trace,['server-close','kill','wait'])
        finally:
            os.close(r);os.close(w)

    async def test_full_ro_preparation_stop_drains_services_without_ready_or_gate_open(self):
        result=await synthetic_supervise('stop')
        self.assertIn('project_fs',result['frames'])
        self.assertIn('response',result['trace'])
        self.assertIn('kill',result['trace'])
        self.assertIn('wait',result['trace'])
        self.assertNotIn('ready',result['frames'])
        self.assertLess(result['elapsed'],1)
        self.assertEqual(result['native_starts'],0)

    async def test_actual_ten_second_mount_deadline_remains_reachable(self):
        result=await synthetic_supervise('timeout')
        self.assertGreaterEqual(result['elapsed'],9.8)
        self.assertLess(result['elapsed'],12)
        self.assertGreater(result['ticks'],100)
        self.assertIn('kill',result['trace']);self.assertIn('wait',result['trace'])
        self.assertNotIn('ready',result['frames']);self.assertEqual(result['native_starts'],0)

async def synthetic_supervise(mode):
    loop=asyncio.get_running_loop();holder={};trace=[];frames=[];started=threading.Event();released=threading.Event();native_starts=0;ticks=0
    class Writer:
        def write(self,payload):
            trace.append('response')
            if mode=='stop': loop.call_soon(holder['reader'].feed_data,b'{"type":"stop"}\n')
        async def drain(self): pass
        def close(self): trace.append('stdin-close')
    class Service:
        def __init__(self):
            self.stdin=Writer();self.stdout=asyncio.StreamReader();self.returncode=None
        def kill(self):
            trace.append('kill');self.returncode=-9;released.set();self.stdout.feed_eof()
        async def wait(self): trace.append('wait');return self.returncode
    service=Service()
    class Server:
        sockets=[types.SimpleNamespace(getsockname=lambda:('127.0.0.1',1))]
        def close(self): trace.append('server-close')
    async def connect(factory,_):
        protocol=factory();holder['reader']=protocol._stream_reader
        holder['reader'].feed_data(json.dumps({'type':'start','carrier':'codex','executor':'project-readonly-probe-v1','projectAccess':{'protocol':'project-fs-ro-v1'}}).encode()+b'\n')
        return None,protocol
    async def spawn(*args,**kwargs):
        nonlocal native_starts
        if '--project-readonly-service' not in args:
            native_starts+=1;raise AssertionError('native process must not start')
        return service
    def opened(path,*args,**kwargs):
        if path!='/run/project-readonly-view': raise AssertionError('unexpected open')
        started.set()
        loop.call_soon_threadsafe(service.stdout.feed_data,b'{"id":"fs:1","op":"stat","path":""}\n')
        released.wait(15)
        raise OSError('synthetic mount released by cleanup')
    def emit(frame):
        frames.append(frame['type'])
        if frame['type']=='project_fs':
            holder['reader'].feed_data(b'{"type":"project_fs_response","response":{"id":"fs:1","result":{"type":"directory"}}}\n')
    async def ticker():
        nonlocal ticks
        while True:
            ticks+=1;await asyncio.sleep(.005)
    tick=asyncio.create_task(ticker());begin=time.monotonic()
    try:
        with contextlib.ExitStack() as stack:
            for obj,name,value in ((guest,'prepare_mounts',lambda:None),(guest.os,'getpid',lambda:1),(guest,'libc_call',lambda *a:None),(guest.os,'mkdir',lambda *a:None),(guest.os,'open',opened),(guest,'launch_parameters',lambda *a:(Path('/synthetic/cli'),[],{})),(guest,'emit',emit)):
                stack.enter_context(patch.object(obj,name,value))
            stack.enter_context(patch.object(guest.os,'O_PATH',getattr(os,'O_PATH',0),create=True))
            stack.enter_context(patch.object(loop,'connect_read_pipe',connect))
            stack.enter_context(patch.object(guest.asyncio,'start_server',return_value=Server()))
            stack.enter_context(patch.object(guest.asyncio,'create_subprocess_exec',spawn))
            stack.enter_context(patch.object(guest.Path,'read_text',return_value=MOUNT if mode=='stop' else ''))
            with unittest.TestCase().assertRaises(TimeoutError if mode=='timeout' else ValueError):
                await guest.supervise(types.SimpleNamespace(read_only=True,device=1,inode=1),None)
    finally:
        released.set();tick.cancel();await asyncio.gather(tick,return_exceptions=True)
    return {'elapsed':time.monotonic()-begin,'trace':trace,'frames':frames,'ticks':ticks,'native_starts':native_starts}

class NamespaceExit(unittest.TestCase):
    def test_outer_waitpid_is_only_tree_proof_even_with_stuck_os_worker(self):
        program=r'''
import asyncio,importlib.util,json,os,select,sys,threading
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('runner',sys.argv[1]);r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
async def stuck(opts,fd):
    entered=threading.Event()
    def worker():
        entered.set();threading.Event().wait(60)
    asyncio.create_task(asyncio.to_thread(worker))
    while not entered.is_set(): await asyncio.sleep(.001)
    raise ValueError('synthetic FUSE deadline')
real_wait=os.waitpid
reaped=[]
def wait(pid,flags):
    result=real_wait(pid,flags);reaped.append(pid);return result
def emit(frame):
    if frame['type']=='exit': assert reaped and frame['treeExited'] is True
    print(json.dumps(frame),flush=True)
sys.argv=['runner','--project','/mnt/project','--device','1','--inode','1','--read-only','--nonce','synthetic']
with patch.object(r.sys,'platform','linux'),patch.object(r.os,'geteuid',return_value=0),patch.object(r,'libc_call'),patch.object(r.os,'pidfd_open',lambda pid:os.open('/dev/null',os.O_RDONLY),create=True),patch.object(r.select,'select',return_value=([],[],[])),patch.object(r,'supervise',stuck),patch.object(r.os,'waitpid',wait),patch.object(r,'emit',emit):
    code=r.main();assert code==125
'''
        begin=time.monotonic()
        result=subprocess.run([sys.executable,'-B','-c',program,str(RUNNER)],text=True,capture_output=True,timeout=3)
        self.assertEqual(result.returncode,0,result.stderr)
        frames=[json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([f['type'] for f in frames],['error','exit'])
        self.assertTrue(frames[-1]['treeExited']);self.assertEqual(frames[-1]['code'],125)
        self.assertLess(time.monotonic()-begin,2)

if __name__=='__main__': unittest.main()
