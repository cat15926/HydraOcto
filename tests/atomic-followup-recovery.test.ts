import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { RecoveryRequest, RuntimeInspection } from '../shared/collaboration.js';
import type { Obligation } from '../shared/obligations.js';

// Fault injection uses only isolated synthetic data and normalized lifecycle
// evidence. These tests are not a real CLI/model acceptance record.
function fixture(path = ':memory:', atomic = true) {
  let owner = new Store(path), store = new CollaborationStore(owner, { atomicFollowup: atomic });
  const cid = store.create({requestId:randomUUID(),title:'25-B 恢复合成回归',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const start = () => {
    const batch=store.admitNext(); assert.ok(batch); assert.equal(batch.invocations.length,1);
    const run=batch.invocations[0]!;
    store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'session',detail:{nativeSessionId:'session-'+run.id,nativeTurnId:'turn-'+run.id,continuity:'fresh'}});
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_recovery_test'}});
    return run.id;
  };
  const finish = (id:string,content='本轮处理结束。') => {
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded',content);
  };
  const tool = (id:string,name:string,args:Record<string,unknown>,callId=randomUUID()) =>
    store.obligations.tool(id,name,args,callId) as {obligation:Obligation};
  const read = (id:string) => store.obligations.list(cid).find(o=>o.id===id)!;
  const delegate = () => {
    store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 独立核对资料，然后向我如实汇报。'});
    const author=start();
    const rootId=atomic ? undefined : tool(author,'obligation_open',{goal:'交付材料核对结论'}).obligation.id;
    const receipt=store.requestCollaboration(author,'delegate',{targets:['claude'],content:'核对日期是否相符。',
      delivery:{...(rootId?{obligationId:rootId}:{goal:'交付材料核对结论'}),version:'材料 V1',acceptance:'给出两处日期及核对依据'}});
    const root=store.obligations.list(cid).find(o=>!o.parentId)!;
    const child=store.obligations.list(cid).find(o=>o.parentId===root.id)!;
    assert.equal(child.originSourceId,receipt.sourceId);
    finish(author,'已委托，等待核对。');
    return {author,root:root.id,child:child.id,peer:start()};
  };
  const report = (peer:string,child:string) => {
    tool(peer,'obligation_report',{obligationId:child,version:read(child).version,outcome:'failed',summary:'材料两处日期不一致：11月1日与11月2日。'});
    return structuredClone(read(child).report!);
  };
  const returns = () => store.detail(cid).sources.filter(s=>s.kind==='job_result');
  const recoveryRequest = (id:string):RecoveryRequest => {
    const i=store.invocation(id);
    return {requestId:randomUUID(),expectedInvocationRevision:i.invocationRevision!,expectedCancelRevision:i.cancelRevision!,
      expectedInputRevision:store.response(i.responseId).inputRevision};
  };
  const observation = (id:string):RuntimeInspection => {
    const i=store.invocation(id);
    return {invocationId:id,carrier:i.member.carrier,nativeSessionId:i.nativeSessionId,nativeTurnId:i.nativeTurnId,
      state:'settled',acceptance:'accepted',teardown:'confirmed',result:{status:'succeeded',content:'原执行准确结果：已提交日期核对报告。'},
      reason:'合成准确原生身份与退出证据',observedAt:new Date().toISOString(),
      evidence:[{kind:'process_exit',detail:{confirmed:true,code:0}}]};
  };
  const restart = () => {
    assert.notEqual(path,':memory:'); owner.close(); owner=new Store(path);
    // A frozen atomic obligation keeps its contract even if the service flag changes.
    store=new CollaborationStore(owner,{atomicFollowup:false}); store.recover();
  };
  return {get owner(){return owner;},get store(){return store;},cid,start,finish,tool,read,delegate,report,returns,recoveryRequest,observation,restart};
}
type Fixture=ReturnType<typeof fixture>;

