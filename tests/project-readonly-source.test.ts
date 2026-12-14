import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, readdirSync, lstatSync, statSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir, constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

const helper = resolve('scripts/runtime/project-readonly-host.py');
const python = '/usr/bin/python3';
type Frame = Record<string, any>;
function py(code: string, args: string[] = []) {
  const result = spawnSync(python, ['-I', '-c', code, ...args], { encoding: 'utf8', timeout: 8000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function workspace(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'hydra-r5-host-'));
  const root = join(base, 'project'); mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, root };
}
class Client {
  readonly process: ChildProcessWithoutNullStreams;
  readonly ended: Promise<{code: number | null; signal: NodeJS.Signals | null}>;
  private frames: Frame[] = [];
  private waiters: Array<{resolve(v: Frame): void; reject(e: Error): void}> = [];
  private sequence = 0;
  stderr = '';
  constructor(root: string, device?: number, inode?: number) {
    const info = statSync(root);
    this.process = spawn(python, ['-I', '-u', helper, root, String(device ?? info.dev), String(inode ?? info.ino)], { stdio: 'pipe' });
    let pending = '';
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => {
      pending += chunk;
      for (let index; (index = pending.indexOf('\n')) >= 0;) {
        const frame = JSON.parse(pending.slice(0, index)); pending = pending.slice(index + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(frame); else this.frames.push(frame);
      }
    });
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', chunk => { this.stderr += chunk; });
    this.ended = new Promise(resolve => this.process.once('close', (code, signal) => {
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`helper closed: ${code}/${signal}`));
      resolve({code, signal});
    }));
  }
  next(): Promise<Frame> {
    const value = this.frames.shift();
    if (value) return Promise.resolve(value);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('helper response timeout')), 8000);
      this.waiters.push({resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); }});
    });
  }
  async request(op: string, args: Frame = {}) {
    const id = `r${++this.sequence}`;
    this.process.stdin.write(`${JSON.stringify({id, op, ...args})}\n`);
    const frame = await this.next(); assert.equal(frame.id, id);
    if (frame.error) {
      assert.equal(typeof frame.error.name, 'string');
      assert.ok(Object.hasOwn(osConstants.errno, frame.error.name));
      assert.equal((osConstants.errno as Record<string,number>)[frame.error.name], frame.error.errno);
    }
    return frame;
  }
  async stop() {
    assert.deepEqual((await this.request('stop')).result, {stopped: true});
    assert.deepEqual(await this.next(), {type: 'closed', childrenExited: true});
    assert.deepEqual(await this.ended, {code: 0, signal: null});
    assert.equal(this.stderr, '');
  }
}
async function client(t: TestContext, root: string) {
  const c = new Client(root);
  t.after(async () => {
    if (c.process.exitCode === null && c.process.signalCode === null) c.process.kill('SIGTERM');
    await c.ended;
  });
  const ready = await c.next();
  assert.equal(ready.protocol, 'project-fs-ro-v1');
  assert.equal(ready.sqlite, 'locked-delete-v1');
  assert.deepEqual(ready.limits, {readBytes: 65536, handles: 256, entries: 4096});
  return c;
}
async function read(c: Client, path: string) {
  const opened = await c.request('open', {path});
  assert.ok(opened.result, JSON.stringify(opened));
  const data = await c.request('read', {handle: opened.result.handle, size: 65536, offset: 0});
  assert.ok(data.result, JSON.stringify(data));
  await c.request('close', {handle: opened.result.handle});
  return Buffer.from(data.result.dataBase64, 'base64').toString();
}
function metadata(root: string): unknown {
  const records: unknown[] = [];
  function visit(path: string, relative: string) {
    const s = lstatSync(path, {bigint: true});
    records.push({path: relative, device: String(s.dev), inode: String(s.ino), mode: String(s.mode), nlink: String(s.nlink),
      size: String(s.size), mtime: String(s.mtimeNs), ctime: String(s.ctimeNs),
      ...(s.isFile() ? {sha: createHash('sha256').update(readFileSync(path)).digest('hex')} : {})});
    if (s.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name), `${relative}/${name}`);
  }
  visit(root, ''); return records;
}
function database(path: string) {
  py('import sqlite3,sys\nc=sqlite3.connect(sys.argv[1]); c.execute("create table orders(id integer)"); c.executemany("insert into orders values (?)",[(3,),(7,),(19,)]); c.commit(); c.close()', [path]);
}
function writerStatus(path: string) {
  return py('import sqlite3,sys\nc=sqlite3.connect(sys.argv[1],timeout=0)\ntry:\n c.execute("begin immediate"); print("writable"); c.rollback()\nexcept sqlite3.OperationalError:\n print("busy")\nfinally:\n c.close()', [path]);
}

