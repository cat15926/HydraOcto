import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { Obligation } from '../shared/obligations.js';
import type { CollaborationInvocation, SourceWork } from '../shared/collaboration.js';

// Domain fault injection only. Acceptance and exits below are synthetic evidence,
// never proof of a real model choosing the required tool or understanding a task.
function fixture(path = ':memory:',workspace?:string) {
  const owner = new Store(path), store = new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  const cid = store.create({requestId:randomUUID(),title:'26 责任保障合成验收',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const send = (content='@Codex 核对材料，给我当前结论。',guard=true,requestId=randomUUID()) =>
    store.send(cid,{requestId,content,responsibilityGuard:guard});
  const prepare = () => {const admission=store.admitNext();assert.ok(admission);return admission.invocations[0]!;};
  const start = (run=prepare()) => {
    store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_responsibility_guard_test'}});return run;
  };
  const finish = (run:CollaborationInvocation,content='当前结论已给出，后续收到消息再核对。') => {
    store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded',content);
  };
  const tool = (run:CollaborationInvocation,name:string,args:Record<string,unknown>,key=randomUUID()) =>
    store.obligations.tool(run.id,name,args,key) as {obligation:Obligation};
  const roots = () => store.obligations.list(cid).filter(o=>!o.parentId);
  const read = (id:string) => store.obligations.list(cid).find(o=>o.id===id)!;
  const deliver = (run:CollaborationInvocation,summary='已核对，材料仍缺确认编号。') => {
    tool(run,'obligation_deliver',{summary});finish(run,summary);
  };
  return {owner,store,cid,send,prepare,start,finish,tool,roots,read,deliver};
}
function snapshot(owner:Store) {
  const tables=owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all();
  return Object.fromEntries(tables.map(row=>{const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);
    return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];}));
}
const plan = {currentStatus:'现有材料没有正式结果',resumeAction:'重读新版材料并核对正式结果',deadlineBasis:'member_checkpoint',deadlineReason:'一分钟后检查本次隔离样例'};

test('RG-01 unselected messages retain no root, task or automatic reminder',()=>{
  const h=fixture();try {
    const {source}=h.send('@Codex 解释排序。',false),run=h.start();
    assert.equal(source.responsibilityGuard,undefined);assert.equal(h.store.contract(run.id).responsibilityGuard,undefined);
    h.finish(run,'升序是从小到大。');h.store.obligations.reconcile();
    assert.equal(h.roots().length,0);assert.equal(h.store.tasks.list(h.cid).length,0);assert.equal(h.store.admitNext(),undefined);
  }finally{h.owner.close();}
});

test('RG-02 source opt-in precedes admission; one precise root and task exist before any acceptance',()=>{
  const h=fixture();try {
    const content='  @Codex 请核对材料的实际结果。\n保留第二行的原文。  ',{source}=h.send(content);
    const message=h.store.detail(h.cid).messages.find(m=>m.author==='user' && m.sourceId===source.id)!;
    assert.equal(source.responsibilityGuard,'required-v1');assert.deepEqual(h.roots(),[]);
    const run=h.prepare(),root=h.roots()[0]!,task=h.store.tasks.getTask(root.taskId!);
    assert.equal(h.store.contract(run.id).responsibilityGuard,'required-v1');assert.equal(h.roots().length,1);
    assert.equal(root.goal,content);assert.equal(task.description,content);assert.equal(root.originInvocationId,run.id);
    assert.deepEqual(root.guardOrigin,{kind:'user_request',messageId:message.id,sourceRevision:source.revision,sourceDigest:h.store.sourceDigest(source)});
    assert.equal(root.owner.instanceId,run.roomMember!.id);assert.equal(root.owner.generation,run.roomMember!.generation);
    assert.equal(root.currentSourceId,source.id);assert.equal(task.executionRef!.invocationId,run.id);assert.equal(task.currentSourceId,undefined);
    assert.equal(h.store.invocation(run.id).acceptance,'unknown');assert.equal(h.store.invocation(run.id).dispatchStarted,false);
    const d=h.store.detail(h.cid);assert.equal(d.sources.length,1);assert.equal(d.deliveries.length,1);assert.equal(d.tasks!.length,1);
    assert.equal(d.evidence.filter(e=>e.kind==='accepted').length,0);
    const before=snapshot(h.owner);
    assert.equal(h.store.obligations.seedGuardedRoot(source,h.store.invocation(run.id))!.id,root.id);
    assert.deepEqual(snapshot(h.owner),before);
  }finally{h.owner.close();}
});

