import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CollaborationStore } from '../server/collaboration/store.js';
import { Store } from '../server/store.js';

// Use the previous in-memory filtering semantics as the reference, including insertion order.
const relations = [
  ['cc_deliveries', 'deliveries', 'sourceId'],
  ['cc_batches', 'batches', 'sourceId'],
  ['cc_consumptions', 'consumptions', 'sourceId'],
  ['cc_routing', 'routingDecisions', 'sourceId'],
  ['cc_hold_rechecks', 'holdRechecks', 'sourceId'],
  ['cc_evidence', 'evidence', 'invocationId'],
  ['cc_contracts', 'contracts', 'invocationId'],
  ['cc_manifests', 'inputManifests', 'invocationId'],
  ['cc_recovery_checks', 'recoveryChecks', 'invocationId'],
] as const;

test('room detail preserves nine ordered audit collections without decoding other rooms', t => {
  const owner = new Store(':memory:');
  t.after(() => owner.close());
  const store = new CollaborationStore(owner);
  const room = () => store.create({ requestId: randomUUID(), title: 'Fixture', memberIds: ['codex', 'claude'], defaultMemberId: 'codex' }).conversation.id;
  const a = room(), b = room(), empty = room();

  for (const cid of [a, b, a, b]) {
    store.send(cid, { requestId: randomUUID(), content: '@codex @claude review' });
    const runs = store.admitNext()!.invocations;
    assert.equal(runs.length, 2);
    for (const run of runs) {
      store.prepareInput(run.id);
      store.startInvocation(run.id);
      store.recordEvidence(run.id, { kind: 'accepted', detail: {} });
    }
    // Interleave evidence by invocation to catch reordering by the new indexes.
    for (const run of runs) {
      store.recordEvidence(run.id, { kind: 'process_exit', detail: { confirmed: true } });
      store.finish(run.id, 'succeeded', 'ok');
      const current = store.invocation(run.id);
      store.resolveRecovery(run.id, {
        requestId: randomUUID(), expectedInvocationRevision: current.invocationRevision!,
        expectedCancelRevision: current.cancelRevision!, expectedInputRevision: store.response(run.responseId).inputRevision,
      }, {
        invocationId: run.id, carrier: run.member.carrier, state: 'settled', acceptance: 'accepted',
        teardown: 'confirmed', observedAt: new Date().toISOString(), reason: 'fixture', evidence: [],
      });
    }
  }
  for (const cid of [a, b]) store.send(cid, { requestId: randomUUID(), content: '@claude check' });
  store.saveMember({ ...store.members().find(m => m.id === 'claude')!, enabled: false });
  assert.equal(store.admitNext(), undefined);
  for (const cid of [a, b, a, b]) {
    const d = store.detail(cid).deliveries.find(d => d.status === 'held')!;
    store.recheckDelivery(d.id, { requestId: randomUUID(), expectedDeliveryRevision: d.revision, expectedSourceRevision: 1 });
  }

  const audit = relations.map(([table, field, parent]) => {
    const records = owner.db.prepare(`SELECT value FROM ${table} ORDER BY rowid`).all().map(row => {
      const raw = String(row.value);
      return { raw, data: JSON.parse(raw) };
    });
    return { field, parent, records };
  });
  for (const cid of [a, b, empty]) {
    const parentIds = (table: string) => new Set(owner.db.prepare(`SELECT id FROM ${table} WHERE conversation_id=?`).all(cid).map(row => row.id));
    const ids = { sourceId: parentIds('cc_sources'), invocationId: parentIds('cc_invocations') };
    const parse = t.mock.method(JSON, 'parse');
    const detail = store.detail(cid);
    parse.mock.restore();
    const decoded = new Set(parse.mock.calls.map(call => call.arguments[0]));
    for (const { field, parent, records } of audit) {
      const expected = records.filter(r => ids[parent].has(r.data[parent])).map(r => r.data);
      assert.equal(expected.length === 0, cid === empty, field);
      assert.deepEqual(detail[field], expected, field);
      assert.equal(records.some(r => !ids[parent].has(r.data[parent]) && decoded.has(r.raw)), false, field + ' decoded another room');
    }
  }
});