test('RO helper reads native bytes and hidden files without project mutation or a marker', async t => {
  const {root} = workspace(t); mkdirSync(join(root, 'nested')); writeFileSync(join(root, 'nested/data.txt'), 'native bytes\n'); writeFileSync(join(root, '.config'), 'visible configuration');
  const before = metadata(root); const c = await client(t, root);
  assert.equal(await read(c, 'nested/data.txt'), 'native bytes\n');
  assert.equal(await read(c, '.config'), 'visible configuration');
  const entries = (await c.request('list', {path: ''})).result.entries;
  assert.deepEqual(entries, [{name: '.config', kind: 'file'}, {name: 'nested', kind: 'directory'}]);
  const rootInfo = (await c.request('stat', {path: ''})).result;
  assert.equal(rootInfo.kind, 'directory'); assert.equal(rootInfo.mode & 0o222, 0);
  await c.stop(); assert.deepEqual(metadata(root), before);
});

test('root FD pins the original object across root rename and an identical replacement directory', async t => {
  const {base, root} = workspace(t); writeFileSync(join(root, 'item'), 'original');
  const c = await client(t, root); const moved = join(base, 'moved'); renameSync(root, moved);
  mkdirSync(root); writeFileSync(join(root, 'item'), 'original');
  assert.equal(await read(c, 'item'), 'original');
  writeFileSync(join(root, 'item'), 'replacement must not be read');
  writeFileSync(join(moved, 'item'), 'actual pinned object update');
  assert.equal(await read(c, 'item'), 'actual pinned object update');
  await c.stop();
});

test('root FD survives parent rename without resolving a new pathname', async t => {
  const {base, root} = workspace(t); const parent = join(root, 'parent'); mkdirSync(parent); const project = join(parent, 'child'); mkdirSync(project); writeFileSync(join(project, 'x'), 'pinned');
  const c = await client(t, project); renameSync(parent, join(base, 'parent-moved'));
  mkdirSync(parent); mkdirSync(project); writeFileSync(join(project, 'x'), 'wrong');
  assert.equal(await read(c, 'x'), 'pinned'); await c.stop();
});

test('path escape, links, special files and unsupported listing entries fail closed', async t => {
  const {base, root} = workspace(t); writeFileSync(join(base, 'secret'), 'synthetic outside value'); writeFileSync(join(root, 'ordinary'), 'ok');
  symlinkSync('../secret', join(root, 'external')); symlinkSync('ordinary', join(root, 'internal')); linkSync(join(root, 'ordinary'), join(root, 'hard'));
  py('import os,sys; os.mkfifo(sys.argv[1])', [join(root, 'fifo')]);
  const c = await client(t, root);
  for (const path of ['../secret', '/secret', './ordinary', 'a//b', 'a\\b', 'x\u0000y', 'external', 'internal', 'hard', 'fifo']) {
    const response = await c.request('open', {path}); assert.ok(response.error, path); assert.equal(JSON.stringify(response).includes('synthetic outside value'), false);
  }
  const entries = (await c.request('list', {path: ''})).result.entries;
  assert.ok(entries.every((v: Frame) => v.kind === 'unsupported')); await c.stop();
});

test('stale file handles cannot supply an externally replaced or changed file as current', async t => {
  const {root} = workspace(t); writeFileSync(join(root, 'x'), 'first'); const c = await client(t, root);
  const handle = (await c.request('open', {path: 'x'})).result.handle;
  renameSync(join(root, 'x'), join(root, 'old')); writeFileSync(join(root, 'x'), 'second');
  const held = (await c.request('stat', {handle})).result;
  assert.equal(held.inode, String(statSync(join(root, 'old')).ino));
  assert.equal((await c.request('read', {handle, size: 8, offset: 0})).error.code, 'entry_identity_changed');
  assert.equal(await read(c, 'x'), 'second');
  const next = (await c.request('open', {path: 'x'})).result.handle; writeFileSync(join(root, 'x'), 'changed');
  assert.equal((await c.request('read', {handle: next, size: 8, offset: 0})).error.code, 'file_changed'); await c.stop();
});