test('RG-03 direct formal delivery settles the seeded root without a child or wait',()=>{
  const h=fixture();try {
    h.send();const run=h.start(),root=h.roots()[0]!;
    assert.equal(h.tool(run,'obligation_open',{goal:'成员概括的目标'}).obligation.id,root.id);
    assert.equal(h.read(root.id).goal,'@Codex 核对材料，给我当前结论。');
    h.deliver(run);assert.equal(h.read(root.id).state,'delivered');
    assert.equal(h.store.tasks.getTask(root.taskId!).status,'done');assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.store.obligations.list(h.cid).length,1);assert.equal(h.read(root.id).wait,undefined);
  }finally{h.owner.close();}
});

test('RG-03 explicit user acceptance remains required on a platform-seeded root',async()=>{
  const h=fixture();try {
    h.send('@Codex 核对材料并交我验收。');const run=h.start(),root=h.roots()[0]!;
    assert.equal(root.acceptBy,'user');assert.ok(root.userAcceptance?.messageId);
    h.deliver(run);assert.equal(h.read(root.id).state,'awaiting_acceptance');assert.notEqual(h.store.tasks.getTask(root.taskId!).status,'done');
    await h.store.obligations.decide(h.cid,root.id,{requestId:randomUUID(),expectedRevision:h.read(root.id).revision,decision:'accept'});
    assert.equal(h.read(root.id).state,'delivered');assert.equal(h.store.tasks.getTask(root.taskId!).status,'done');
  }finally{h.owner.close();}
});

test('RG-04 prose-only success triggers the existing single reminder and then blocks',()=>{
  const h=fixture();try {
    h.send();const first=h.start(),root=h.roots()[0]!;h.finish(first);
    h.store.obligations.reconcile();h.store.obligations.reconcile();assert.equal(h.read(root.id).reminderCount,1);
    const second=h.start();assert.equal(second.memberId,first.memberId);assert.equal(second.roomMember!.id,first.roomMember!.id);
    assert.deepEqual(h.store.obligations.context(second.id).map(o=>o.id),[root.id]);h.finish(second);
    h.store.obligations.reconcile();assert.equal(h.read(root.id).state,'blocked');assert.equal(h.read(root.id).reminderCount,1);
    assert.equal(h.store.detail(h.cid).invocations.length,2);assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.roots().length,1);assert.equal(h.store.tasks.list(h.cid).length,1);
  }finally{h.owner.close();}
});

test('RG-05 wait and event resume preserve the same root and owner before formal delivery',()=>{
  const h=fixture();try {
    h.send();const first=h.start(),root=h.roots()[0]!;
    const wait=h.tool(first,'obligation_wait',{condition:'人工提供新版材料',deadline:new Date(Date.now()+60000).toISOString(),plan}).obligation;
    assert.equal(wait.id,root.id);h.finish(first,'已登记等待。');
    h.store.obligations.signal(h.cid,root.id,{requestId:'material-arrived',expectedRevision:wait.revision,waitId:wait.wait!.id,condition:wait.wait!.condition,summary:'已提供新版材料'});
    const second=h.start();assert.equal(second.roomMember!.id,first.roomMember!.id);assert.equal(h.roots().length,1);
    h.deliver(second);assert.equal(h.read(root.id).state,'delivered');assert.equal(h.read(root.id).reminderCount,0);
  }finally{h.owner.close();}
});

