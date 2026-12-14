import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { Obligation, ObligationWait } from '../shared/obligations.js';
import type { GitDeliveryPreview } from '../shared/collaboration.js';
import { ciTargets } from '../server/collaboration/obligation-ci.js';
import type { GitHubApi } from '../server/collaboration/project-github.js';
import { ProjectPullMonitor } from '../server/collaboration/project-pulls.js';

// Controllable clock, isolated SQLite and synthetic runtime evidence only.
// These tests do not claim a real model selected or completed a waiting workflow.
function fixture(atomic = true) {
  const directory = mkdtempSync(join(tmpdir(), 'hydra-atomic-wait-'));
  const path = join(directory, 'test.sqlite');
  let timestamp = Date.parse('2028-04-20T10:00:00.000Z');
  let owner = new Store(path);
  let store = new CollaborationStore(owner, {atomicFollowup:atomic, clock:() => timestamp});
  const room = store.create({requestId:randomUUID(),title:'25-B 合成等待',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  store.send(room.id,{requestId:randomUUID(),content:'请等核对结果出来后告诉我。'});
  function start() {
    const run = store.admitNext()!.invocations[0]!;
    store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_wait_test'}});
    return run.id;
  }
  const invocationId = start();
  const tool = (id:string,name:string,args:Record<string,unknown>) =>
    (store.obligations.tool(id,name,args,randomUUID()) as {obligation:Obligation}).obligation;
  const legacyRoot = atomic ? undefined : tool(invocationId,'obligation_open',{goal:'跟进核对结果'});
  function wait(id=invocationId,obligationId=legacyRoot?.id,kind:'event'|'timer'='event',condition='review:sample') {
    return tool(id,'obligation_wait',{
      ...(obligationId ? {obligationId} : {goal:'跟进核对结果'}),kind,condition,
      ...(store.contract(id).waitPresentationPolicy && {plan:{currentStatus:'已完成当前核对，等待后续材料',resumeAction:'核对最新材料并按原标准汇报',deadlineBasis:'member_checkpoint',deadlineReason:'一分钟后再次核查本次隔离样例'}}),
      deadline:new Date(timestamp+60_000).toISOString(),
    });
  }
  const finish = (id=invocationId) => {
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded','等待已登记。');
  };
  const read = (id:string) => store.obligations.list(room.id).find(o=>o.id===id)!;
  const wakes = () => owner.db.prepare('SELECT wait_id,source_id,event_key,value FROM cc_obligation_wait_wakes ORDER BY rowid').all();
  const sources = () => store.detail(room.id).sources.filter(s=>s.kind==='job_result');
  const signal = (o:Obligation,summary='检查没有通过。') => ({requestId:randomUUID(),expectedRevision:o.revision,
    waitId:o.wait!.id,condition:o.wait!.condition,summary});
  return {room,invocationId,start,wait,finish,read,wakes,sources,signal,tool,
    get store(){return store;},get owner(){return owner;},get timestamp(){return timestamp;},
    advance(ms:number){timestamp+=ms;},
    restart(enabled=atomic){owner.close();owner=new Store(path);store=new CollaborationStore(owner,{atomicFollowup:enabled,clock:()=>timestamp});store.recover();},
    close(){owner.close();rmSync(directory,{recursive:true,force:true});},
  };
}

function snapshot(owner:Store) {
  const tables=owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all();
  return Object.fromEntries(tables.map(row=>{
    const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);
    return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
  }));
}

test('25-B atomic event timeout fires at the exact deadline, records an unobserved condition, and resumes the exact member once',()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();f.advance(59_999);
    f.store.obligations.reconcile();
    assert.equal(f.read(waiting.id).state,'waiting');assert.equal(f.wakes().length,0);
    assert.equal(f.store.admitNext(),undefined);
    f.advance(1);f.store.obligations.reconcile();
    const timedOut=f.read(waiting.id),source=f.sources()[0]!;
    assert.equal(timedOut.state,'open');assert.equal(timedOut.wait!.id,waiting.wait!.id);
    assert.equal(timedOut.wait!.signal,undefined);
    assert.deepEqual(timedOut.wait!.resolution,{kind:'timeout',at:waiting.wait!.deadline,sourceId:source.id});
    assert.equal(timedOut.wait!.firedAt,waiting.wait!.deadline);
    assert.match(source.content,/未观察到|尚未观察到|未收到/);
    assert.ok(source.content.includes(waiting.wait!.condition));
    assert.deepEqual(source.requestedTargets,[waiting.owner.memberId]);
    assert.equal(source.followupPolicy,'atomic-followup-v1');
    assert.equal(f.owner.db.prepare('SELECT obligation_id FROM cc_obligation_sources WHERE source_id=?').get(source.id)!.obligation_id,waiting.id);
    assert.equal(f.wakes()[0]!.wait_id,waiting.wait!.id);
    assert.equal(f.wakes()[0]!.source_id,source.id);
    assert.deepEqual(JSON.parse(String(f.wakes()[0]!.value)),timedOut.wait);
    f.store.obligations.reconcile();f.store.obligations.reconcile();
    assert.equal(f.sources().length,1);assert.equal(f.wakes().length,1);
    const resumed=f.store.admitNext()!.invocations[0]!;
    assert.equal(resumed.memberId,waiting.owner.memberId);
    assert.equal(resumed.roomMember!.id,waiting.owner.instanceId);
    assert.equal(resumed.roomMember!.generation,waiting.owner.generation);
    assert.equal(f.store.contract(resumed.id).primarySourceId,source.id);
    assert.equal(f.store.contract(resumed.id).followupPolicy,'atomic-followup-v1');
    assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

test('25-B pending timeout and its committed wake survive restart without switching frozen contracts or duplicating delivery',()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();f.restart(false);f.advance(60_000);
    f.store.obligations.reconcile();const committed=f.read(waiting.id);
    assert.equal(committed.wait!.resolution?.kind,'timeout');
    const sourceId=committed.wait!.resolution!.sourceId;
    f.restart(false);f.store.obligations.reconcile();f.restart(false);
    assert.equal(f.wakes().length,1);assert.equal(f.sources().length,1);
    assert.deepEqual(f.read(waiting.id).wait,committed.wait);
    assert.equal(f.sources()[0]!.id,sourceId);
    const resumed=f.store.admitNext()!.invocations[0]!;
    assert.equal(f.store.contract(resumed.id).primarySourceId,sourceId);
    assert.equal(resumed.roomMember!.id,waiting.owner.instanceId);
    assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

for(const summary of ['校验通过，结果已确认。','校验失败，仍需处理。']) test('25-B a signal received before deadline wins once and preserves its actual result across timeout and restart: '+summary,()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();f.advance(59_999);
    const input=f.signal(waiting,summary);
    f.store.obligations.signal(f.room.id,waiting.id,input);
    const signalled=f.read(waiting.id),source=f.sources()[0]!;
    assert.equal(signalled.wait!.resolution?.kind,'event');
    assert.equal(signalled.wait!.resolution!.sourceId,source.id);
    assert.equal(signalled.wait!.signal!.summary,input.summary);
    assert.ok(source.content.includes(input.summary));
    f.store.obligations.signal(f.room.id,waiting.id,input);
    f.advance(1);f.store.obligations.reconcile();f.restart();f.store.obligations.reconcile();
    assert.equal(f.wakes().length,1);assert.equal(f.sources().length,1);
    assert.deepEqual(f.read(waiting.id).wait,signalled.wait);
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,{...input,requestId:randomUUID(),expectedRevision:signalled.revision}));
  } finally {f.close();}
});