test('unknown/write operations, extra fields, read ranges and close identities do not mutate', async t => {
  const {root} = workspace(t); writeFileSync(join(root, 'x'), 'stable'); const before = metadata(root); const c = await client(t, root);
  assert.equal((await c.request('write', {path: 'x', data: 'bad'})).error.code, 'unknown_operation');
  assert.equal((await c.request('open', {path: 'x', flags: 'rw'})).error.code, 'invalid_fields');
  const handle = (await c.request('open', {path: 'x'})).result.handle;
  for (const args of [{size: 65537, offset: 0}, {size: 1, offset: -1}, {size: 1, offset: 0.5}, {size: 0, offset: 0}, {size: true, offset: 0}]) {
    assert.equal((await c.request('read', {handle, ...args})).error.code, 'invalid_read');
  }
  assert.equal((await c.request('stat', {path: 'x', handle})).error.code, 'invalid_fields');
  await c.request('close', {handle}); assert.equal((await c.request('close', {handle})).error.code, 'unknown_handle');
  await c.stop(); assert.deepEqual(metadata(root), before);
});

test('read size and parallel queued request IDs remain bounded and exact', async t => {
  const {root} = workspace(t); writeFileSync(join(root, 'bytes'), Buffer.alloc(70000, 73)); const c = await client(t, root);
  const handle = (await c.request('open', {path: 'bytes'})).result.handle;
  for (let i = 0; i < 12; i++) c.process.stdin.write(`${JSON.stringify({id: `batch${i}`, op: 'read', handle, size: 65536, offset: i})}\n`);
  for (let i = 0; i < 12; i++) { const r = await c.next(); assert.equal(r.id, `batch${i}`); assert.equal(Buffer.from(r.result.dataBase64, 'base64').length, 65536); }
  await c.stop();
});

test('256 open handles and 4096 directory entries are hard limits, not truncation', async t => {
  const {root} = workspace(t); writeFileSync(join(root, 'x'), 'x'); const c = await client(t, root); const handles: string[] = [];
  for (let i = 0; i < 256; i++) handles.push((await c.request('open', {path: 'x'})).result.handle);
  assert.equal((await c.request('open', {path: 'x'})).error.code, 'handle_limit');
  await c.request('close', {handle: handles[0]}); assert.ok((await c.request('open', {path: 'x'})).result);
  mkdirSync(join(root, 'large')); for (let i = 0; i < 4097; i++) writeFileSync(join(root, 'large', `f${i}`), '');
  assert.equal((await c.request('list', {path: 'large'})).error.code, 'directory_limit'); await c.stop();
});

test('wrong root identity and symlink root never produce ready', async t => {
  const {base, root} = workspace(t); const c = new Client(root, statSync(root).dev, statSync(root).ino + 1);
  assert.deepEqual(await c.ended, {code: 2, signal: null});
  const link = join(base, 'link'); symlinkSync(root, link); const linked = new Client(link);
  assert.deepEqual(await linked.ended, {code: 2, signal: null});
});

test('duplicate request identity is rejected and cannot replay a file operation', async t => {
  const {root} = workspace(t); const c = await client(t, root);
  const line = JSON.stringify({id: 'same', op: 'stat', path: ''}) + '\n'; c.process.stdin.write(line + line);
  assert.ok((await c.next()).result); assert.equal((await c.next()).error.code, 'request_identity');
  assert.deepEqual(await c.ended, {code: 2, signal: null});
});

test('SQLite DELETE read owns a separate POSIX keeper until lease EOF, despite other same-inode closes', async t => {
  const {root} = workspace(t); const db = join(root, 'orders.db'); database(db); const before = metadata(root); const c = await client(t, root);
  assert.equal((await c.request('open', {path: 'orders.db'})).result.stat.kind, 'file');
  assert.equal(writerStatus(db), 'busy');
  for (let i = 0; i < 4; i++) { assert.ok((await c.request('stat', {path: 'orders.db'})).result); assert.ok((await read(c, 'orders.db')).startsWith('SQLite format 3')); }
  assert.equal(writerStatus(db), 'busy');
  assert.equal(py('import sqlite3,sys\nc=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True); print(c.execute("select count(*) from orders").fetchone()[0]); c.close()', [db]), '3');
  c.process.stdin.end(); assert.deepEqual(await c.next(), {type: 'closed', childrenExited: true}); assert.deepEqual(await c.ended, {code: 0, signal: null});
  assert.equal(writerStatus(db), 'writable'); assert.deepEqual(metadata(root), before);
});