function returned(h:Fixture) {
  const ids=h.delegate(); h.report(ids.peer,ids.child); h.finish(ids.peer);
  const receipt=h.read(ids.child).reportReceipts![0]!;
  assert.equal(h.read(ids.child).state,'awaiting_acceptance');
  const source=h.store.detail(h.cid).sources.find(s=>s.id===receipt.returnSourceId)!;
  const delivery=h.store.detail(h.cid).deliveries.find(d=>d.sourceId===source.id)!;
  assert.ok(source); assert.ok(delivery);
  return {...ids,receipt:structuredClone(receipt),source:structuredClone(source),delivery:structuredClone(delivery)};
}
function twice(h:Fixture) {h.store.obligations.reconcile();h.store.obligations.reconcile();}
function noExtraPeer(h:Fixture) {
  assert.equal(h.store.detail(h.cid).invocations.filter(i=>i.memberId==='claude').length,1,'Do not repeat the peer business execution.');
}

test('25-B persisted report survives a real store restart and exact recovery returns it once',()=>{
  const dir=mkdtempSync(join(tmpdir(),'atomic-report-restart-')),h=fixture(join(dir,'db.sqlite'));
  try {
    const ids=h.delegate(),saved=h.report(ids.peer,ids.child);
    h.restart(); twice(h);
    assert.equal(h.store.invocation(ids.peer).interruptionCause,'service_restart');
    assert.equal(h.read(ids.child).state,'delivery_pending');
    assert.deepEqual(h.read(ids.child).report,saved); assert.equal(h.returns().length,0);
    assert.equal(h.store.admitNext(),undefined); noExtraPeer(h);
    const req=h.recoveryRequest(ids.peer);
    const result=h.store.resolveRecovery(ids.peer,req,h.observation(ids.peer));
    assert.equal(result.check.resolution,'resolved'); assert.equal(result.invocation.status,'succeeded');
    twice(h);
    const receipt=h.read(ids.child).reportReceipts![0]!;
    assert.deepEqual(receipt.report,saved); assert.equal(receipt.reportRevision,1);
    assert.equal(h.returns().length,1); assert.equal(h.read(ids.child).state,'awaiting_acceptance');
    assert.equal(h.store.resolveRecovery(ids.peer,req,h.observation(ids.peer)).replayed,true);
    const author=h.start(); assert.equal(h.store.contract(author).primarySourceId,receipt.returnSourceId);
    const args={obligationId:ids.root,childId:ids.child,reportRevision:1,decision:'accept',reviewedOutcome:'failed',reason:'核对报告确实说明日期不相符。'};
    h.tool(author,'obligation_review_report',args,'decide-once'); h.tool(author,'obligation_review_report',args,'decide-once');
    assert.equal(h.read(ids.child).reportReceipts!.length,1);
    assert.equal(h.read(ids.child).reportReceipts![0]!.decision?.kind,'accept');
    const consumed=h.store.detail(h.cid).consumptions.filter(c=>c.sourceId===receipt.returnSourceId);
    assert.equal(consumed.length,1); noExtraPeer(h);
  } finally {h.owner.close();rmSync(dir,{recursive:true,force:true});}
});

