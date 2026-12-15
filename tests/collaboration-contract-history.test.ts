import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AppError, Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { ContractHistory } from '../server/collaboration/contract-history.js';

const long = '冻结历史「重复正文」🦋\n\t"first" \\second  e\u0301\r\n'.repeat(170);
const invalid = (e: unknown) => e instanceof AppError && e.code === 'contract_history_invalid';
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'contract-history-'));
  const path = join(directory, 'synthetic.sqlite');
  let owner = new Store(path);
  let store = new CollaborationStore(owner);
  t.after(() => { owner.close(); rmSync(directory, { recursive: true, force: true }); });
  const room = () => store.create({ requestId: randomUUID(), title: '快照', memberIds: ['codex', 'claude'], defaultMemberId: 'codex' }).conversation.id;
  const send = (cid: string, content: string) => store.send(cid, { content, requestId: randomUUID(), deliveryMode: 'next_turn' });
  const run = (cid: string, message: string) => {
    send(cid, message);
    const { id } = store.admitNext()!.invocations[0]!;
    const input = store.prepareInput(id);
    store.startInvocation(id);
    store.recordEvidence(id, { kind: 'accepted', detail: {} });
    store.recordEvidence(id, { kind: 'process_exit', detail: { confirmed: true } });
    store.finish(id, 'succeeded', '收到。');
    return { id, input };
  };
  const packed = (id: string) => JSON.parse(String(owner.db.prepare('SELECT value FROM cc_contracts WHERE invocation_id=?').get(id)!.value));
  const raw = (name: string) => owner.db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all();
  return { directory, path, room, run, send, packed, raw, get owner() { return owner; }, get store() { return store; },
    reopen() { owner.close(); owner = new Store(path); store = new CollaborationStore(owner); } };
}

test('only new large histories share frozen entries, preserving ordered contract and input bytes after restart', t => {
  const h = fixture(t), cid = h.room(), other = h.room();
  const first = h.run(cid, long);
  const inline = h.raw('cc_contracts');
  assert.equal(h.raw('cc_contract_history').length, 0);
  // Simulate a schema 22 installation, including a large captured input.
  h.owner.db.exec('DROP TABLE cc_contract_history; DROP TABLE cc_history_values; UPDATE cc_schema SET version=22');
  h.reopen();
  assert.equal(h.raw('cc_schema')[0].version, 23);
  assert.deepEqual(h.raw('cc_contracts'), inline);
  assert.deepEqual(h.store.input(first.id), first.input);

  const frozen = t.mock.method(ContractHistory.prototype, 'insert');
  const a = h.run(cid, '核对原文');
  const b = h.run(cid, '逐项复核');
  const c = h.run(cid, '说明结论');
  const byId = new Map(frozen.mock.calls.map(call => [call.arguments[1].invocationId, JSON.stringify(call.arguments[1])]));
  const previous = h.packed(a.id), current = h.packed(c.id);
  for (const field of ['historySnapshot', 'historySourceSnapshots']) {
    assert.equal(previous[field].format, 'room-history-v1');
    assert.deepEqual(current[field].ids.slice(0, previous[field].ids.length), previous[field].ids);
    assert.ok(previous[field].ids.length > 0);
  }
  assert(!JSON.stringify(current).includes('重复正文'));
  assert.equal(h.raw('cc_history_values').filter(r => String(r.value).includes('重复正文')).length, 1);
  assert.equal(h.raw('cc_contract_history').length, 3);
  const bytes = (value: string) => Buffer.byteLength(value);
  const storedBytes = h.raw('cc_contracts').slice(1).reduce((n, r) => n + bytes(String(r.value)), 0) +
    ['cc_history_values', 'cc_contract_history'].flatMap(h.raw).reduce((n, r) => n + bytes(JSON.stringify(r)), 0);
  assert(storedBytes < [...byId.values()].reduce((n, raw) => n + bytes(raw), 0));
  const before = h.raw('cc_contracts');
  h.reopen();
  for (const {id, input} of [a,b,c]) {
    assert.equal(JSON.stringify(h.store.contract(id)), byId.get(id));
    assert.deepEqual(h.store.input(id), input);
  }
  assert.deepEqual(h.raw('cc_contracts'), before);
  assert.deepEqual(h.store.detail(cid).contracts!.slice(1).map(c => JSON.stringify(c)), [...byId.values()]);
  // Later edits cannot turn a frozen snapshot into a read of the current message.
  h.owner.db.prepare("UPDATE cc_messages SET value=json_set(value,'$.content','changed') WHERE conversation_id=?").run(cid);
  assert.equal(JSON.stringify(h.store.contract(c.id)), byId.get(c.id));
  h.run(other, long);
  const outside = h.run(other, '只查看本房');
  const chat = h.store.chatContracts(cid, [outside.id, b.id, a.id]);
  assert.deepEqual(chat.map(c => c.invocationId), [a.id,b.id]);
  assert(!JSON.stringify(chat).includes('room-history-v1'));
  assert(!JSON.stringify(chat).includes('重复正文'));
  assert.equal(h.raw('cc_history_values').filter(r => String(r.value).includes('重复正文')).length, 2);
});

