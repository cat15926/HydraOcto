import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { InputHandoff } from '../shared/collaboration.js';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';

// Synthetic records only: no model calls or production files are used.
function fixture(atomicFollowup?:boolean) {
  const owner=new Store(':memory:');
  const store=new CollaborationStore(owner,{atomicFollowup});
  const room=store.create({requestId:randomUUID(),title:'25-A 契约边界',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const send=(s:CollaborationStore,label:string,mode:'next_turn'|'continue_current'='next_turn')=>
    s.send(room.id,{requestId:randomUUID(),content:'@Codex '+label,deliveryMode:mode}).source;
  const start=(s:CollaborationStore)=>{
    const run=s.admitNext()!.invocations[0]!;
    s.startInvocation(run.id);
    s.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_boundary_test'}});
    s.recordEvidence(run.id,{kind:'session',detail:{nativeSessionId:'thread-'+run.id,nativeTurnId:'turn-'+run.id}});
    return s.invocation(run.id);
  };
  const finish=(s:CollaborationStore,id:string)=>{
    s.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    s.finish(id,'succeeded','本条请求已经答复。');
  };
  const delivery=(s:CollaborationStore,sourceId:string)=>s.detail(room.id).deliveries.find(d=>d.sourceId===sourceId&&d.memberId==='codex')!;
  return {owner,store,room,send,start,finish,delivery};
}
function observation(h:InputHandoff,state:'accepted'|'read') {
  return {state,nativeSessionId:h.nativeSessionId,nativeTurnId:h.nativeTurnId,nativeDeliveryId:h.nativeDeliveryId,
    reason:'synthetic exact observation',observedAt:new Date().toISOString()};
}

for(const initial of [false,true]) test('25-A source policy '+initial+' → '+!initial+' cannot be consumed in the first prompt',()=>{
  const h=fixture(initial);
  try{
    const first=h.send(h.store,'第一条独立请求');
    const changed=new CollaborationStore(h.owner,{atomicFollowup:!initial});
    const second=h.send(changed,'第二条独立请求');
    const run=changed.admitNext()!.invocations[0]!;
    const prepared=changed.prepareInput(run.id);
    assert.equal(changed.contract(run.id).primarySourceId,first.id);
    assert.equal(changed.contract(run.id).followupPolicy,initial?'atomic-followup-v1':undefined);
    assert.equal(second.followupPolicy,initial?undefined:'atomic-followup-v1');
    assert.deepEqual(changed.response(run.responseId).inputSourceIds,[first.id]);
    assert.equal(h.delivery(changed,second.id).status,'pending');
    assert.equal(prepared.manifest.items.some(i=>i.kind==='request'&&i.reference==='source:'+second.id+'@1'),false);
    changed.startInvocation(run.id);changed.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_boundary_test'}});
    h.finish(changed,run.id);
    const next=changed.admitNext()!.invocations[0]!;
    assert.equal(changed.contract(next.id).primarySourceId,second.id);
    assert.equal(changed.contract(next.id).followupPolicy,second.followupPolicy);
  }finally{h.owner.close();}
});

for(const initial of [false,true]) test('25-A source policy '+initial+' → '+!initial+' cannot enter a running tool read or native steer',()=>{
  const h=fixture(initial);
  try{
    h.send(h.store,'正在独立处理');const run=h.start(h.store);
    const changed=new CollaborationStore(h.owner,{atomicFollowup:!initial});
    const next=h.send(changed,'需按另一契约独立处理','continue_current');
    assert.equal(h.delivery(changed,next.id).continuation,undefined);
    assert.equal(changed.cooperation.canConsume(run,next),false);
    assert.deepEqual(changed.cooperation.pending(run.id),[]);
    assert.throws(()=>changed.cooperation.read(run.id,{sourceIds:[next.id]},'wrong-contract'));
    assert.equal(changed.cooperation.prepareAppend(new Set([run.id])),undefined);
    assert.equal(changed.cooperation.handoffs(h.room.id).length,0);
    assert.equal(h.delivery(changed,next.id).status,'pending');
    assert.equal(changed.response(run.responseId).inputSourceIds.includes(next.id),false);
    h.finish(changed,run.id);
    const resumed=changed.admitNext()!.invocations[0]!;
    assert.equal(changed.contract(resumed.id).primarySourceId,next.id);
    assert.equal(changed.contract(resumed.id).followupPolicy,next.followupPolicy);
  }finally{h.owner.close();}
});

for(const atomicFollowup of [false,true]) test('25-A same policy '+atomicFollowup+' preserves prompt merge, tool consumption and native steer',()=>{
  const h=fixture(atomicFollowup);
  try{
    h.send(h.store,'primary');const merged=h.send(h.store,'prompt addition');const run=h.start(h.store);
    assert.equal(h.store.response(run.responseId).inputSourceIds.includes(merged.id),true);
    const read=h.send(h.store,'tool addition');
    assert.equal(h.store.cooperation.canConsume(run,read),true);
    assert.equal(h.store.cooperation.read(run.id,{sourceIds:[read.id]},'same-policy').sources[0]!.id,read.id);
    const appended=h.send(h.store,'native addition','continue_current');
    assert.equal(h.delivery(h.store,appended.id).continuation?.invocationId,run.id);
    const handoff=h.store.cooperation.prepareAppend(new Set([run.id]))!;assert.ok(handoff);
    assert.equal(handoff.sourceId,appended.id);
    h.store.cooperation.appendResult(handoff.id,observation(handoff,'accepted'));
    assert.equal(h.delivery(h.store,appended.id).status,'consumed');
    assert.equal(h.store.response(run.responseId).inputSourceIds.includes(appended.id),true);
  }finally{h.owner.close();}
});

test('25-A a persisted incompatible continuation is left for a separate turn before any send',()=>{
  const h=fixture(false);
  try{
    h.send(h.store,'primary');const run=h.start(h.store),source=h.send(h.store,'queued append','continue_current');
    // Simulate a continuation recorded by a candidate which did not enforce
    // policy compatibility. The consumer rechecks even with valid saved IDs.
    h.store.visibility.put('cc_sources',{...source,followupPolicy:'atomic-followup-v1'});
    assert.equal(h.store.cooperation.prepareAppend(new Set([run.id])),undefined);
    assert.equal(h.store.cooperation.handoffs(h.room.id).length,0);
    const pending=h.delivery(h.store,source.id);
    assert.equal(pending.status,'pending');assert.equal(pending.continuation?.fallback,true);
    assert.match(pending.continuation!.reason!,/契约不同/);
    assert.equal(h.store.response(run.responseId).inputSourceIds.includes(source.id),false);
  }finally{h.owner.close();}
});

test('25-A an incompatible sent append remains unknown without consuming or resending its source',()=>{
  const h=fixture(false);
  try{
    h.send(h.store,'primary');const run=h.start(h.store),source=h.send(h.store,'sent append','continue_current');
    const handoff=h.store.cooperation.prepareAppend(new Set([run.id]))!;assert.ok(handoff);
    h.store.visibility.put('cc_sources',{...source,followupPolicy:'atomic-followup-v1'});
    const result=h.store.cooperation.appendResult(handoff.id,observation(handoff,'accepted'));
    assert.equal(result.state,'unknown');assert.equal(h.delivery(h.store,source.id).status,'held');
    assert.equal(h.store.response(run.responseId).inputSourceIds.includes(source.id),false);
    assert.equal(h.store.cooperation.prepareAppend(new Set([run.id])),undefined);
    assert.equal(h.store.cooperation.handoffs(h.room.id).length,1);
  }finally{h.owner.close();}
});

test('25-A a newly assigned user task can atomically delegate using its existing task as the root',()=>{
  const h=fixture(true);
  try{
    const task=h.store.tasks.create(h.room.id,{requestId:randomUUID(),title:'核对资料',description:'请同伴核对两个日期，再向用户汇报。',ownerMemberId:'codex'}).task;
    const run=h.start(h.store),contract=h.store.contract(run.id);
    const source=h.store.detail(h.room.id).sources.find(s=>s.id===contract.primarySourceId)!;
    assert.equal(source.kind,'task');assert.equal(source.taskRef?.taskId,task.id);
    assert.equal(contract.obligationPolicy,true);assert.equal(contract.reportAcceptancePolicy,'owner-review-v1');
    assert.equal(contract.followupPolicy,'atomic-followup-v1');
    const result=h.store.requestCollaboration(run.id,'first-task-action',{targets:['claude'],content:'请独立核对两个日期。',
      delivery:{goal:'交付资料核对结论',acceptance:'报告两个日期及是否一致'}});
    const detail=h.store.detail(h.room.id),root=detail.obligations!.find(o=>o.id===result.obligationId)!;
    assert.ok(root);assert.equal(root.taskId,task.id);assert.equal(root.originSourceId,source.id);
    assert.equal(root.goal,'交付资料核对结论');assert.equal(root.state,'delegated');
    assert.equal(detail.obligations!.filter(o=>!o.parentId).length,1);
    assert.equal(detail.obligations!.find(o=>o.id===result.childId)!.parentId,root.id);
    assert.equal(detail.tasks!.length,1);
  }finally{h.owner.close();}
});

test('25-A the default task entry keeps the explicit legacy registration and delegation contract',()=>{
  const h=fixture();
  try{
    const task=h.store.tasks.create(h.room.id,{requestId:randomUUID(),title:'原有任务',description:'按原流程请同伴核对。',ownerMemberId:'codex'}).task;
    const run=h.start(h.store),contract=h.store.contract(run.id);
    assert.equal(contract.obligationPolicy,true);assert.equal(contract.followupPolicy,undefined);
    assert.equal(contract.reportAcceptancePolicy,undefined);
    assert.throws(()=>h.store.requestCollaboration(run.id,'new-shape',{targets:['claude'],content:'请核对。',
      delivery:{goal:'新式委托不得静默生效',acceptance:'报告'}}));
    assert.deepEqual(h.store.obligations.list(h.room.id),[]);
    assert.equal(h.store.detail(h.room.id).sources.length,1);
    const opened=h.store.obligations.tool(run.id,'obligation_open',{goal:'按原流程核对并交付'},'legacy-open') as {obligation:{id:string;taskId:string}};
    assert.equal(opened.obligation.taskId,task.id);
    const result=h.store.requestCollaboration(run.id,'legacy-delivery',{targets:['claude'],content:'请核对材料 V1。',
      delivery:{obligationId:opened.obligation.id,version:'V1',acceptance:'两个日期一致'}});
    assert.ok(result.sourceId);assert.equal(result.actionId,undefined);
    assert.equal(h.store.detail(h.room.id).sources.find(s=>s.id===result.sourceId)!.followupPolicy,undefined);
    assert.equal(h.store.obligations.list(h.room.id).length,2);
    assert.equal(h.store.detail(h.room.id).tasks!.length,1);
  }finally{h.owner.close();}
});