test('25-B service stop retains the saved report until exact success and confirmed exit',()=>{
  const h=fixture();try {
    const ids=h.delegate(),saved=h.report(ids.peer,ids.child);
    h.store.finish(ids.peer,'interrupted','服务停止，原执行待核查。'); twice(h);
    assert.equal(h.store.invocation(ids.peer).interruptionCause,'service_stop');
    assert.equal(h.read(ids.child).state,'delivery_pending'); assert.equal(h.returns().length,0);
    const unknown={...h.observation(ids.peer),state:'unknown' as const,teardown:'unknown' as const,result:undefined,evidence:[]};
    assert.equal(h.store.resolveRecovery(ids.peer,h.recoveryRequest(ids.peer),unknown).check.resolution,'unresolved');
    twice(h); assert.equal(h.returns().length,0);
    h.store.resolveRecovery(ids.peer,h.recoveryRequest(ids.peer),h.observation(ids.peer)); twice(h);
    assert.deepEqual(h.read(ids.child).reportReceipts![0]!.report,saved);
    assert.equal(h.returns().length,1); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B exit 143 and unknown timeout do not turn a saved report into a failed test or a retry',()=>{
  const h=fixture();try {
    const ids=h.delegate(),saved=h.report(ids.peer,ids.child);
    h.store.recordEvidence(ids.peer,{kind:'process_exit',detail:{confirmed:true,code:143}});
    h.store.finish(ids.peer,'interrupted','超时；仅确认退出码 143，业务结果未知。',undefined,8,'runtime_unknown');
    twice(h); assert.equal(h.read(ids.child).state,'delivery_pending');
    assert.deepEqual(h.read(ids.child).report,saved); assert.equal(h.returns().length,0);
    assert.equal(h.read(ids.child).reminderCount,0); assert.equal(h.store.admitNext(),undefined); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B a successful status without confirmed release cannot deliver or spend a reminder',()=>{
  const h=fixture();try {
    const ids=h.delegate(); h.report(ids.peer,ids.child);
    h.store.finish(ids.peer,'succeeded','状态成功，但尚无释放证据。'); twice(h);
    assert.equal(h.read(ids.child).state,'delivery_pending'); assert.equal(h.returns().length,0);
    assert.equal(h.read(ids.child).reminderCount,0);
    h.store.recordEvidence(ids.peer,{kind:'process_exit',detail:{confirmed:true,code:0}}); twice(h);
    assert.equal(h.returns().length,1); assert.equal(h.read(ids.child).reportReceipts!.length,1); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an accepted successful released peer gets one missing-report reminder, then blocks',()=>{
  const h=fixture();try {
    const ids=h.delegate(); h.finish(ids.peer,'我做完了，但没有提交约定回执。'); twice(h);
    assert.equal(h.read(ids.child).reminderCount,1); assert.equal(h.returns().length,1);
    assert.equal(h.returns()[0]!.requestedTargets[0],'claude');
    const reminder=h.start(); assert.equal(h.store.invocation(reminder).memberId,'claude');
    h.finish(reminder,'仍未提交报告。'); twice(h);
    assert.equal(h.read(ids.child).state,'blocked'); assert.equal(h.read(ids.child).reminderCount,1);
    assert.equal(h.read(ids.child).report,undefined);
    const peerReturns=h.returns().filter(s=>s.requestedTargets.includes('claude'));
    assert.equal(peerReturns.length,1); assert.equal(h.store.detail(h.cid).invocations.filter(i=>i.memberId==='claude').length,2);
    assert.equal(h.returns().filter(s=>s.requestedTargets.includes('codex')).length,1,'Return the known blocking fact to the requester once.');
  } finally {h.owner.close();}
});

test('25-B a known failed execution returns a blocking fact without a missing-report rerun',()=>{
  const h=fixture();try {
    const ids=h.delegate();
    h.store.recordEvidence(ids.peer,{kind:'process_exit',detail:{confirmed:true,code:1}});
    h.store.finish(ids.peer,'failed','CLI 执行失败，未取得约定报告。'); twice(h);
    assert.equal(h.read(ids.child).state,'blocked'); assert.equal(h.read(ids.child).reminderCount,0);
    assert.equal(h.read(ids.child).report,undefined); assert.equal(h.returns().length,1);
    assert.deepEqual(h.returns()[0]!.requestedTargets,['codex']); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B pending report return is reused without creating another source, delivery or report edition',()=>{
  const h=fixture();try {
    const r=returned(h); twice(h);
    assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);
    assert.equal(h.returns().length,1); assert.equal(h.returns()[0]!.id,r.source.id);
    assert.deepEqual(h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id),[r.delivery]); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B a missing unconsumed return delivery is repaired with the same saved identity and report',()=>{
  const h=fixture();try {
    const r=returned(h);
    h.owner.db.prepare('DELETE FROM cc_deliveries WHERE id=?').run(r.delivery.id);
    twice(h);
    const restored=h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id);
    assert.equal(restored.length,1); assert.equal(restored[0]!.id,r.delivery.id); assert.equal(restored[0]!.status,'pending');
    assert.equal(h.returns().length,1); assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);
    const author=h.start(); assert.equal(h.store.contract(author).primarySourceId,r.source.id);
    assert.equal(h.store.detail(h.cid).consumptions.filter(c=>c.sourceId===r.source.id).length,1); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an existing held return is not silently released or copied',()=>{
  const h=fixture();try {
    const r=returned(h),held={...r.delivery,status:'held',holdReason:'合成账户不可用',revision:r.delivery.revision+1};
    h.owner.db.prepare('UPDATE cc_deliveries SET status=?,value=? WHERE id=?').run('held',JSON.stringify(held),held.id);
    twice(h);
    assert.deepEqual(h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id),[held]);
    assert.equal(h.returns().length,1); assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an already consumed return with acceptance and exit unknown is never dispatched twice',()=>{
  const h=fixture();try {
    const r=returned(h),batch=h.store.admitNext()!;
    const author=batch.invocations[0]!.id;h.store.startInvocation(author); // Deliberately no acceptance evidence.
    h.store.recover(); twice(h);
    assert.equal(h.store.invocation(author).acceptance,'unknown');
    assert.equal(h.store.invocation(author).teardown,'unknown');
    assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.returns().length,1); assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);
    assert.equal(h.store.detail(h.cid).consumptions.filter(c=>c.sourceId===r.source.id).length,1); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an explicitly withdrawn return is not resurrected',()=>{
  const h=fixture();try {
    const r=returned(h);h.store.cross.withdraw(r.source); twice(h);
    const d=h.store.detail(h.cid);
    assert.ok(d.sources.find(s=>s.id===r.source.id)!.withdrawnAt);
    assert.equal(d.deliveries.find(x=>x.id===r.delivery.id)!.status,'withdrawn');
    assert.equal(h.returns().length,1); assert.equal(h.store.admitNext(),undefined);
    assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B withdrawing the original request fences an already queued report return',()=>{
  const h=fixture();try {
    const r=returned(h),origin=h.store.detail(h.cid).sources.find(s=>s.id===h.read(r.root).originSourceId)!;
    h.store.cross.withdraw(origin);twice(h);
    assert.equal(h.store.admitNext(),undefined,'Do not expose a cached report after its original request was withdrawn.');
    assert.equal(h.returns().length,1);assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B a prepared return cannot start after its original request is withdrawn',()=>{
  const h=fixture();try {
    const r=returned(h),author=h.store.admitNext()!.invocations[0]!;
    assert.equal(author.dispatchStarted,false);
    const origin=h.store.detail(h.cid).sources.find(s=>s.id===h.read(r.root).originSourceId)!;
    h.store.cross.withdraw(origin);
    assert.throws(()=>h.store.startInvocation(author.id));
    assert.equal(h.store.invocation(author.id).dispatchStarted,false);
    assert.equal(h.returns().length,1);noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B a running return cannot read or accept reports after its original request is withdrawn',()=>{
  const h=fixture();try {
    const r=returned(h),author=h.start();
    const origin=h.store.detail(h.cid).sources.find(s=>s.id===h.read(r.root).originSourceId)!;
    h.store.cross.withdraw(origin);
    assert.throws(()=>h.tool(author,'obligation_list',{}));
    assert.throws(()=>h.tool(author,'obligation_review_report',{
      obligationId:r.root,childId:r.child,reportRevision:1,decision:'accept',reviewedOutcome:'failed',reason:'撤权后不能使用缓存报告作出验收。'
    }));
    assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);
    assert.equal(h.returns().length,1);noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an execution contract prevents replay even if its delivery and consumption rows are lost',()=>{
  const h=fixture();try {
    const r=returned(h),author=h.store.admitNext()!.invocations[0]!;
    h.owner.db.prepare('DELETE FROM cc_consumptions WHERE source_id=?').run(r.source.id);
    h.owner.db.prepare('DELETE FROM cc_deliveries WHERE id=?').run(r.delivery.id);
    twice(h);
    assert.equal(h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id).length,0);
    assert.equal(h.store.detail(h.cid).invocations.filter(i=>i.id===author.id).length,1);
    assert.equal(h.returns().length,1);assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]);noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B an older receipt lacking a frozen return identity is not used to fabricate a delivery',()=>{
  const h=fixture();try {
    const r=returned(h),child=h.read(r.child),receipt=child.reportReceipts![0]!;
    delete receipt.returnDeliveryId;delete receipt.returnSourceRevision;delete receipt.returnSourceDigest;
    h.owner.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(child),child.id);
    h.owner.db.prepare('DELETE FROM cc_deliveries WHERE id=?').run(r.delivery.id);
    twice(h);
    assert.equal(h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id).length,0);
    assert.equal(h.returns().length,1);assert.deepEqual(h.read(r.child).reportReceipts,[receipt]);noExtraPeer(h);
  } finally {h.owner.close();}
});