for(const reconcileFirst of [false,true]) test('25-B a signal at or after deadline cannot become success when timeout '+(reconcileFirst?'already committed':'is not yet reconciled'),()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();f.advance(60_000);
    if(reconcileFirst)f.store.obligations.reconcile();
    const input={...f.signal(waiting),expectedRevision:f.read(waiting.id).revision};
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,input));
    f.store.obligations.reconcile();f.advance(1);
    const timedOut=f.read(waiting.id);
    assert.equal(timedOut.wait!.resolution?.kind,'timeout');assert.equal(timedOut.wait!.signal,undefined);
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,{...input,requestId:randomUUID(),expectedRevision:timedOut.revision}));
    assert.equal(f.wakes().length,1);assert.equal(f.sources().length,1);
  } finally {f.close();}
});

test('25-B a new wait generation has its own wake and rejects a stale signal even with the latest obligation revision',()=>{
  const f=fixture();
  try {
    const first=f.wait();f.finish();f.advance(60_000);f.store.obligations.reconcile();
    const firstSaved=JSON.parse(String(f.wakes()[0]!.value)) as ObligationWait;
    const resumed=f.start(),second=f.wait(resumed,first.id);f.finish(resumed);
    assert.notEqual(second.wait!.id,first.wait!.id);assert.equal(second.waitCount,2);
    assert.equal(second.wait!.resolution,undefined);assert.equal(second.wait!.signal,undefined);
    assert.throws(()=>f.store.obligations.signal(f.room.id,first.id,{...f.signal(first),expectedRevision:second.revision}));
    f.store.obligations.reconcile();assert.equal(f.wakes().length,1);
    f.advance(60_000);f.store.obligations.reconcile();
    assert.equal(f.wakes().length,2);assert.equal(f.sources().length,2);
    assert.deepEqual(JSON.parse(String(f.wakes()[0]!.value)),firstSaved);
    const final=f.read(first.id);
    assert.equal(final.wait!.id,second.wait!.id);assert.equal(final.wait!.resolution?.kind,'timeout');
    assert.notEqual(final.wait!.resolution!.sourceId,firstSaved.resolution!.sourceId);
  } finally {f.close();}
});

