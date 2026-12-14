import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { CollaborationEngine } from '../server/collaboration/engine.js';
import { ExecutionCloseCoordinator } from '../server/collaboration/execution-close-coordinator.js';

for (const stage of ['opened', 'probe_started', 'probe_settled', 'cancel_requested'] as const) {
  test(`R4: restart preserves ${stage} preparation as the original inspectable execution`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'r4-preflight-recovery-'));
    const path = join(dir, 'fixture.sqlite');
    let owner = new Store(path), engine: CollaborationEngine | undefined;
    try {
      const store = new CollaborationStore(owner, { executionClosePolicy: 'drain-v1' });
      const cid = store.create({ requestId: randomUUID(), title: 'Preparation recovery', memberIds: ['codex'], defaultMemberId: 'codex' }).conversation.id;
      store.send(cid, { requestId: randomUUID(), content: '@Codex 核对材料。' });
      const id = store.admitNext()!.invocations[0]!.id;
      store.prepareInput(id);
      const close = new ExecutionCloseCoordinator(store, id, store.contract(id), new AbortController());
      if (stage !== 'opened') {
        const ticket = close.lifecycle.begin({ id: 'identity-probe', kind: 'host', business: 'not_tracked' });
        ticket.started('exact-host-start');
        if (stage === 'probe_settled') ticket.confirm({ proof: 'host_tree_exit', evidenceId: 'exact-host-exit' });
      }
      if (stage === 'cancel_requested') store.cancel(id);
      const original = store.invocation(id), identity = original.executionClose!.identity;
      const events = owner.db.prepare('SELECT * FROM cc_execution_close_events ORDER BY sequence').all();
      owner.close();
      owner = new Store(path);
      const recovered = new CollaborationStore(owner, { executionClosePolicy: 'drain-v1' });
      let identityCalls = 0, modelCalls = 0, inspectCalls = 0;
      engine = new CollaborationEngine(recovered, {
        executionClosePolicy: 'drain-v1', probe: async () => [],
        sessionIdentity: async () => { identityCalls++; return { supported: false, reason: 'must not run' }; },
        invoke: async () => { modelCalls++; throw Error('must not run'); },
        inspect: async input => {
          inspectCalls++;
          assert.deepEqual(input.executionCloseIdentity, identity);
          return { invocationId: id, carrier: input.member.carrier, state: 'unsupported', acceptance: 'unknown', teardown: 'unknown', reason: 'No original observer after restart.', observedAt: new Date().toISOString(), evidence: [] };
        },
      }, { workspace: dir });
      engine.start();
      await sleep(35);
      const current = recovered.invocation(id);
      assert.equal(current.status, 'interrupted');
      assert.equal(current.recoveryState, 'pending', 'the existing workbench exposes the original inspection action');
      assert.equal(current.interruptionCause, stage === 'cancel_requested' ? 'user_cancel' : 'service_restart');
      assert.equal(current.dispatchStarted, false);
      assert.equal(current.teardown, 'unknown');
      assert.deepEqual(current.executionClose!.identity, identity);
      assert.deepEqual(owner.db.prepare('SELECT * FROM cc_execution_close_events ORDER BY sequence').all(), events);
      assert.equal(recovered.executionCloses.isReleased(id), false);
      const request = { requestId: randomUUID(), expectedInvocationRevision: current.invocationRevision!, expectedCancelRevision: current.cancelRevision!, expectedInputRevision: recovered.response(current.responseId).inputRevision };
      const checked = await engine.reconcile(id, request);
      assert.equal(checked.check.resolution, 'unresolved');
      assert.equal(checked.invocation.teardown, 'unknown');
      assert.equal(checked.invocation.recoveryState, 'pending');
      await engine.reconcile(id, request);
      assert.equal(inspectCalls, 1, 'same inspection request is replayed without new work');
      recovered.recover();
      assert.deepEqual(recovered.invocation(id), checked.invocation);
      assert.equal(identityCalls, 0);
      assert.equal(modelCalls, 0);
    } finally {
      await engine?.stop(); owner.close(); await rm(dir, { recursive: true, force: true });
    }
  });
}

test('R4: untouched prepared invocations retain legacy restart admission', () => {
  for (const policy of [undefined, 'drain-v1'] as const) {
    const owner = new Store(':memory:');
    try {
      const store = new CollaborationStore(owner, { executionClosePolicy: policy });
      const cid = store.create({ requestId: randomUUID(), title: 'Untouched preparation', memberIds: ['codex'], defaultMemberId: 'codex' }).conversation.id;
      store.send(cid, { requestId: randomUUID(), content: '@Codex 查阅材料。' });
      const id = store.admitNext()!.invocations[0]!.id, before = store.invocation(id);
      store.recover();
      assert.deepEqual(store.invocation(id), before);
      assert.equal(store.invocation(id).status, 'prepared');
      assert.equal(store.invocation(id).executionClose, undefined);
    } finally { owner.close(); }
  }
});

test('R4: service stop also exposes a pre-dispatch close domain for inspection', async () => {
  const owner = new Store(':memory:');
  try {
    const store = new CollaborationStore(owner, { executionClosePolicy: 'drain-v1' });
    const cid = store.create({ requestId: randomUUID(), title: 'Service stopping', memberIds: ['codex'], defaultMemberId: 'codex' }).conversation.id;
    store.send(cid, { requestId: randomUUID(), content: '@Codex 查阅材料。' });
    const id = store.admitNext()!.invocations[0]!.id;
    const close = new ExecutionCloseCoordinator(store, id, store.contract(id), new AbortController());
    close.lifecycle.begin({ id: 'unresolved-probe', kind: 'host', business: 'not_tracked' }).started('exact-start');
    const engine = new CollaborationEngine(store, { probe: async () => [], invoke: async () => { throw Error('must not run'); } }, { workspace: tmpdir() });
    await engine.stop();
    const current = store.invocation(id);
    assert.equal(current.status, 'interrupted');
    assert.equal(current.recoveryState, 'pending');
    assert.equal(current.interruptionCause, 'service_stop');
    assert.equal(current.teardown, 'unknown');
    assert.equal(current.executionClose!.phase, 'open');
  } finally { owner.close(); }
});