for(const invalid of ['source_changed','owner_generation_changed'] as const)
test('25-B missing return repair refuses '+invalid,()=>{
  const h=fixture();try {
    const r=returned(h);h.owner.db.prepare('DELETE FROM cc_deliveries WHERE id=?').run(r.delivery.id);
    if(invalid==='source_changed'){
      const altered={...r.source,content:r.source.content+'未经原报告签发的内容',revision:r.source.revision+1};
      h.owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(altered),altered.id);
    }else{
      h.store.roomMembers.sync(h.cid,['claude']);h.store.roomMembers.sync(h.cid,['codex','claude']);
    }
    twice(h);
    assert.equal(h.store.detail(h.cid).deliveries.filter(d=>d.sourceId===r.source.id).length,0);
    assert.equal(h.returns().length,1); assert.equal(h.store.admitNext(),undefined);
    assert.deepEqual(h.read(r.child).reportReceipts,[r.receipt]); noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B cancelling the whole obligation fences late exact recovery and preserves the stored report',async()=>{
  const h=fixture();try {
    const ids=h.delegate(),saved=h.report(ids.peer,ids.child);
    h.store.finish(ids.peer,'interrupted','原进程退出尚未确定。');
    await h.store.obligations.decide(h.cid,ids.root,{requestId:'cancel-root',expectedRevision:h.read(ids.root).revision,decision:'cancel'});
    h.store.resolveRecovery(ids.peer,h.recoveryRequest(ids.peer),h.observation(ids.peer)); twice(h);
    assert.equal(h.read(ids.root).state,'cancelled');assert.equal(h.read(ids.child).state,'cancelled');
    assert.deepEqual(h.read(ids.child).report,saved);assert.equal(h.read(ids.child).reportReceipts?.length??0,0);
    assert.equal(h.returns().length,0);assert.equal(h.store.admitNext(),undefined);noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B stopping only a peer can notify the valid requester but cannot resend its saved report or work',()=>{
  const h=fixture();try {
    const ids=h.delegate(),saved=h.report(ids.peer,ids.child);h.store.cancel(ids.peer);
    h.store.recordEvidence(ids.peer,{kind:'process_exit',detail:{confirmed:true,code:143}});
    h.store.finish(ids.peer,'cancelled','用户停止此执行。');twice(h);
    assert.equal(h.read(ids.child).state,'blocked');assert.notEqual(h.read(ids.root).state,'cancelled');
    assert.deepEqual(h.read(ids.child).report,saved);assert.equal(h.read(ids.child).reportReceipts?.length??0,0);
    assert.equal(h.returns().length,1);assert.deepEqual(h.returns()[0]!.requestedTargets,['codex']);
    assert.ok(!h.returns()[0]!.content.includes(saved.summary),'A cancellation notice must not carry the unaccepted saved report.');
    noExtraPeer(h);
  } finally {h.owner.close();}
});

test('25-B legacy frozen obligations keep their prior interruption behavior',()=>{
  const h=fixture(':memory:',false);try {
    const ids=h.delegate();h.report(ids.peer,ids.child);
    assert.equal(h.read(ids.child).followupPolicy,undefined);
    h.store.finish(ids.peer,'interrupted','旧契约中断。');twice(h);
    assert.equal(h.read(ids.child).state,'blocked');assert.equal(h.returns().length,1);
    assert.equal(h.read(ids.child).reportReceipts?.length??0,0);noExtraPeer(h);
  } finally {h.owner.close();}
});