test('SQLite actual active writer is rejected; a later open can lock after rollback', async t => {
  const {root} = workspace(t); const db = join(root, 'orders.db'); database(db);
  const writer = spawn(python, ['-I', '-u', '-c', 'import sqlite3,sys\nc=sqlite3.connect(sys.argv[1]); c.execute("begin immediate"); print("ready",flush=True); sys.stdin.readline(); c.rollback(); c.close()', db], {stdio: 'pipe'});
  const writerExit = new Promise(resolve => writer.once('close', resolve)); t.after(async () => { writer.stdin.end(); await writerExit; });
  await new Promise<void>((resolve, reject) => { writer.stdout.once('data', () => resolve()); writer.once('error', reject); });
  const c = await client(t, root); assert.equal((await c.request('open', {path: 'orders.db'})).error.code, 'sqlite_writer_active');
  writer.stdin.end(); await writerExit; assert.ok((await c.request('open', {path: 'orders.db'})).result); await c.stop();
});

test('SQLite WAL header, WAL/SHM and journal sidecars are explicitly unsupported without source writes', async t => {
  const {root} = workspace(t);
  for (const suffix of ['-wal', '-shm', '-journal']) { const name = `db${suffix}.sqlite`; database(join(root, name)); writeFileSync(join(root, name + suffix), 'synthetic unsupported sidecar'); }
  const wal = join(root, 'wal.db'); database(wal); py('import sqlite3,sys\nc=sqlite3.connect(sys.argv[1]); c.execute("pragma journal_mode=wal"); c.close()', [wal]);
  const before = metadata(root); const c = await client(t, root);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const name = `db${suffix}.sqlite`;
    assert.equal((await c.request('open', {path: name})).error.code, 'sqlite_sidecar_unsupported');
    assert.equal((await c.request('open', {path: name + suffix})).error.code, 'sqlite_sidecar_unsupported');
  }
  assert.equal((await c.request('open', {path: 'wal.db'})).error.code, 'sqlite_format_unsupported');
  await c.stop(); assert.deepEqual(metadata(root), before);
});

test('SQLite source modification and sidecar introduction are rechecked before serving bytes', async t => {
  const {root} = workspace(t); database(join(root, 'orders.db')); const c = await client(t, root);
  const handle = (await c.request('open', {path: 'orders.db'})).result.handle;
  writeFileSync(join(root, 'orders.db-journal'), 'synthetic external journal');
  assert.equal((await c.request('read', {handle, size: 100, offset: 0})).error.code, 'sqlite_sidecar_unsupported'); await c.stop();
});

test('SIGTERM confirms keeper exit and releases a real SQLite writer only after helper closure', async t => {
  const {root} = workspace(t); const db = join(root, 'orders.db'); database(db); const c = await client(t, root);
  await c.request('open', {path: 'orders.db'}); assert.equal(writerStatus(db), 'busy');
  c.process.kill('SIGTERM'); assert.deepEqual(await c.next(), {type: 'closed', childrenExited: true});
  assert.deepEqual(await c.ended, {code: 0, signal: null}); assert.equal(writerStatus(db), 'writable');
});

test('cross-device entry policy is enforced independently of pathname (synthetic unit boundary)', () => {
  const code = 'import importlib.util,os,tempfile,sys\ns=importlib.util.spec_from_file_location("ro",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\nwith tempfile.TemporaryDirectory(prefix="hydra-r5-device-") as d:\n p=os.path.join(d,"x"); open(p,"wb").write(b"x"); st=os.stat(d); obj=m.ReadOnlyProject(d,st.st_dev,st.st_ino); obj.device+=1\n try:\n  obj.open_path("x"); raise AssertionError("cross-device was admitted")\n except m.Rejected as e:\n  assert e.code=="mount_boundary"\n finally:\n  obj.shutdown()\nprint("passed")';
  assert.equal(py(code, [helper]), 'passed');
});

test('unexpected SQLite keeper death is a fatal read refusal, never unlocked successful bytes', () => {
  const code = 'import importlib.util,os,tempfile,sys,sqlite3\ns=importlib.util.spec_from_file_location("ro",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\nwith tempfile.TemporaryDirectory(prefix="hydra-r5-keeper-") as d:\n db=os.path.join(d,"x.db"); c=sqlite3.connect(db); c.execute("create table x(v)"); c.commit(); c.close(); st=os.stat(d); obj=m.ReadOnlyProject(d,st.st_dev,st.st_ino)\n try:\n  h=obj.opening("x.db")["handle"]; p=next(iter(obj.keepers.values())); p.kill(); p.wait(timeout=2)\n  try:\n   obj.reading(h,64,0); raise AssertionError("lost keeper admitted read")\n  except m.Rejected as e:\n   assert e.code=="sqlite_lock_lost"\n finally:\n  obj.shutdown()\nprint("passed")';
  assert.equal(py(code, [helper]), 'passed');
});