test('moved, reordered, missing or edited history cannot change frozen authority or become an inline fallback', t => {
  const h = fixture(t), cid = h.room(), other = h.room(), db = h.owner.db;
  h.run(cid, long);
  const a = h.run(cid, '检查');
  h.run(other, long);
  const b = h.run(other, '核对');
  const packed = h.packed(a.id), foreign = h.packed(b.id);
  const item = packed.historySnapshot.ids[0], otherItem = foreign.historySnapshot.ids[0];
  const update = db.prepare('UPDATE cc_contracts SET value=? WHERE invocation_id=?');
  const check = (tamper: () => void, headerInvalid = false) => {
    db.exec('SAVEPOINT corrupt');
    try {
      tamper();
      assert.throws(() => h.store.contract(a.id), invalid);
      assert.throws(() => h.store.detail(cid), invalid);
      if (headerInvalid) assert.throws(() => h.store.chatContracts(cid, [a.id]), invalid);
      assert.equal(h.store.contract(b.id).id, foreign.id);
    } finally { db.exec('ROLLBACK TO corrupt; RELEASE corrupt'); }
  };
  check(() => db.prepare('UPDATE cc_contract_history SET conversation_id=? WHERE contract_id=?').run(other, packed.id), true);
  check(() => db.prepare('DELETE FROM cc_contract_history WHERE contract_id=?').run(packed.id), true);
  check(() => update.run(JSON.stringify({ ...packed, historySnapshot: [] }), a.id), true);
  check(() => update.run(JSON.stringify({ ...packed, historySourceSnapshots: undefined }), a.id), true);
  check(() => update.run(JSON.stringify({ ...packed, historySnapshot: foreign.historySnapshot }), a.id), true);
  check(() => update.run(JSON.stringify({ ...packed, historySnapshot: { ...packed.historySnapshot, ids: [...packed.historySnapshot.ids].reverse() } }), a.id), true);
  check(() => db.prepare('DELETE FROM cc_history_values WHERE id=?').run(item));
  check(() => db.prepare('UPDATE cc_history_values SET conversation_id=? WHERE id=?').run(other, item));
  check(() => db.prepare("UPDATE cc_history_values SET field='historySourceSnapshots' WHERE id=?").run(item));
  check(() => db.prepare('UPDATE cc_history_values SET (value,digest)=(SELECT value,digest FROM cc_history_values WHERE id=?) WHERE id=?').run(otherItem, item));
  db.prepare("UPDATE cc_history_values SET value='{}' WHERE id=?").run(item);
  assert.throws(() => h.store.prepareInput(a.id), invalid);
  h.send(cid, '复用已损坏条目');
  assert.throws(() => h.store.admitNext(), invalid);
  assert.equal(h.store.invocations(cid).length, 2);
});

test('a failed history binding rolls back blobs, admission and consumption atomically', t => {
  const h = fixture(t), cid = h.room(), db = h.owner.db;
  h.run(cid, long);
  const { source } = h.send(cid, '新契约');
  db.exec("CREATE TRIGGER no_binding BEFORE INSERT ON cc_contract_history BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  assert.throws(() => h.store.admitNext(), /synthetic failure/);
  assert.equal(h.raw('cc_history_values').length, 0);
  assert.equal(h.raw('cc_contract_history').length, 0);
  assert.equal(h.raw('cc_contracts').length, 1);
  assert.equal(h.raw('cc_consumptions').length, 1);
  assert.equal(h.store.cooperation.queue(cid).sources[0]!.id, source.id);
  db.exec('DROP TRIGGER no_binding');
  assert.equal(h.store.admitNext()!.batch.sourceId, source.id);
  assert.equal(h.raw('cc_contract_history').length, 1);
});

function exportCopy(source: string, output: string) {
  return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'scripts/export-contract-schema22.ts',
    '--source', source, '--output', output], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
test('offline export restores exact schema 22 contracts without modifying the source or overwriting output', t => {
  const h = fixture(t), cid = h.room(), output = join(h.directory, 'compatible.sqlite');
  h.run(cid, long);
  h.run(cid, '结论');
  h.run(cid, '再附一例');
  const expected = h.raw('cc_contracts').map(row => ({...row, value: JSON.stringify(h.store.contract(String(row.invocation_id)))}));
  const messages = h.raw('cc_messages'), payloads = h.raw('cc_payloads');
  assert.throws(() => exportCopy(h.path, output), /Stop the owning service/);
  assert(!existsSync(output));
  h.owner.close();
  const before = readFileSync(h.path);
  const result = exportCopy(h.path, output);
  assert.equal(result.contracts, 3);
  assert.equal(result.expanded, 2);
  assert.deepEqual(readFileSync(h.path), before);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const read = new DatabaseSync(output, { readOnly: true });
  try {
    assert.equal(read.prepare('SELECT version FROM cc_schema').get()!.version, 22);
    assert.deepEqual(read.prepare('SELECT * FROM cc_contracts ORDER BY rowid').all().map(row => ({...row})), expected);
    assert.deepEqual(read.prepare('SELECT * FROM cc_messages ORDER BY rowid').all(), messages);
    assert.deepEqual(read.prepare('SELECT * FROM cc_payloads ORDER BY rowid').all(), payloads);
    assert(!read.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('cc_contract_history','cc_history_values')").get());
  } finally { read.close(); }
  const exported = readFileSync(output);
  assert.throws(() => exportCopy(h.path, output), /Choose a new output/);
  assert.deepEqual(readFileSync(output), exported);
});

test('damaged snapshots never produce a partial rollback file', t => {
  const h = fixture(t), cid = h.room();
  h.run(cid, long);
  h.run(cid, '损坏检查');
  h.owner.db.exec("UPDATE cc_history_values SET value='{}'");
  h.owner.close();
  const output = join(h.directory, 'invalid.sqlite');
  assert.throws(() => exportCopy(h.path, output), /快照缺失或校验不一致/);
  assert(!existsSync(output));
  assert(!readdirSync(h.directory).some(name => name.startsWith('.contract-export-')));
});
