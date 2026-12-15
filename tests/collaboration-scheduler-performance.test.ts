import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationEngine } from '../server/collaboration/engine.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { SendMessage } from '../shared/collaboration.js';

function fixture(t: TestContext) {
  const owner = new Store(':memory:');
  t.after(() => owner.close());
  const store = new CollaborationStore(owner);
  const room = () => store.create({
    title: '调度测试', memberIds: ['codex', 'claude'], defaultMemberId: 'codex', requestId: randomUUID(),
  }).conversation.id;
  const send = (cid: string, options: Partial<SendMessage> = {}) => store.send(cid, {
    requestId: randomUUID(), content: '@codex 测试', deliveryMode: 'next_turn', ...options,
  }).source;
  const start = () => {
    const { id } = store.admitNext()!.invocations[0]!;
    store.startInvocation(id);
    store.recordEvidence(id, { kind: 'accepted', detail: {} });
    store.recordEvidence(id, { kind: 'session', detail: { nativeSessionId: 'thread-' + id, nativeTurnId: 'turn-' + id } });
    return id;
  };
  const finish = (id: string) => {
    store.recordEvidence(id, { kind: 'process_exit', detail: { confirmed: true } });
    store.finish(id, 'succeeded', '完成');
  };
  return { store, room, send, start, finish };
}

test('idle startup and ticks never deserialize settled work or build room details', async t => {
  const { store, room, send, start, finish } = fixture(t);
  const rooms = Array.from({ length: 17 }, room);
  for (const cid of rooms) {
    send(cid);
    finish(start());
  }
  // Count work rather than imposing a CPU-dependent millisecond limit on CI.
  const history = new Set<string>();
  for (const table of ['cc_sources', 'cc_deliveries', 'cc_consumptions', 'cc_invocations', 'cc_contracts', 'cc_evidence', 'cc_messages']) {
    for (const row of store.db.prepare(`SELECT value FROM ${table}`).all()) history.add(String(row.value));
  }
  const detail = t.mock.method(store, 'detail');
  const admit = t.mock.method(store, 'admitNext');
  const parse = t.mock.method(JSON, 'parse');
  const engine = new CollaborationEngine(store, {
    probe: async () => [], invoke: async () => assert.fail('unexpected execution'),
  }, { workspace: '/tmp' });
  try {
    engine.start();
    engine.kick();
    engine.kick();
    assert.equal(admit.mock.callCount(), 3);
    assert.ok(admit.mock.calls.every(call => !call.error && call.result === undefined));
    for (const cid of rooms) assert.deepEqual(store.cooperation.queue(cid).sources, []);
    assert.equal(detail.mock.callCount(), 0);
    assert.equal(parse.mock.calls.filter(call => history.has(call.arguments[0])).length, 0);
  } finally {
    parse.mock.restore();
    await engine.stop();
  }
});

test('admission resolves the oldest room without a pending delivery, excluding withdrawn barriers', t => {
  const { room, store, send } = fixture(t);
  const first = room(), second = room();
  const waiting = send(second);
  const withdrawn = send(first, { resolveWhenIdle: true });
  store.cooperation.withdraw(withdrawn.id, { requestId: randomUUID(), expectedRevision: withdrawn.revision });
  const unresolved = send(first, { resolveWhenIdle: true });
  assert.deepEqual(store.cooperation.queue(first).sources.map(s => s.id), [unresolved.id]);
  assert.equal(store.admitNext()!.batch.sourceId, unresolved.id);
  assert.equal(store.admitNext()!.batch.sourceId, waiting.id);
  assert.equal(store.admitNext(), undefined);
});

test('blocked or unrouteable rooms do not trigger full detail reads or lose the unbound source', t => {
  const { room, store, send } = fixture(t);
  const cid = room(), other = room();
  const source = send(cid, { resolveWhenIdle: true });
  const held = send(other);
  const members = store.members();
  for (const member of members) store.saveMember({ ...member, enabled: false });
  const detail = t.mock.method(store, 'detail');
  assert.equal(store.admitNext(), undefined);
  assert.equal(store.admitNext(), undefined);
  assert.equal(detail.mock.callCount(), 0);
  assert.deepEqual(store.cooperation.queue(cid).sources.map(s => s.id), [source.id]);
  assert.deepEqual(store.cooperation.queue(other).sources.map(s => s.id), [held.id]);
  store.saveMember({ ...members.find(m => m.id === 'codex')!, enabled: true });
  assert.equal(store.admitNext()!.batch.sourceId, source.id);
  assert.equal(store.admitNext(), undefined, 'held work still needs explicit recheck');
});

test('append checks the newest room first and keeps earlier normal work ahead of a continuation', t => {
  const { room, store, send, start, finish } = fixture(t);
  const first = room(), second = room();
  send(first);
  const older = start();
  send(second);
  const newer = start();
  const a = send(first, { deliveryMode: 'continue_current' });
  const b = send(second, { deliveryMode: 'continue_current' });
  const ready = new Set([older, newer]);
  assert.equal(store.cooperation.prepareAppend(ready)!.sourceId, b.id);
  const ordinary = send(first);
  store.cooperation.reorder(first, {
    requestId: randomUUID(), expectedRevision: store.cooperation.revision(first), sourceIds: [ordinary.id, a.id],
  });
  assert.equal(store.cooperation.prepareAppend(ready), undefined);
  store.cooperation.withdraw(ordinary.id, { requestId: randomUUID(), expectedRevision: ordinary.revision });
  finish(older);
  assert.equal(store.cooperation.prepareAppend(new Set()), undefined);
  const delivery = store.detail(first).deliveries.find(d => d.sourceId === a.id)!;
  assert.equal(delivery.status, 'pending');
  assert.equal(delivery.continuation?.invocationId, older);
  assert.equal(delivery.continuation?.fallback, true, 'without a ready handle, an ended parent still needs fallback');
});

test('held delivery with a durable receipt retires once, mismatched receipts block admission', t => {
  const { room, store, send, start, finish } = fixture(t);
  const cid = room();
  send(cid);
  finish(start());
  const delivery = store.detail(cid).deliveries[0]!;
  const receipt = store.detail(cid).consumptions[0]!;
  const reset = store.db.prepare("UPDATE cc_deliveries SET status='held', value=json_set(value,'$.status','held') WHERE id=?");
  reset.run(delivery.id);
  assert.equal(store.admitNext(), undefined);
  assert.equal(store.admitNext(), undefined);
  assert.equal(store.detail(cid).deliveries[0]!.status, 'consumed');
  assert.equal(store.events(0, cid).filter(e => e.type === 'delivery.reconciled').length, 1);
  reset.run(delivery.id);
  store.db.prepare("UPDATE cc_consumptions SET value=json_set(value,'$.memberId','claude') WHERE id=?").run(receipt.id);
  assert.throws(() => store.admitNext(), /投递关联不一致/);
  assert.equal(store.invocations(cid).length, 1);
  assert.equal(store.detail(cid).deliveries[0]!.status, 'held');
});