test('RG-06 delegation, report and owner review all reuse the seeded root',()=>{
  const h=fixture();try {
    h.send();const author=h.start(),root=h.roots()[0]!;
    const receipt=h.store.requestCollaboration(author.id,'one-peer',{targets:['claude'],content:'核对日期并回报。',delivery:{acceptance:'说明日期和依据'}});
    assert.equal(receipt.obligationId,root.id);assert.equal(h.roots().length,1);h.finish(author,'等待同伴核对。');
    const peer=h.start(),child=h.read(receipt.childId!);assert.equal(peer.memberId,'claude');
    h.tool(peer,'obligation_report',{obligationId:child.id,version:child.version,outcome:'failed',summary:'两处日期不一致。'});h.finish(peer,'两处日期不一致。');
    const returned=h.start();assert.equal(returned.memberId,author.memberId);
    h.tool(returned,'obligation_review_report',{childId:child.id,reportRevision:1,decision:'accept',reviewedOutcome:'failed',reason:'报告确认了原材料差异。'});
    h.deliver(returned,'已核对，两处日期不一致。');assert.equal(h.read(root.id).state,'delivered');
    assert.equal(h.store.obligations.list(h.cid).length,2);assert.equal(h.store.tasks.list(h.cid).length,1);
  }finally{h.owner.close();}
});

test('RG-07 same request replay is idempotent and changing the guard is rejected',()=>{
  const h=fixture();try {
    const requestId=randomUUID(),content='@Codex 核对材料。',first=h.send(content,true,requestId);const run=h.prepare();
    const before=snapshot(h.owner);assert.equal(h.send(content,true,requestId).source.id,first.source.id);
    assert.throws(()=>h.send(content,false,requestId));assert.deepEqual(snapshot(h.owner),before);
    h.start(run);const old=h.roots()[0]!;h.tool(run,'obligation_open',{goal:'另一个概括'});
    assert.equal(h.roots().length,1);assert.equal(h.read(old.id).goal,content);
  }finally{h.owner.close();}
});

for(const [stage,trigger] of [
  ['task creation',"CREATE TEMP TRIGGER fail_guard_insert BEFORE INSERT ON cc_ordinary_tasks BEGIN SELECT RAISE(ABORT,'synthetic task insert failure'); END"],
  ['root creation after task',"CREATE TEMP TRIGGER fail_guard_insert BEFORE INSERT ON cc_obligations BEGIN SELECT RAISE(ABORT,'synthetic root insert failure'); END"],
  ['link after root and task',"CREATE TEMP TRIGGER fail_guard_insert BEFORE INSERT ON cc_obligation_sources BEGIN SELECT RAISE(ABORT,'synthetic link insert failure'); END"],
] as const) test('RG-08 failure at '+stage+' rolls back the entire prepared admission',()=>{
  const h=fixture();try {
    const {source}=h.send(),before=snapshot(h.owner);
    h.owner.db.exec(trigger);
    assert.equal(h.store.admitNext(),undefined);
    const after=snapshot(h.owner);
    for(const table of ['cc_invocations','cc_responses','cc_batches','cc_contracts','cc_consumptions','cc_ordinary_tasks','cc_obligations','cc_obligation_sources','cc_messages','cc_sources'])
      assert.deepEqual(after[table],before[table],table+' must roll back');
    const d=h.store.detail(h.cid),delivery=d.deliveries[0]!;
    assert.equal(delivery.status,'held');assert.match(delivery.holdReason!,/责任登记未完成/);
    assert.equal(d.events.filter(e=>e.type==='responsibility.guard_failed').length,1);
    h.owner.db.exec('DROP TRIGGER fail_guard_insert');
    h.store.recheckDelivery(delivery.id,{requestId:'retry-after-repair',expectedDeliveryRevision:delivery.revision,expectedSourceRevision:source.revision});
    h.prepare();assert.equal(h.roots().length,1);assert.equal(h.store.tasks.list(h.cid).length,1);
  }finally{h.owner.close();}
});

