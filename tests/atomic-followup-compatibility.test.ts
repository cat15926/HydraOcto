import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { runtimeTools } from '../server/collaboration/runtime-common.js';
import type { NativeSessionIdentity } from '../shared/collaboration.js';
import type { Obligation } from '../shared/obligations.js';

// Deterministic disk fixtures only: no engine, CLI, credentials or model calls.
// The normal suite tests the old frozen contract with the feature disabled.
// Release compatibility additionally runs the same suite with source exported
// from the actual previous commit, without depending on a production database,
// production dist, an external documentation tree or complete Git history.
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const historicalSource = process.env.HYDRA_COMPATIBILITY_BASELINE;
const historicalSchema=Number(process.env.HYDRA_COMPATIBILITY_SCHEMA??18);
assert([18,19,20].includes(historicalSchema),'Explicit historical compatibility schema must be 18, 19 or 20.');
const baselines = [
  { label: 'disabled-feature contract', source: repository, schema:23 },
  ...(historicalSource ? [{ label: `historical schema${historicalSchema} source`, source: resolve(historicalSource), schema:historicalSchema }] : []),
];
const epoch = Date.parse('2031-03-04T05:06:00.000Z');
const immutableTables = ['cc_contracts', 'cc_payloads', 'cc_manifests', 'cc_evidence'] as const;
const preservedTables = [...immutableTables, 'cc_sources', 'cc_deliveries', 'cc_obligations', 'cc_obligation_sources',
  'cc_commands', 'cc_consumptions', 'cc_ordinary_tasks', 'cc_native_sessions'] as const;
type Scenario = 'untracked-a2a' | 'bound-a2a' | 'await-review' | 'timer-wait' | 'event-timeout' | 'cancelled' | 'unknown';

// Execute with the selected baseline's real domain classes. All transitions go
// through public store APIs; the only SQL here is read-only evidence capture.
const generateFixture = String.raw`
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [source,directory,scenario] = process.argv.slice(2);
const {Store} = await import(pathToFileURL(join(source,'server/store.ts')).href);
const {CollaborationStore} = await import(pathToFileURL(join(source,'server/collaboration/store.ts')).href);
const {runtimeTools} = await import(pathToFileURL(join(source,'server/collaboration/runtime-common.ts')).href);
const owner = new Store(join(directory,'fixture.sqlite'));
const clock = () => Date.parse('2031-03-04T05:06:00.000Z');
const store = new CollaborationStore(owner,{atomicFollowup:false,workspace:directory,clock});
const room = store.create({requestId:randomUUID(),title:'25-C synthetic '+scenario,memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
const finish = (id,status='succeeded') => {
  store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
  store.finish(id,status,'Synthetic baseline turn ended.');
};
const start = () => {
  const run=store.admitNext().invocations[0];
  store.startInvocation(run.id);
  store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_compatibility_fixture',nativeSessionId:'synthetic-'+run.id}});
  return run.id;
};
const tool=(id,name,args) => store.obligations.tool(id,name,args,randomUUID()).obligation;
store.send(room.id,{requestId:randomUUID(),content:'@Codex 核对隔离样例并如实告诉我结果。'});
const author=start();
const metadata={roomId:room.id,authorId:author};
if(scenario==='untracked-a2a') {
  metadata.request=store.requestCollaboration(author,'legacy-untracked',{targets:['claude'],content:'核对样例中的日期。'});
  finish(author);
  metadata.peerId=store.admitNext().invocations[0].id;
  store.prepareInput(metadata.peerId);
} else {
  const root=tool(author,'obligation_open',{goal:'核对隔离样例后交付结论'});
  metadata.rootId=root.id;
  if(scenario==='bound-a2a'||scenario==='await-review') {
    metadata.request=store.requestCollaboration(author,'legacy-bound',{
      targets:['claude'],content:'独立核对样例 V1 的日期。',
      delivery:{obligationId:root.id,version:'V1',acceptance:'说明日期与依据是否相符'},
    });
    metadata.childId=store.obligations.list(room.id).find(o=>o.parentId===root.id).id;
    finish(author);
    const peer=store.admitNext().invocations[0]; metadata.peerId=peer.id;
    store.prepareInput(peer.id);
    if(scenario==='await-review') {
      store.startInvocation(peer.id);
      store.recordEvidence(peer.id,{kind:'accepted',detail:{source:'synthetic_compatibility_report'}});
      tool(peer.id,'obligation_report',{obligationId:metadata.childId,version:'V1',outcome:'failed',summary:'样例日期不相符。'});
      finish(peer.id);
    }
  } else if(scenario==='timer-wait'||scenario==='event-timeout') {
    tool(author,'obligation_wait',{obligationId:root.id,kind:scenario==='timer-wait'?'timer':'event',condition:'synthetic:review',deadline:new Date(clock()+60000).toISOString()});
    finish(author);
  } else if(scenario==='cancelled') {
    store.cancel(author); finish(author,'cancelled');
    const current=store.obligations.list(room.id).find(o=>o.id===root.id);
    await store.obligations.decide(room.id,root.id,{requestId:randomUUID(),expectedRevision:current.revision,decision:'cancel'});
  }
}
const tables=['cc_contracts','cc_payloads','cc_manifests','cc_evidence','cc_sources','cc_deliveries','cc_obligations','cc_obligation_sources',
  'cc_commands','cc_consumptions','cc_ordinary_tasks','cc_native_sessions'];
const rows=Object.fromEntries(tables.map(table=>[table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
const runs=store.invocations().map(run=>({id:run.id,contract:store.contract(run.id),input:store.input(run.id),
  tools:runtimeTools({...store.contract(run.id),member:run.member}),acceptance:run.acceptance}));
writeFileSync(join(directory,'baseline.json'),JSON.stringify({metadata,rows,runs,schema:owner.db.prepare('SELECT version FROM cc_schema').get().version}));
owner.close();
`;