test('25-B a timer remains a timer rather than an event or timeout',()=>{
  const f=fixture();
  try {
    const waiting=f.wait(undefined,undefined,'timer','提醒核对进展');f.finish();f.advance(60_000);
    f.store.obligations.reconcile();const fired=f.read(waiting.id);
    assert.equal(fired.wait!.resolution?.kind,'timer');assert.equal(fired.wait!.signal,undefined);
    assert.equal(f.wakes().length,1);assert.equal(f.sources().length,1);
    assert.equal(fired.wait!.resolution!.sourceId,f.sources()[0]!.id);
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,f.signal(fired)));
  } finally {f.close();}
});

test('25-B a frozen legacy event wait still becomes blocked without a timeout wake after the feature is enabled',()=>{
  const f=fixture(false);
  try {
    const waiting=f.wait();f.finish();f.restart(true);f.advance(60_000);
    f.store.obligations.reconcile();f.restart(true);
    const expired=f.read(waiting.id);
    assert.equal(expired.state,'blocked');assert.equal(expired.wait!.resolution,undefined);
    assert.equal(expired.wait!.firedAt,undefined);assert.equal(expired.wait!.signal,undefined);
    assert.equal(f.sources().length,0);assert.equal(f.wakes().length,0);
    assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

test('25-B cancelling an atomic wait prevents timeout and signal wakes across restart',async()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();
    await f.store.obligations.decide(f.room.id,waiting.id,{requestId:randomUUID(),expectedRevision:waiting.revision,decision:'cancel'});
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,f.signal(waiting)));
    assert.equal(f.wakes().length,0);assert.equal(f.sources().length,0);
    f.advance(60_000);f.restart();f.store.obligations.reconcile();
    assert.equal(f.read(waiting.id).state,'cancelled');
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,{...f.signal(waiting),expectedRevision:f.read(waiting.id).revision}));
    assert.equal(f.wakes().length,0);assert.equal(f.sources().length,0);assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