test('RG-08 crash after prepared commit preserves that exact run and root without invented acceptance',()=>{
  const directory=mkdtempSync(join(tmpdir(),'responsibility-prepared-')),path=join(directory,'db.sqlite'),h=fixture(path);
  let closed=false;try {
    h.send();const run=h.prepare(),root=h.roots()[0]!,task=h.store.tasks.getTask(root.taskId!);
    h.owner.close();closed=true;
    const owner=new Store(path),store=new CollaborationStore(owner,{atomicFollowup:false});try {
      store.recover();store.obligations.reconcile();
      assert.deepEqual(store.obligations.list(h.cid),[root]);assert.equal(store.invocation(run.id).status,'prepared');
      assert.equal(store.invocation(run.id).acceptance,'unknown');assert.equal(store.invocation(run.id).dispatchStarted,false);
      assert.deepEqual(store.tasks.getTask(task.id).executionRef,task.executionRef);assert.equal(store.admitNext(),undefined);
      assert.equal(store.detail(h.cid).evidence.filter(e=>e.kind==='accepted').length,0);
      store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_resumed_prepared'}});
      store.obligations.tool(run.id,'obligation_deliver',{summary:'准确原执行完成核对。'},'deliver-existing');
      store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded','准确原执行完成核对。');
      assert.equal(store.obligations.list(h.cid)[0]!.id,root.id);assert.equal(store.obligations.list(h.cid)[0]!.state,'delivered');
      assert.equal(store.detail(h.cid).invocations.length,1);
    }finally{owner.close();}
  }finally{if(!closed)h.owner.close();rmSync(directory,{recursive:true,force:true});}
});

test('RG-08 queued opt-in survives a restart with the default feature flag disabled',()=>{
  const directory=mkdtempSync(join(tmpdir(),'responsibility-guard-')),path=join(directory,'db.sqlite'),h=fixture(path);
  let closed=false;try {
    const {source}=h.send();h.owner.close();closed=true;
    const owner=new Store(path),store=new CollaborationStore(owner,{atomicFollowup:false});try {
      const run=store.admitNext()!.invocations[0]!,root=store.obligations.list(h.cid)[0]!;
      assert.equal(root.originSourceId,source.id);assert.equal(root.originInvocationId,run.id);assert.equal(store.contract(run.id).responsibilityGuard,'required-v1');
      assert.equal(store.invocation(run.id).acceptance,'unknown');
    }finally{owner.close();}
  }finally{if(!closed)h.owner.close();rmSync(directory,{recursive:true,force:true});}
});

for(const mode of ['prepared-cancel','running-cancel','failed','exit-unknown'] as const)
test('RG-09 '+mode+' cannot schedule a successful-completion reminder',()=>{
  const h=fixture();try {
    h.send();const run=h.prepare(),root=h.roots()[0]!;
    if(mode!=='prepared-cancel')h.start(run);
    if(mode.endsWith('cancel'))h.store.cancel(run.id);
    else if(mode==='failed'){h.store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:1}});h.store.finish(run.id,'failed','运行失败');}
    else h.store.finish(run.id,'succeeded','退出尚未确认。');
    h.store.obligations.reconcile();assert.equal(h.read(root.id).reminderCount,0);
    assert.equal(h.store.detail(h.cid).sources.filter(s=>s.kind==='job_result').length,0);assert.equal(h.store.admitNext(),undefined);
    assert.notEqual(h.read(root.id).state,'delivered');
  }finally{h.owner.close();}
});

test('RG-09 cancelling a wait rejects late observation without resurrecting the root',async()=>{
  const h=fixture();try {
    h.send();const run=h.start(),root=h.roots()[0]!;
    const waiting=h.tool(run,'obligation_wait',{condition:'用户提供材料',deadline:new Date(Date.now()+60000).toISOString(),plan}).obligation;h.finish(run);
    await h.store.obligations.decide(h.cid,root.id,{requestId:'cancel-wait',expectedRevision:waiting.revision,decision:'cancel'});
    assert.throws(()=>h.store.obligations.signal(h.cid,root.id,{requestId:'late',expectedRevision:waiting.revision,waitId:waiting.wait!.id,condition:waiting.wait!.condition,summary:'新材料'}));
    assert.equal(h.read(root.id).state,'cancelled');assert.equal(h.store.admitNext(),undefined);
  }finally{h.owner.close();}
});

