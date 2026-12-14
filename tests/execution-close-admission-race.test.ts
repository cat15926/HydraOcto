import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import type {ExecutionLifecycleEvent} from '../shared/execution-lifecycle.js';
function fixture(intercept?:(event:ExecutionLifecycleEvent,write:(event:ExecutionLifecycleEvent)=>void)=>void){
 const owner=new Store(':memory:'),store=new CollaborationStore(owner,{workspace:tmpdir()});
 const room=store.create({requestId:randomUUID(),title:'synthetic persisted-cancel boundary',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
 const source=store.admitSource({conversationId:room.id,kind:'user',content:'Synthetic close admission',requestedTargets:['codex'],depth:0,executionClosePolicy:'drain-v1'});
 const invocation=store.admitNext()!.invocations[0]!;store.startInvocation(invocation.id);
 const identity={invocationId:invocation.id,contractId:store.contract(invocation.id).id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};store.openExecutionClose(invocation.id,identity);
 const controller=new AbortController(),write=(event:ExecutionLifecycleEvent)=>store.recordExecutionCloseEvent(invocation.id,event);
 const lc=createExecutionLifecycle({policy:'drain-v1',identity,controller,persist:event=>intercept?intercept(event,write):write(event)});
 const native=lc.begin({id:'existing-native',kind:'native',business:'not_tracked'});native.started('native-dispatched');
 return {owner,store,id:invocation.id,identity,controller,lc,native,events:()=>owner.db.prepare('SELECT value FROM cc_execution_close_events ORDER BY sequence').all().map(x=>JSON.parse((x as {value:string}).value) as ExecutionLifecycleEvent)};
}
async function accurateClose(h:ReturnType<typeof fixture>){
 assert.equal(h.native.confirm({proof:'native_tree_exit',evidenceId:'exact-native-tree-exit'}),'applied');
 const receipt=await h.lc.close(),permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);
 assert.equal(h.store.invocation(h.id).teardown,'confirmed');assert.equal(receipt.persistenceFailed,false);assert.equal(receipt.releaseEligible,true);return receipt;
}
test('persisted cancellation before local abort rejects a new resource without poisoning exact existing-resource cleanup',async()=>{
 const h=fixture();try{
  h.store.cancel(h.id);assert.equal(h.controller.signal.aborted,false,'exact recovery/polling interval');
  assert.throws(()=>h.lc.begin({id:'late-gateway',kind:'host',business:'not_tracked'}));
  assert.equal(h.lc.snapshot().persistenceFailed,false,'business admission denial is not a database write failure');
  assert.equal(h.controller.signal.aborted,true);assert(!h.lc.snapshot().resources.some(x=>x.id==='late-gateway'));
  const receipt=await accurateClose(h);assert.deepEqual(receipt.resources.map(x=>x.id),['existing-native']);
  const events=h.events();assert.deepEqual(events.map(x=>x.sequence),events.map((_,i)=>i+1));assert(!events.some(x=>x.type==='resource_started'&&x.resource.id==='late-gateway'));
 }finally{h.owner.close();}
});
test('normal synchronous cancel-to-abort path already refuses new work while exact cleanup remains valid',async()=>{
 const h=fixture();try{h.store.cancel(h.id);h.lc.requestStop('user_cancel');assert.throws(()=>h.lc.begin({id:'late-gateway',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,false);await accurateClose(h);}finally{h.owner.close();}
});

test('cancelled admission preserves all in-flight lanes and cannot convert dispatched work to not-started',async()=>{
 const h=fixture();try{
  const host=h.lc.begin({id:'already-running-host',kind:'host',business:'tracked'});host.started('host-dispatched');
  h.store.cancel(h.id);h.store.cancel(h.id);assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));
  const stopped=h.events().filter(x=>x.type==='stop_requested').length;h.lc.requestStop('user_cancel');assert.equal(h.events().filter(x=>x.type==='stop_requested').length,stopped);
  assert.throws(()=>h.native.confirm({proof:'not_started',evidenceId:'false-no-start'}),/Dispatched/);
  h.native.confirm({proof:'native_tree_exit',evidenceId:'native-exit'});let finished=false;const closing=h.lc.close().then(x=>{finished=true;return x;});await Promise.resolve();assert.equal(finished,false);
  assert.equal(h.store.invocation(h.id).teardown,'unknown');host.confirm({proof:'host_request_settled',evidenceId:'host-committed',business:'committed'});
  const receipt=await closing,permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');assert.equal(receipt.resources.length,2);
 }finally{h.owner.close();}
});

test('actual database insert failure remains persistenceFailed and never grants a permit',async()=>{
 const h=fixture();try{
  h.owner.db.exec("CREATE TRIGGER deny_resource BEFORE INSERT ON cc_execution_close_events WHEN json_extract(NEW.value,'$.type')='resource_started' BEGIN SELECT RAISE(ABORT,'synthetic database full'); END");
  assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,true);
  assert.equal(h.native.confirm({proof:'native_tree_exit',evidenceId:'native-exit'}),'unconfirmed');const receipt=await h.lc.close();assert.equal(receipt.releaseEligible,false);assert.throws(()=>h.store.commitExecutionClose(h.id,receipt));assert.equal(h.store.invocation(h.id).teardown,'unknown');
 }finally{h.owner.close();}
});
for(const type of ['stop_requested','sealed'])test('refused admission cannot hide failure writing '+type,async()=>{
 const h=fixture();try{
  h.owner.db.exec(`CREATE TRIGGER deny_stop BEFORE INSERT ON cc_execution_close_events WHEN json_extract(NEW.value,'$.type')='${type}' BEGIN SELECT RAISE(ABORT,'synthetic stop write failure'); END`);
  h.store.cancel(h.id);assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,true);assert(!h.lc.snapshot().resources.some(x=>x.id==='late'));
  const receipt=await h.lc.close();assert.equal(receipt.releaseEligible,false);assert.equal(receipt.closePersisted,false);assert.throws(()=>h.store.commitExecutionClose(h.id,receipt));
 }finally{h.owner.close();}
});
for(const mutate of ['contract','lifecycle','sequence'])test('cancelled admission with wrong '+mutate+' stays a conflict, never a safe refusal',async()=>{
 const h=fixture((event,write)=>{
  if(event.type==='resource_started'&&event.resource.id==='late'){
   const wrong=structuredClone(event);if(mutate==='contract')wrong.identity.contractId='different-contract';else if(mutate==='lifecycle')wrong.identity.lifecycleId='different-lifecycle';else wrong.sequence=1;write(wrong);
  }else write(event);
 });try{
  h.store.cancel(h.id);assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,true);assert.equal((await h.lc.close()).releaseEligible,false);
 }finally{h.owner.close();}
});