test('SQLite 16-database guard limit is explicit and stop releases every keeper', async t => {
  const {root} = workspace(t);
  py('import sqlite3,sys,os\nfor i in range(17):\n c=sqlite3.connect(os.path.join(sys.argv[1],str(i)+".db")); c.execute("create table x(v)"); c.commit(); c.close()', [root]);
  const c = await client(t, root);
  for (let i = 0; i < 16; i++) { const h = (await c.request('open', {path: `${i}.db`})).result.handle; await c.request('close', {handle: h}); }
  assert.equal((await c.request('open', {path: '16.db'})).error.code, 'sqlite_database_limit');
  assert.equal(writerStatus(join(root, '0.db')), 'busy'); await c.stop();
  for (let i = 0; i < 16; i++) assert.equal(writerStatus(join(root, `${i}.db`)), 'writable');
});

test('malformed or oversized transport frames terminate instead of accepting partial requests', async t => {
  const {root} = workspace(t);
  for (const line of ['{invalid json}\n', JSON.stringify({id: 'large', op: 'stat', path: 'x'.repeat(140000)}) + '\n']) {
    const c = await client(t, root); c.process.stdin.write(line);
    assert.deepEqual(await c.ended, {code: 2, signal: null});
  }
});

test('cancellation during keeper spawn and repeated cancellation during cleanup cannot orphan locks', () => {
  const code = [
    'import importlib.util,os,tempfile,sys,sqlite3,signal',
    's=importlib.util.spec_from_file_location("ro",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)',
    'with tempfile.TemporaryDirectory(prefix="hydra-r5-signal-") as d:',
    ' db=os.path.join(d,"x.db"); c=sqlite3.connect(db); c.execute("create table x(v)"); c.commit(); c.close(); st=os.stat(d)',
    ' obj=m.ReadOnlyProject(d,st.st_dev,st.st_ino); children=[]; original=m.subprocess.Popen',
    ' def cancel(*args): raise m.StopRequested()',
    ' signal.signal(signal.SIGTERM,cancel)',
    ' def spawning(*args,**kwargs):',
    '  child=original(*args,**kwargs); children.append(child); os.kill(os.getpid(),signal.SIGTERM); return child',
    ' m.subprocess.Popen=spawning',
    ' try:',
    '  try: obj.opening("x.db"); raise AssertionError("pending cancellation lost")',
    '  except m.StopRequested: pass',
    '  end=obj.end_keeper',
    '  def repeated(child): os.kill(os.getpid(),signal.SIGTERM); end(child)',
    '  obj.end_keeper=repeated; obj.shutdown()',
    '  assert children and all(p.poll() is not None for p in children)',
    '  c=sqlite3.connect(db,timeout=0); c.execute("begin immediate"); c.rollback(); c.close()',
    ' finally:',
    '  for child in children:',
    '   if child.poll() is None: child.stdin.close(); child.kill(); child.wait(timeout=2)',
    'print("passed")',
  ].join('\n');
  assert.equal(py(code, [helper]), 'passed');
});

test('known special entries are rejected before opening their descriptor', () => {
  const code = [
    'import importlib.util,os,tempfile,sys',
    's=importlib.util.spec_from_file_location("ro",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m)',
    'with tempfile.TemporaryDirectory(prefix="hydra-r5-preopen-") as d:',
    ' os.mkfifo(os.path.join(d,"pipe")); st=os.stat(d); obj=m.ReadOnlyProject(d,st.st_dev,st.st_ino); original=m.os.open; attempts=[]',
    ' def observed(*args,**kwargs): attempts.append(args); return original(*args,**kwargs)',
    ' m.os.open=observed',
    ' try:',
    '  try: obj.open_path("pipe"); raise AssertionError("special file admitted")',
    '  except m.Rejected as e: assert e.code=="unsupported_entry"',
    '  assert not attempts',
    ' finally: obj.shutdown()',
    'print("passed")',
  ].join('\n');
  assert.equal(py(code, [helper]), 'passed');
});

test('absent SQLite sidecar probes keep ENOENT for normal mode=ro DELETE queries', async t => {
  const {root} = workspace(t); database(join(root, 'orders.db')); const c = await client(t, root);
  const before = metadata(root);
  const handle = (await c.request('open', {path: 'orders.db'})).result.handle;
  for (const suffix of ['-journal', '-wal', '-shm']) {
    for (const op of ['stat', 'open']) {
      const result = await c.request(op, {path: `orders.db${suffix}`});
      assert.equal(result.error.name, 'ENOENT');
    }
  }
  assert.ok((await c.request('read', {handle, size: 100, offset: 0})).result);
  await c.stop(); assert.deepEqual(metadata(root), before);
});