function sqlRows(owner: Store, table: string) {
  assert.match(table, /^cc_[a-z_]+$/);
  // SQLite row objects have a null prototype; serialized fixture rows do not.
  return JSON.parse(JSON.stringify(owner.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
}
function seed(source: string, scenario: Scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'hydra-25c-compat-'));
  const script = join(directory, 'generate.mjs');
  writeFileSync(script, generateFixture);
  try {
    execFileSync(process.execPath, ['--import', 'tsx', script, source, directory, scenario], {
      cwd: repository, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const baseline = JSON.parse(readFileSync(join(directory, 'baseline.json'), 'utf8'));
    let time = epoch;
    let owner = new Store(join(directory, 'fixture.sqlite'));
    let store = new CollaborationStore(owner, { atomicFollowup: true, workspace: directory, clock: () => time });
    const root = () => store.obligations.list(baseline.metadata.roomId).find(o => o.id === baseline.metadata.rootId)!;
    const child = () => store.obligations.list(baseline.metadata.roomId).find(o => o.id === baseline.metadata.childId)!;
    return { directory, baseline, root, child,
      get owner() { return owner; }, get store() { return store; },
      advance() { time += 60_000; },
      restart(atomicFollowup: boolean) {
        owner.close(); owner = new Store(join(directory, 'fixture.sqlite'));
        store = new CollaborationStore(owner, { atomicFollowup, workspace: directory, clock: () => time });
      },
      close() { owner.close(); rmSync(directory, { recursive: true, force: true }); },
    };
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
}

function finish(store: CollaborationStore, id: string, status: 'succeeded' | 'cancelled' = 'succeeded') {
  store.recordEvidence(id, { kind: 'process_exit', detail: { confirmed: true, code: 0 } });
  store.finish(id, status, '合成执行正常结束。');
}
function accepted(store: CollaborationStore, id: string) {
  store.startInvocation(id);
  store.recordEvidence(id, { kind: 'accepted', detail: { source: 'synthetic_compatibility_test' } });
}
function tool(store: CollaborationStore, id: string, name: string, args: Record<string, unknown>) {
  return (store.obligations.tool(id, name, args, randomUUID()) as { obligation: Obligation }).obligation;
}

for (const baseline of baselines) for (const scenario of [
  'untracked-a2a', 'bound-a2a', 'await-review', 'timer-wait', 'event-timeout', 'cancelled', 'unknown',
] as const) test(`25-C ${baseline.label}: ${scenario} survives disk reopen without rewriting its frozen authority`, () => {
  const h = seed(baseline.source, scenario);
  try {
    assert.equal(h.baseline.schema, baseline.schema);
    assert.equal(h.owner.db.prepare('SELECT version FROM cc_schema').get()!.version, 23);
    assert.equal(h.owner.db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.deepEqual(h.owner.db.prepare('PRAGMA foreign_key_check').all(), []);
    // Enabling the feature on a real disk reopen must be a read-compatible change.
    for (const table of preservedTables) assert.deepEqual(sqlRows(h.owner, table), h.baseline.rows[table], table);
    for (const old of h.baseline.runs) {
      assert.deepEqual(h.store.contract(old.id), old.contract);
      assert.equal(h.store.contract(old.id).followupPolicy, undefined);
      assert.deepEqual(h.store.input(old.id), old.input);
      assert.deepEqual(runtimeTools({ ...h.store.contract(old.id), member: h.store.invocation(old.id).member }), old.tools,
        'The current adapters must expose exactly the previous tool names, schemas and descriptions.');
      assert.equal(h.store.invocation(old.id).acceptance, old.acceptance);
    }
    // Toggle back off and on too: persisted contracts, not the current flag, rule.
    h.restart(false); h.restart(true);
    for (const table of preservedTables) assert.deepEqual(sqlRows(h.owner, table), h.baseline.rows[table], table);
    h.store.recover(); h.store.obligations.reconcile(); h.store.obligations.reconcile();
    for (const table of immutableTables) assert.deepEqual(sqlRows(h.owner, table), h.baseline.rows[table], table);
    const m = h.baseline.metadata;
    if (scenario === 'untracked-a2a' || scenario === 'bound-a2a') {
      const oldInput = h.store.input(m.peerId);
      accepted(h.store, m.peerId);
      assert.deepEqual(h.store.input(m.peerId), oldInput);
      // The newly available no-obligationId entry must not be retrofitted to an old turn.
      assert.throws(() => h.store.requestCollaboration(m.peerId, 'attempt-new-entry', {
        targets: ['codex'], content: '新式入口不能升级旧授权。', delivery: { goal: '另开主责', acceptance: '核对日期' },
      }));
      if (scenario === 'untracked-a2a') {
        finish(h.store, m.peerId);
        assert.equal(h.store.obligations.list(m.roomId).length, 0);
        assert.equal(h.store.detail(m.roomId).tasks?.length, 0);
        assert.equal(h.store.admitNext(), undefined, 'Legacy untracked success does not manufacture a return commitment.');
      } else {
        tool(h.store, m.peerId, 'obligation_report', { obligationId: m.childId, version: 'V1', outcome: 'failed', summary: '日期不相符。' });
        finish(h.store, m.peerId);
        assert.equal(h.child().reportSubmissions, undefined);
        assert.equal(h.child().reportReceipts!.length, 1);
        assert.equal(h.child().reportReceipts![0]!.returnDeliveryId, undefined, 'New evidence fields are not invented for legacy reports.');
      }
    }
    if (scenario === 'bound-a2a' || scenario === 'await-review') {
      const report = structuredClone(h.child().reportReceipts![0]!);
      const resumed = h.store.admitNext()!.invocations[0]!;
      assert.equal(resumed.memberId, 'codex');
      assert.equal(resumed.roomMember!.id, h.root().owner.instanceId);
      assert.equal(h.store.contract(resumed.id).followupPolicy, undefined, 'A new return invocation inherits the old source policy.');
      accepted(h.store, resumed.id);
      tool(h.store, resumed.id, 'obligation_review_report', {
        obligationId: m.rootId, childId: m.childId, reportRevision: report.reportRevision, decision: 'accept', reason: '独立核对失败结论有依据。',
      });
      tool(h.store, resumed.id, 'obligation_deliver', { obligationId: m.rootId, summary: '已核对，样例日期不相符。' });
      finish(h.store, resumed.id);
      assert.equal(h.root().state, 'delivered'); assert.equal(h.child().state, 'delivered');
      assert.deepEqual(h.child().reportReceipts![0]!.report, report.report);
      assert.equal(h.child().reportReceipts!.length, 1);
      assert.equal(h.store.obligations.list(m.roomId).length, 2);
      assert.equal(h.store.admitNext(), undefined);
    }
    if (scenario === 'timer-wait' || scenario === 'event-timeout') {
      const waitId = h.root().wait!.id;
      h.advance(); h.store.obligations.reconcile(); h.store.obligations.reconcile();
      const wakes = h.store.detail(m.roomId).sources.filter(s => s.kind === 'job_result');
      assert.equal(h.root().wait!.id, waitId);
      if (scenario === 'event-timeout') {
        assert.equal(h.root().state, 'blocked');
        assert.equal(wakes.length, 0, 'Legacy event timeout is not silently upgraded to the new automatic return.');
        assert.equal(h.root().wait!.resolution, undefined);
        assert.equal(h.store.admitNext(), undefined);
      } else {
        assert.equal(wakes.length, 1);
        assert.equal(wakes[0]!.followupPolicy, undefined);
        const resumed = h.store.admitNext()!.invocations[0]!;
        assert.equal(resumed.roomMember!.id, h.root().owner.instanceId);
        assert.equal(h.store.contract(resumed.id).followupPolicy, undefined);
        accepted(h.store, resumed.id);
        tool(h.store, resumed.id, 'obligation_deliver', { obligationId: m.rootId, summary: '约定计时已到。' });
        finish(h.store, resumed.id);
        assert.equal(h.root().state, 'delivered');
        h.restart(true); h.store.obligations.reconcile();
        assert.equal(h.store.detail(m.roomId).sources.filter(s => s.kind === 'job_result').length, 1);
      }
    }
    if (scenario === 'cancelled') {
      assert.equal(h.store.invocation(m.authorId).status, 'cancelled');
      assert.equal(h.root().state, 'cancelled');
      h.advance(); h.store.obligations.reconcile();
      assert.equal(h.store.admitNext(), undefined);
      assert.equal(h.store.detail(m.roomId).sources.length, 1);
    }
    if (scenario === 'unknown') {
      const run = h.store.invocation(m.authorId);
      assert.equal(run.status, 'interrupted'); assert.equal(run.recoveryState, 'pending');
      assert.equal(run.acceptance, 'accepted'); assert.equal(run.teardown, 'unknown');
      assert.equal(h.store.admitNext(), undefined);
      assert.equal(h.store.detail(m.roomId).sources.length, 1);
      assert.equal(h.store.invocations().length, 1, 'Unknown side effects must not be retried on startup.');
      assert.notEqual(h.root().state, 'delivered');
      assert.throws(() => h.store.finish(m.authorId, 'succeeded', '没有新证据不能改写未知结果。'));
      h.restart(true); h.store.recover(); h.store.obligations.reconcile();
      assert.equal(h.store.invocations().length, 1);
      assert.deepEqual(sqlRows(h.owner, 'cc_evidence'), h.baseline.rows.cc_evidence);
    }
  } finally { h.close(); }
});

const identity: NativeSessionIdentity = { supported: true, version: 'synthetic-v1', fingerprint: 'synthetic-template-runtime', reason: 'synthetic fixture, not CLI proof' };
function isolatedRooms() {
  const directory = mkdtempSync(join(tmpdir(), 'hydra-25c-rooms-'));
  let owner = new Store(join(directory, 'rooms.sqlite'));
  let store = new CollaborationStore(owner, { atomicFollowup: true, workspace: directory });
  for (const member of store.members()) store.saveMember({ ...member, model: 'synthetic-model' });
  const create = (title: string) => store.create({ requestId: randomUUID(), title, memberIds: ['codex', 'claude'], defaultMemberId: 'codex' }).conversation.id;
  const rooms = [create('房间 A'), create('房间 B')];
  const ask = (cid: string, text: string) => {
    store.send(cid, { requestId: randomUUID(), content: text });
    const run = store.admitNext()!.invocations[0]!;
    assert.equal(run.conversationId, cid);
    store.prepareSession(run.id, identity); accepted(store, run.id);
    return store.invocation(run.id);
  };
  const session = (id: string, nativeSessionId: string, anchor: string, continuity: 'fresh' | 'resumed' = 'fresh') => {
    store.recordEvidence(id, { kind: 'session', detail: { nativeSessionId, anchor, continuity, historyVerified: true } });
  };
  return { rooms, ask, session, get owner() { return owner; }, get store() { return store; },
    restart() { owner.close(); owner = new Store(join(directory, 'rooms.sqlite')); store = new CollaborationStore(owner, { atomicFollowup: true, workspace: directory }); store.recover(); },
    close() { owner.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('25-C same template in concurrent rooms keeps contexts, native history, cancellation and restart independent', () => {
  const h = isolatedRooms();
  try {
    const [a, b] = h.rooms as [string, string];
    const firstA = h.ask(a, 'ONLY-ROOM-ALPHA'), firstB = h.ask(b, 'ONLY-ROOM-BETA');
    assert.notEqual(firstA.roomMember!.id, firstB.roomMember!.id);
    assert.notEqual(firstA.sessionPlan!.bindingId, firstB.sessionPlan!.bindingId);
    assert.equal(h.store.invocation(firstA.id).status, 'running');
    assert.equal(h.store.invocation(firstB.id).status, 'running');
    assert.doesNotMatch(h.store.input(firstA.id)!.prompt, /ONLY-ROOM-BETA/);
    assert.doesNotMatch(h.store.input(firstB.id)!.prompt, /ONLY-ROOM-ALPHA/);
    h.session(firstA.id, 'synthetic-session-alpha', 'alpha-1');
    h.session(firstB.id, 'synthetic-session-beta', 'beta-1');
    h.store.cancel(firstA.id); finish(h.store, firstA.id, 'cancelled');
    assert.equal(h.store.invocation(firstB.id).status, 'running');
    assert.equal(h.store.invocation(firstB.id).cancelRevision, 0);
    finish(h.store, firstB.id);
    h.restart();
    const nextB = h.ask(b, 'B-FOLLOW-UP');
    assert.equal(nextB.sessionPlan!.mode, 'resume');
    assert.equal(nextB.sessionPlan!.nativeSessionId, 'synthetic-session-beta');
    assert.equal(nextB.sessionPlan!.previousAnchor, 'beta-1');
    assert.doesNotMatch(h.store.input(nextB.id)!.prompt, /ONLY-ROOM-ALPHA/);
    const nextA = h.ask(a, 'A-FOLLOW-UP');
    assert.notEqual(nextA.sessionPlan!.mode, 'resume');
    assert.equal(nextA.sessionPlan!.nativeSessionId, undefined);
    assert.doesNotMatch(h.store.input(nextA.id)!.prompt, /ONLY-ROOM-BETA|B-FOLLOW-UP/);
    h.session(nextB.id, 'synthetic-session-beta', 'beta-2', 'resumed'); finish(h.store, nextB.id);
    h.session(nextA.id, 'synthetic-session-alpha-new', 'alpha-2'); finish(h.store, nextA.id);
    assert.equal(h.store.obligations.list(a).length, 0); assert.equal(h.store.obligations.list(b).length, 0);
    assert.equal(h.store.nativeSessions(b).length, 1);
    assert.equal(h.store.nativeSessions(a)[0]!.status, 'sealed');
  } finally { h.close(); }
});

test('25-C rejoining the same template cannot inherit the retired owner commitment or native session', () => {
  const h = isolatedRooms();
  try {
    const cid = h.rooms[0]!;
    const first = h.ask(cid, '请核对样例并交付结果。');
    h.session(first.id, 'retired-owner-session', 'owner-turn');
    const delegation = h.store.requestCollaboration(first.id, randomUUID(), {
      targets: ['claude'], content: '独立核对样例。', delivery: { goal: '核对样例并交付结果', acceptance: '说明是否相符' },
    });
    finish(h.store, first.id);
    const childId = delegation.childId!;
    const peer = h.store.admitNext()!.invocations[0]!; accepted(h.store, peer.id);
    const child = h.store.obligations.list(cid).find(o => o.id === childId)!;
    tool(h.store, peer.id, 'obligation_report', { obligationId: childId, version: child.version!, outcome: 'failed', summary: '样例不符。' });
    finish(h.store, peer.id);
    const originalReceipt = structuredClone(h.store.obligations.list(cid).find(o => o.id === childId)!.reportReceipts![0]!);
    assert.throws(() => h.store.updateConversation(cid, { memberIds: ['claude'], defaultMemberId: 'claude' }),
      /pending or active work/, 'The normal member picker already prevents retiring a member with a queued return.');
    // Also exercise the lower-level persisted-generation boundary (e.g. an
    // imported old room) so recovery cannot rely on the UI precondition alone.
    h.store.roomMembers.sync(cid, ['claude']);
    h.store.roomMembers.sync(cid, ['codex', 'claude']);
    const replacement = h.store.roomMembers.resolve(cid, 'codex');
    assert.equal(replacement.generation, first.roomMember!.generation + 1);
    assert.notEqual(replacement.id, first.roomMember!.id);
    // A report already returned to the original owner must remain auditable,
    // without giving its replacement the old owner's authority or native history.
    h.store.obligations.reconcile(); h.restart();
    assert.equal(h.store.admitNext(), undefined);
    const root = h.store.obligations.list(cid).find(o => o.id === delegation.obligationId)!;
    assert.equal(root.owner.instanceId, first.roomMember!.id);
    assert.equal(root.state, 'blocked');
    assert.deepEqual(h.store.obligations.list(cid).find(o => o.id === childId)!.reportReceipts![0], originalReceipt);
    const returned = h.store.detail(cid).sources.filter(s => s.kind === 'job_result');
    assert.equal(returned.length, 1);
    const oldDelivery = h.store.detail(cid).deliveries.find(d => d.sourceId === returned[0]!.id)!;
    assert.equal(oldDelivery.roomMember!.id, first.roomMember!.id);
    assert.notEqual(oldDelivery.roomMember!.id, replacement.id);
    const next = h.ask(cid, '@Codex 新的独立问答。');
    assert.equal(next.roomMember!.id, replacement.id);
    assert.notEqual(next.sessionPlan!.mode, 'resume');
    assert.equal(next.sessionPlan!.nativeSessionId, undefined);
    assert.throws(() => tool(h.store, next.id, 'obligation_deliver', { obligationId: root.id, summary: '不能冒领前代责任。' }));
    assert.throws(() => h.store.requestCollaboration(next.id, randomUUID(), {
      targets: ['claude'], content: '不能借前代责任派单。', delivery: { obligationId: root.id, acceptance: '核对' },
    }));
    finish(h.store, next.id);
    assert.equal(h.store.obligations.list(cid).length, 2);
  } finally { h.close(); }
});
