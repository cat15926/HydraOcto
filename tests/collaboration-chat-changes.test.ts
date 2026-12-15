import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApplication } from '../server/index.js';
import { readChatChanges } from '../server/collaboration/chat-changes.js';
import type { ConversationDetail } from '../shared/collaboration.js';
import { applyChatChanges, chatChangesPath } from '../web/chat-changes.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'conversation-changes-'));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const app = await createApplication({
    port: 0, dataDir: join(dir, 'private'), workspace, startWorker: false, atomicFollowup: true,
    collaborationRuntime: { async probe() { return []; }, async invoke() { throw Error('no provider'); } },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const { url } = await app.start(), store = app.collaborationStore;
  async function get(path: string, status = 200) {
    const response = await fetch(url + path, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, status, path);
    return response.json();
  }
  function start(content = '@codex run', privateTo?: string[]) {
    const cid = store.create({ requestId: randomUUID(), title: 'progress', memberIds: ['codex', 'claude'], defaultMemberId: 'codex' }).conversation.id;
    store.send(cid, { requestId: randomUUID(), content, privateTo });
    const runs = store.admitNext()!.invocations;
    for (const run of runs) {
      store.startInvocation(run.id);
      store.recordEvidence(run.id, { kind: 'accepted', detail: {} });
    }
    return { cid, runs, path: '/api/conversations/' + cid + '/chat' };
  }
  const text = (id: string, text: string) => store.recordEvidence(id, { kind: 'text', detail: { text } });
  return { store, get, start, text };
}

test('owner progress reads only fresh evidence, merges in per-run order, and equals the next full chat snapshot', async t => {
  const { store, get, start, text } = await fixture(t);
  const { path, runs: [a, b] } = start('@codex @claude run');
  const other = start().runs[0];
  for (let i = 0; i < 80; i++) text(a.id, 'earlier-' + i);
  const base: ConversationDetail = await get(path);
  assert.equal(base.chatPage?.eventCursor, store.cursor());
  text(a.id, 'first');
  text(other.id, 'foreign text');
  text(b.id, 'sibling');
  text(a.id, ' second');
  store.recordEvidence(a.id, { kind: 'diagnostic', detail: { observation: 'work_progress', message: 'check' } });
  text(a.id, 'third');

  const detail = t.mock.method(store, 'detail');
  const parse = t.mock.method(JSON, 'parse');
  const changes = await get(chatChangesPath(base)!);
  parse.mock.restore();
  detail.mock.restore();
  assert.equal(detail.mock.callCount(), 0);
  assert.ok(!parse.mock.calls.some(call => String(call.arguments[0]).includes('earlier-')));
  assert.equal(changes.reset, false);
  assert.equal(changes.eventCursor, changes.stamp.eventCursor);
  assert.equal(changes.eventCursor, store.cursor());
  assert.equal(JSON.stringify(changes).includes('foreign text'), false);
  assert.equal(changes.invocations.length, 2);
  assert.deepEqual(changes.evidence.map(e => e.detail.text), ['first second', 'sibling', undefined, 'third']);
  const next = applyChatChanges(base, changes, store.cursor())!;
  assert.deepEqual(next, await get(path));
  assert.equal(applyChatChanges(next, changes, store.cursor()), undefined);
  assert.deepEqual(await get(chatChangesPath(base)!), changes);

  text(other.id, 'even more');
  const foreign = await get(chatChangesPath(next)!);
  assert.deepEqual(foreign.evidence, []);
  assert.deepEqual(foreign.invocations, []);
  assert.equal(foreign.eventCursor, store.cursor());
  text(a.id, ' one more');
  const last = await get(chatChangesPath(next)!);
  assert.deepEqual(last.invocations.map(i => i.id), [a.id]);
  assert.deepEqual(applyChatChanges(next, last, store.cursor()), await get(path));
});