test('RG-10 parallel recipients get separate roots and may not deliver each other\'s responsibility',()=>{
  const h=fixture();try {
    const {source}=h.send('@Codex @Claude Code 请分别说明各自的核对结果。');
    const batch=h.store.admitNext()!;assert.equal(batch.invocations.length,2);assert.equal(h.roots().length,2);
    for(const run of batch.invocations)h.start(run);
    const [a,b]=batch.invocations,rootA=h.roots().find(o=>o.owner.memberId===a!.memberId)!,rootB=h.roots().find(o=>o.owner.memberId===b!.memberId)!;
    assert.notEqual(rootA.taskId,rootB.taskId);assert.equal(rootA.originSourceId,source.id);assert.equal(rootB.originSourceId,source.id);
    assert.throws(()=>h.tool(a!,'obligation_deliver',{obligationId:rootB.id,summary:'代替他人交付。'}));
    assert.throws(()=>h.tool(a!,'obligation_wait',{obligationId:rootB.id,condition:'材料待到达',deadline:new Date(Date.now()+60000).toISOString(),plan}));
    assert.throws(()=>h.store.requestCollaboration(a!.id,'borrow-other',{targets:[b!.memberId],content:'核对材料。',delivery:{obligationId:rootB.id,acceptance:'提供依据'}}));
    h.deliver(a!);assert.equal(h.read(rootA.id).state,'delivered');assert.equal(h.read(rootB.id).state,'open');
    h.deliver(b!);assert.equal(h.read(rootB.id).state,'delivered');assert.equal(h.store.admitNext(),undefined);
  }finally{h.owner.close();}
});

test('RG-07 wrong goals or root identifiers cannot replace the seeded goal during wait or delegation',()=>{
  const h=fixture();try {
    h.send();const run=h.start(),root=h.roots()[0]!,before=snapshot(h.owner);
    assert.throws(()=>h.tool(run,'obligation_wait',{goal:'另一个目标',condition:'材料待到达',deadline:new Date(Date.now()+60000).toISOString(),plan}));
    assert.throws(()=>h.store.requestCollaboration(run.id,'rewrite',{targets:['claude'],content:'核对材料。',delivery:{goal:'另一个目标',acceptance:'提供依据'}}));
    assert.throws(()=>h.tool(run,'obligation_wait',{obligationId:'not-the-root',condition:'材料待到达',deadline:new Date(Date.now()+60000).toISOString(),plan}));
    assert.throws(()=>h.store.requestCollaboration(run.id,'wrong-root',{targets:['claude'],content:'核对材料。',delivery:{obligationId:'not-the-root',acceptance:'提供依据'}}));
    assert.deepEqual(snapshot(h.owner),before);assert.equal(h.read(root.id).goal,root.goal);
  }finally{h.owner.close();}
});

for(const mode of ['cancel','retire-instance'] as const)
test('RG-10 '+mode+' of one parallel recipient cannot alter the other delivered root',()=>{
  const h=fixture();try {
    h.send('@Codex @Claude Code 请分别核对材料。');const batch=h.store.admitNext()!;
    assert.equal(batch.invocations.length,2);const [a,b]=batch.invocations;for(const run of batch.invocations)h.start(run);
    h.deliver(a!);const rootA=h.roots().find(o=>o.owner.memberId===a!.memberId)!,taskA=h.store.tasks.getTask(rootA.taskId!);
    const rootB=h.roots().find(o=>o.owner.memberId===b!.memberId)!;
    if(mode==='cancel'){
      h.store.cancel(b!.id);h.store.recordEvidence(b!.id,{kind:'process_exit',detail:{confirmed:true,code:0}});h.store.finish(b!.id,'cancelled','已取消第二位成员。');
    }else{
      h.store.roomMembers.sync(h.cid,[a!.memberId]);h.store.roomMembers.sync(h.cid,[a!.memberId,b!.memberId]);
      assert.throws(()=>h.finish(b!),/成员已变化/);
    }
    h.store.obligations.reconcile();assert.deepEqual(h.read(rootA.id),rootA);assert.deepEqual(h.store.tasks.getTask(taskA.id),taskA);
    assert.equal(h.read(rootB.id).state,'blocked');assert.equal(h.read(rootB.id).reminderCount,0);assert.equal(h.store.admitNext(),undefined);
  }finally{h.owner.close();}
});

