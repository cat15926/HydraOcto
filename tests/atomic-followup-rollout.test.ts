import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';

test('25-D rollout uses the deployment environment only for new sources and preserves a queued legacy contract', async () => {
  const before = process.env.COLLAB_ATOMIC_FOLLOWUP;
  const directory = await mkdtemp(join(tmpdir(), 'atomic-rollout-'));
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    delete process.env.COLLAB_ATOMIC_FOLLOWUP;
    app = await createApplication({ dataDir: directory, startWorker: false });
    const room = app.collaborationStore.create({ requestId: randomUUID(), title: 'rollout', memberIds: ['codex'], defaultMemberId: 'codex' }).conversation;
    app.collaborationStore.send(room.id, { requestId: randomUUID(), content: '@Codex 解释升序。' });
    const oldSource = app.collaborationStore.detail(room.id).sources[0]!;
    assert.equal(oldSource.followupPolicy, undefined);
    await app.close(); app = undefined;

    process.env.COLLAB_ATOMIC_FOLLOWUP = '1';
    app = await createApplication({ dataDir: directory, startWorker: false });
    const oldInvocation = app.collaborationStore.admitNext()!.invocations[0]!;
    assert.equal(app.collaborationStore.contract(oldInvocation.id).followupPolicy, undefined);
    const newRoom = app.collaborationStore.create({ requestId: randomUUID(), title: 'new rollout', memberIds: ['claude'], defaultMemberId: 'claude' }).conversation;
    app.collaborationStore.send(newRoom.id, { requestId: randomUUID(), content: '@Claude 解释降序。' });
    const newSource = app.collaborationStore.detail(newRoom.id).sources[0]!;
    assert.equal(newSource.followupPolicy, 'atomic-followup-v1');
    assert.equal(app.collaborationStore.detail(room.id).sources[0]!.followupPolicy, undefined);
  } finally {
    await app?.close();
    if (before === undefined) delete process.env.COLLAB_ATOMIC_FOLLOWUP; else process.env.COLLAB_ATOMIC_FOLLOWUP = before;
    await rm(directory, { recursive: true, force: true });
  }
});

test('25-D invalid rollout fails before database creation and explicit false safely overrides the environment', async () => {
  const before = process.env.COLLAB_ATOMIC_FOLLOWUP;
  const directory = await mkdtemp(join(tmpdir(), 'atomic-rollout-invalid-'));
  try {
    process.env.COLLAB_ATOMIC_FOLLOWUP = 'true';
    await assert.rejects(createApplication({ dataDir: directory, startWorker: false }), /must be 0 or 1/);
    await assert.rejects(access(join(directory, 'platform.sqlite')), { code: 'ENOENT' });
    process.env.COLLAB_ATOMIC_FOLLOWUP = '1';
    const app = await createApplication({ dataDir: directory, startWorker: false, atomicFollowup: false });
    try {
      const room = app.collaborationStore.create({ requestId: randomUUID(), title: 'disabled', memberIds: ['codex'], defaultMemberId: 'codex' }).conversation;
      app.collaborationStore.send(room.id, { requestId: randomUUID(), content: '@Codex 解释升序。' });
      assert.equal(app.collaborationStore.detail(room.id).sources[0]!.followupPolicy, undefined);
    } finally { await app.close(); }
  } finally {
    if (before === undefined) delete process.env.COLLAB_ATOMIC_FOLLOWUP; else process.env.COLLAB_ATOMIC_FOLLOWUP = before;
    await rm(directory, { recursive: true, force: true });
  }
});