for(const revoked of ['origin','current','member'] as const) test('25-B revoked '+revoked+' authority cannot create a timeout for an old wait',()=>{
  const f=fixture();
  try {
    const first=f.wait();f.finish();let waiting=first,existing=0;
    if(revoked!=='member'){
      f.advance(60_000);f.store.obligations.reconcile();
      const resumed=f.start();waiting=f.wait(resumed,first.id);f.finish(resumed);existing=1;
    }
    if(revoked==='member'){
      f.store.roomMembers.sync(f.room.id,[]);f.store.roomMembers.sync(f.room.id,['codex']);
      assert.notEqual(f.store.roomMembers.resolve(f.room.id,'codex').generation,waiting.owner.generation);
    }else{
      const source=f.store.detail(f.room.id).sources.find(s=>s.id===(revoked==='origin'?waiting.originSourceId:waiting.currentSourceId))!;
      f.store.cooperation.withdraw(source.id,{requestId:randomUUID(),expectedRevision:source.revision});
    }
    assert.throws(()=>f.store.obligations.signal(f.room.id,waiting.id,f.signal(waiting)));
    assert.equal(f.wakes().length,existing);assert.equal(f.sources().length,existing);
    f.advance(60_000);f.restart();f.store.obligations.reconcile();
    assert.equal(f.read(waiting.id).state,'blocked');
    assert.equal(f.read(waiting.id).wait!.resolution,undefined);
    assert.equal(f.wakes().length,existing);assert.equal(f.sources().length,existing);
    assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

test('25-B an injected wake persistence failure rolls back timeout state, source, delivery and receipt together',()=>{
  const f=fixture();
  try {
    const waiting=f.wait();f.finish();f.advance(60_000);
    const before=snapshot(f.owner);
    f.owner.db.exec("CREATE TEMP TRIGGER fail_atomic_wait_wake BEFORE INSERT ON cc_obligation_wait_wakes BEGIN SELECT RAISE(ABORT,'injected timeout receipt failure'); END");
    assert.throws(()=>f.store.obligations.reconcile(),/injected timeout receipt failure/);
    assert.deepEqual(snapshot(f.owner),before);
    assert.equal(f.read(waiting.id).state,'waiting');assert.equal(f.read(waiting.id).wait!.resolution,undefined);
    f.owner.db.exec('DROP TRIGGER fail_atomic_wait_wake');
    f.store.obligations.reconcile();f.store.obligations.reconcile();
    assert.equal(f.read(waiting.id).wait!.resolution?.kind,'timeout');
    assert.equal(f.wakes().length,1);assert.equal(f.sources().length,1);
  } finally {f.close();}
});

test('25-B timeouts consume the existing sixteen-wait budget and a seventeenth registration cannot loop',()=>{
  const f=fixture();
  try {
    let invocationId=f.invocationId,rootId:string|undefined;
    for(let count=1;count<=16;count++){
      const waiting=f.wait(invocationId,rootId);rootId=waiting.id;
      assert.equal(waiting.state,'waiting');assert.equal(waiting.waitCount,count);
      f.finish(invocationId);f.advance(60_000);f.store.obligations.reconcile();
      assert.equal(f.read(rootId).wait!.resolution?.kind,'timeout');
      invocationId=f.start();
    }
    const last=f.read(rootId!),exhausted=f.wait(invocationId,rootId);
    assert.equal(exhausted.state,'blocked');assert.equal(exhausted.waitCount,16);
    assert.equal(exhausted.wait!.id,last.wait!.id);assert.match(exhausted.reason!,/16/);
    f.finish(invocationId);f.advance(60_000);f.store.obligations.reconcile();f.restart();
    assert.equal(f.wakes().length,16);assert.equal(f.sources().length,16);
    assert.equal(f.store.admitNext(),undefined);
  } finally {f.close();}
});

test('25-B atomic CI waits reject user success and a different commit, then consume one observed failure as an event',async()=>{
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'hydra-atomic-ci-'))),workspace=join(directory,'project');mkdirSync(workspace);
  const owner=new Store(join(directory,'db','test.sqlite')),timestamp=Date.parse('2028-04-20T10:00:00.000Z');
  const store=new CollaborationStore(owner,{atomicFollowup:true,workspace,clock:()=>timestamp,projectWorkAvailability:()=>({available:true})});
  const commit='a'.repeat(40),other='b'.repeat(40),branch='codex/atomic-ci';
  const plan:GitDeliveryPreview={remote:'https://github.com/example/synthetic.git',local:other,commit,parent:other,
    files:['sample.txt'],branch,diff:'+synthetic',message:'Synthetic check',pull:{base:'main',localBranch:'main',expectedHead:null,repair:false}};
  let head=other;
  const repo={full_name:'example/synthetic'};
  const api:GitHubApi=async path=>{
    const pull={number:9,state:'open',base:{ref:'main',repo},head:{ref:branch,sha:head,repo}};
    if(path.includes('/pulls?'))return [pull];if(path.endsWith('/pulls/9'))return pull;
    if(path.includes('/check-runs?'))return {total_count:1,check_runs:[{id:1,head_sha:commit,name:'check',status:'completed',conclusion:'failure'}]};
    return {sha:commit,total_count:0,statuses:[]};
  };
  const monitor=new ProjectPullMonitor(store,async()=>api);
  try {
    const cid=store.create({requestId:randomUUID(),title:'25-B 合成 CI',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
    const grant=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work'});
    store.workbench.applyPreview({previewId:grant.id,requestId:randomUUID()},cid);
    store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 把改动提 PR，等 CI 结果告诉我，不要自动修复。'});
    const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_ci_wait'}});
    const prompt=store.interactions.wait(run.id,{operation:'project_git_deliver',kind:'approval',providerRequestId:'git:atomic-wait',nativeItemId:'atomic-wait',
      gitDelivery:plan,payload:{grantRevision:store.contract(run.id).workspaceGrant!.revision}},'project-git',new AbortController().signal);
    const card=store.interactions.list(cid)[0]!;
    store.interactions.answer(card.id,{requestId:randomUUID(),expectedRevision:card.revision,payloadDigest:card.payloadDigest,decision:'allow_once'});await prompt;
    store.recordEvidence(run.id,{kind:'tool',detail:{origin:'project_git',state:'completed',callId:'atomic-wait',commit}});
    const target=ciTargets(store,run.id)[0]!;assert.equal(target.commit,commit);
    const w=(store.obligations.tool(run.id,'obligation_wait',{goal:'报告这次 CI 的实际结果',condition:target.condition,plan:{currentStatus:'已完成当前核对，等待后续材料',resumeAction:'核对最新材料并按原标准汇报',deadlineBasis:'member_checkpoint',deadlineReason:'一分钟后再次核查本次隔离样例'},
      deadline:new Date(timestamp+60_000).toISOString()},randomUUID()) as {obligation:Obligation}).obligation;
    assert.equal(w.wait!.followupPolicy,'atomic-followup-v1');
    store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded','等待检查。');
    assert.throws(()=>store.obligations.signal(cid,w.id,{requestId:randomUUID(),expectedRevision:w.revision,waitId:w.wait!.id,condition:target.condition,summary:'CI 通过'}),/仅接受平台/);
    monitor.tick();
    for(let i=0;i<40&&!store.interactions.get(card.id).pullStatus?.number;i++)await delay(10);
    assert.equal(store.interactions.get(card.id).pullStatus!.state,'superseded');
    store.obligations.reconcile();assert.equal(store.admitNext(),undefined);
    assert.equal(store.obligations.list(cid)[0]!.state,'waiting');
    head=commit;await monitor.refresh(card.id);store.obligations.reconcile();
    await monitor.refresh(card.id);store.obligations.reconcile();
    const resolved=store.obligations.list(cid).find(o=>o.id===w.id)!;
    assert.equal(resolved.wait!.resolution?.kind,'event');assert.match(resolved.wait!.signal!.summary,/CI 失败/);
    const wakes=store.detail(cid).sources.filter(s=>s.kind==='job_result');assert.equal(wakes.length,1);
    assert.match(wakes[0]!.content,/CI 失败/);assert.equal(resolved.wait!.resolution!.sourceId,wakes[0]!.id);
    assert.equal(owner.db.prepare('SELECT count(*) AS n FROM cc_obligation_wait_wakes').get()!.n,1);
    const resumed=store.admitNext()!.invocations[0]!;assert.equal(resumed.roomMember!.id,w.owner.instanceId);
    assert.equal(store.admitNext(),undefined);
  } finally {await monitor.stop();owner.close();rmSync(directory,{recursive:true,force:true});}
});