test('progress rejects malformed ranges and scopes, falls back on private, stale and unrelated execution IDs', async t => {
  const { store, get, start, text } = await fixture(t);
  const first = start(), other = start('@codex private', ['codex']);
  const base = await get(first.path), hidden = await get(other.path);
  const path = chatChangesPath(base)!;
  const endpoint = first.path + '/changes?after=' + store.cursor() + '&active=';
  for (const bad of ['bad', 'x:0', 'x:2,x:3', 'x:9007199254740992', 'x:-1']) await get(endpoint + bad, 400);
  for (const bad of ['&viewer=codex', '&scope=owner', '&after=1', '&active=x:2', '&unknown=1']) await get(path + bad, 400);
  await get(first.path + '/changes?after=-1', 400);
  await get(first.path + '/changes', 400);
  const run = first.runs[0];
  text(run.id, 'open');
  text(other.runs[0].id, 'not-for-other-chats');
  assert.equal((await get(endpoint + run.id + ':1')).reset, true);
  assert.equal((await get(endpoint)).reset, true);
  assert.equal((await get(chatChangesPath(hidden)!.replace(other.cid, first.cid))).reset, true);
  const response = await get(chatChangesPath(hidden)!);
  assert.equal(response.reset, true);
  assert.ok(!('evidence' in response));
  assert.equal((await get(path)).reset, false);
});

test('progress requires continuous events, exact evidence and a still-live source and response', async t => {
  const { store, start, text } = await fixture(t);
  const { cid, runs: [run] } = start();
  const other = start().runs[0];
  text(run.id, 'old fragment');
  const db = store.db, after = store.cursor(), active = run.id + ':' + store.invocation(run.id).invocationRevision;
  const read = () => readChatChanges(store, cid, after, active);
  text(other.id, 'foreign');
  text(run.id, 'current');
  assert.equal(read().reset, false);
  const last = store.cursor();
  const corrupt = (sql: string, ...args: (string | number)[]) => {
    db.exec('SAVEPOINT mutation');
    try {
      assert.equal(db.prepare(sql).run(...args).changes, 1);
      assert.deepEqual(read(), { reset: true });
    } finally { db.exec('ROLLBACK TO mutation; RELEASE mutation'); }
  };
  corrupt('DELETE FROM cc_events WHERE id=?', after + 1);
  corrupt('DELETE FROM cc_events WHERE id=?', after);
  corrupt("UPDATE cc_events SET data=json_set(data,'$.evidenceId','missing') WHERE id=?", last);
  corrupt("UPDATE cc_events SET data=json_set(data,'$.evidenceId',(SELECT id FROM cc_evidence WHERE invocation_id=? ORDER BY rowid DESC LIMIT 1)) WHERE id=?", other.id, last);
  corrupt("UPDATE cc_events SET data=json_set(data,'$.evidenceId',(SELECT id FROM cc_evidence WHERE invocation_id=? AND json_extract(value,'$.kind')='text' ORDER BY rowid LIMIT 1)) WHERE id=?", run.id, last);
  corrupt("UPDATE cc_evidence SET value=json_set(value,'$.invocationId',?) WHERE rowid=(SELECT MAX(rowid) FROM cc_evidence WHERE invocation_id=?)", other.id, run.id);
  corrupt("UPDATE cc_invocations SET value=json_set(value,'$.invocationRevision',500) WHERE id=?", run.id);
  corrupt("UPDATE cc_responses SET value=json_set(value,'$.status','succeeded') WHERE id=?", run.responseId);
  corrupt("UPDATE cc_sources SET value=json_set(value,'$.withdrawnAt','now') WHERE conversation_id=?", cid);
  assert.deepEqual(readChatChanges(store, cid, last + 1, active), { reset: true });
  assert.equal(read().reset, false);
  store.cancel(run.id);
  assert.deepEqual(read(), { reset: true });
});

test('progress refuses partial deltas across other mutations, tool receipts or oversized replay windows', async t => {
  const { store, start, text } = await fixture(t);
  const { cid, runs: [run] } = start();
  const snapshot = () => {
    const after = store.cursor(), active = run.id + ':' + store.invocation(run.id).invocationRevision;
    return () => readChatChanges(store, cid, after, active);
  };
  const stale = snapshot();
  text(run.id, 'first');
  start();
  assert.deepEqual(stale(), { reset: true });
  const tool = snapshot();
  store.recordEvidence(run.id, { kind: 'tool', detail: { name: 'Read', state: 'started' } });
  assert.deepEqual(tool(), { reset: true });
  const large = snapshot();
  store.db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1001)
    INSERT INTO cc_events(conversation_id,type,data,created_at)
    SELECT e.conversation_id,e.type,e.data,e.created_at FROM cc_events e CROSS JOIN seq WHERE e.id=(SELECT MAX(id) FROM cc_events)`);
  assert.deepEqual(large(), { reset: true });
});