test('RG-10 guarded root creation preserves the full 20000-character user goal',()=>{
  const h=fixture();try {
    const content='@Codex '+ '材料'.repeat(9996)+'。';assert.equal(content.length,20000);
    h.send(content);h.prepare();assert.equal(h.roots()[0]!.goal,content);assert.equal(h.store.tasks.list(h.cid)[0]!.description,content);
    assert.throws(()=>h.send(content+'。'));assert.equal(h.roots().length,1);
  }finally{h.owner.close();}
});

test('RG-10 a guarded project continuation reuses the exact prior root without upgrading its goal or acceptance',()=>{
  const directory=mkdtempSync(join(tmpdir(),'responsibility-project-')),workspace=join(directory,'work');mkdirSync(workspace);
  const h=fixture(':memory:',workspace);try {
    writeFileSync(join(workspace,'sample.txt'),'synthetic original');
    const preview=h.store.workbench.previewWorkspace(h.cid,{path:workspace,mode:'project-work',reviewMode:'project'});
    h.store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},h.cid);
    const first=h.store.projects.submit(h.cid,{requestId:randomUUID(),content:'@Codex 修改 sample.txt 并汇报结果。'});
    assert.ok('source' in first);first.source.waitPresentationPolicy='explicit-v1';h.store.visibility.put('cc_sources',first.source);
    const run=h.start(),root=h.tool(run,'obligation_open',{goal:'沿用旧根的修改目标'}).obligation;
    assert.equal(root.acceptBy,'delivery');assert.equal(root.guardOrigin,undefined);assert.equal(root.waitPresentationPolicy,'explicit-v1');
    h.store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:1}});h.store.finish(run.id,'failed','本轮未完成。');
    assert.equal(h.read(root.id).state,'blocked');
    const original=h.store.detail(h.cid).messages.find(m=>m.sourceId===first.source.id && m.author==='user')!;
    const submitted=h.store.projects.submit(h.cid,{requestId:randomUUID(),content:'@Codex 继续修改 sample.txt，完成后交我验收。',replyTo:original.id,responsibilityGuard:true});
    assert.ok('source' in submitted);const resumed=h.prepare();assert.equal(h.roots().length,1);
    assert.equal(h.read(root.id).currentSourceId,submitted.source.id);assert.equal(h.store.tasks.getTask(root.taskId!).executionRef!.invocationId,resumed.id);
    assert.equal(h.read(root.id).goal,root.goal);assert.equal(h.read(root.id).originInvocationId,root.originInvocationId);
    assert.equal(h.read(root.id).acceptBy,'delivery');assert.equal(h.read(root.id).waitPresentationPolicy,'explicit-v1');assert.equal(h.read(root.id).guardOrigin,undefined);
  }finally{h.owner.close();rmSync(directory,{recursive:true,force:true});}
});

for(const mutation of ['source-revision','withdrawn','generation','private','cross-room','contract-policy'] as const)
test('RG-10 stale or unsupported '+mutation+' rejects seed replay without writes',()=>{
  const h=fixture();try {
    const {source}=h.send(),run=h.prepare();
    if(mutation==='contract-policy') {
      const contract=h.store.contract(run.id);delete contract.responsibilityGuard;h.store.visibility.put('cc_contracts',contract);
    }else if(mutation==='generation') {
      run.roomMember!.generation++;h.store.saveInvocation(run);
    }else {
      const changed:SourceWork=structuredClone(source);
      if(mutation==='source-revision')changed.revision++;
      if(mutation==='withdrawn')changed.withdrawnAt=new Date().toISOString();
      if(mutation==='private')changed.visibility={kind:'private',memberIds:['codex']};
      if(mutation==='cross-room')changed.crossRef={transferId:'synthetic-transfer'};
      h.store.visibility.put('cc_sources',changed);
    }
    const before=snapshot(h.owner);assert.throws(()=>h.store.obligations.seedGuardedRoot(source,h.store.invocation(run.id)));
    assert.deepEqual(snapshot(h.owner),before);assert.equal(h.roots().length,1);
  }finally{h.owner.close();}
});