test('an identical persisted start can replay after cancellation; changed replay or old identity cannot',async()=>{
 const h=fixture();try{
  const original=h.events().find(x=>x.type==='resource_started')!;h.store.cancel(h.id);const before=h.events();h.store.recordExecutionCloseEvent(h.id,original);assert.deepEqual(h.events(),before);
  assert.throws(()=>h.store.recordExecutionCloseEvent(h.id,{...original,at:original.at+1}));assert.throws(()=>h.store.recordExecutionCloseEvent(h.id,{...original,identity:{...original.identity,lifecycleId:'old-lifecycle'}}));
  assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));await accurateClose(h);
 }finally{h.owner.close();}
});

test('a refusal for a copied event is not proof for the actual event',async()=>{
 const {rejectExecutionResourceAdmission}=await import('../server/collaboration/execution-resource-admission.js');
 const h=fixture((event,write)=>{if(event.type==='resource_started'&&event.resource.id==='late')rejectExecutionResourceAdmission(structuredClone(event),'user_cancel');else write(event);});try{
  h.store.cancel(h.id);assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,true);assert.equal((await h.lc.close()).releaseEligible,false);
 }finally{h.owner.close();}
});

test('lookalike refusal text or code cannot bypass actual storage failure',async()=>{
 const h=fixture((event,write)=>{if(event.type==='resource_started'&&event.resource.id==='late')throw Object.assign(new Error('Stopped execution cannot admit another resource.'),{code:'execution_admission_denied'});else write(event);});try{
  h.store.cancel(h.id);assert.throws(()=>h.lc.begin({id:'late',kind:'host',business:'not_tracked'}));assert.equal(h.lc.snapshot().persistenceFailed,true);assert.equal((await h.lc.close()).releaseEligible,false);
 }finally{h.owner.close();}
});
