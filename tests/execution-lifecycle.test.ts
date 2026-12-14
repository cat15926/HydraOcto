import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createExecutionLifecycle,type LifecycleClock} from '../server/collaboration/execution-lifecycle.js';
import {executionClosePolicy,type ExecutionCloseIdentity,type ExecutionLifecycleEvent,type ExecutionResource,type ExecutionLifecycle} from '../shared/execution-lifecycle.js';

class Clock implements LifecycleClock {
  time=0;next=0;pending=new Map<number,{at:number;run:()=>void}>();all=new Map<number,()=>void>();
  now(){return this.time;}
  setTimeout(run:()=>void,ms:number){const id=++this.next;this.pending.set(id,{at:this.time+ms,run});this.all.set(id,run);return id;}
  clearTimeout(id:unknown){this.pending.delete(id as number);}
  advance(ms:number){const end=this.time+ms;for(;;){const next=[...this.pending].sort((a,b)=>a[1].at-b[1].at).find(([,v])=>v.at<=end);if(!next)break;this.time=next[1].at;this.pending.delete(next[0]);next[1].run();}this.time=end;}
  stale(id:number){this.all.get(id)!();}
}
let n=0;
function fixture(extra:{persist?:(e:ExecutionLifecycleEvent)=>void;clock?:Clock;controller?:AbortController}={}){
  const count=++n,clock=extra.clock??new Clock(),events:ExecutionLifecycleEvent[]=[],controller=extra.controller??new AbortController();
  const identity:ExecutionCloseIdentity={invocationId:'run-'+count,contractId:'contract-'+count,lifecycleId:'life-'+count,sourceRevision:2,cancelRevision:0};
  const life=createExecutionLifecycle({policy:executionClosePolicy,identity,controller,clock,persist:event=>{extra.persist?.(event);events.push(structuredClone(event));}});
  return {life,clock,events,controller,identity};
}
const native=(life:ExecutionLifecycle)=>life.begin({id:'native',kind:'native',business:'not_tracked'});
const exit={evidenceId:'native-exit',proof:'native_tree_exit'} as const;
const flush=()=>new Promise<void>(resolve=>queueMicrotask(resolve));

test('fence waits exactly 15 seconds once; stop shares the engine controller and is not an exit receipt',async()=>{
  const {life,clock,events,controller}=fixture();native(life);
  assert.equal(life.signal,controller.signal);
  let engineStopped=0,vmStopped=0;life.signal.addEventListener('abort',()=>engineStopped++);controller.signal.addEventListener('abort',()=>vmStopped++);
  assert.equal(life.fence('upstream_http'),true);clock.advance(10_000);assert.equal(life.fence('transport_exception'),false);
  const closing=life.close();let closed=false;void closing.then(()=>{closed=true;});
  clock.advance(4999);assert.equal(controller.signal.aborted,false);clock.advance(1);await flush();
  assert.equal(engineStopped,1);assert.equal(vmStopped,1);assert.equal(closed,false);
  assert.equal(life.snapshot().resources[0].local,'active');assert.equal(life.snapshot().stopReason,'gateway_grace');
  assert.equal(events.filter(e=>e.type==='fenced').length,1);assert.equal(events.filter(e=>e.type==='stop_requested').length,1);
  life.quarantine('exit_unconfirmed');const receipt=await closing;assert.equal(receipt.releaseEligible,false);assert.deepEqual(receipt.protectedResourceIds,['native']);
});

test('a native terminal cancels the old grace without marking native or host resources exited',async()=>{
  const {life,clock}=fixture(),proc=native(life),host=life.begin({id:'host-request',kind:'host',business:'not_tracked'});
  life.fence('upstream_http');const timer=clock.next;clock.advance(14999);const closing=life.close();
  life.seal('native_terminal');clock.advance(300_000);clock.stale(timer);assert.equal(life.signal.aborted,false);
  let done=false;void closing.then(()=>done=true);proc.confirm(exit);await flush();assert.equal(done,false);
  host.confirm({evidenceId:'response-ended',proof:'host_request_settled'});const r=await closing;
  assert.equal(r.releaseEligible,true);assert.equal(r.nativeTerminalAt,14999);assert.equal(r.localSettled,true);
});

test('user cancel wins against simultaneous grace and late callbacks never touch the next lifecycle',async()=>{
  const clock=new Clock(),a=fixture({clock}),aProc=native(a.life);a.life.fence('upstream_http');const staleTimer=clock.next;
  clock.advance(14999);assert.equal(a.life.requestStop('user_cancel'),true);assert.equal(a.life.requestStop('execution_deadline'),false);
  aProc.confirm(exit);const aReceipt=await a.life.close();const b=fixture({clock}),bProc=native(b.life);
  clock.advance(60000);clock.stale(staleTimer);
  assert.equal(aReceipt.stopReason,'user_cancel');assert.equal(b.life.signal.aborted,false);
  assert.equal(a.life.requestStop('gateway_grace'),false);assert.equal(aProc.markUnknown('control_lost'),'ignored_closed');
  assert.equal(b.life.snapshot().resources[0].local,'active');bProc.confirm(exit);await b.life.close();
});

test('fence seals new tools immediately while existing side-effecting tool drains without a second call',async()=>{
  const {life,clock}=fixture(),proc=native(life);let writes=0;
  const ticket=life.begin({id:'write-call',kind:'tool',business:'tracked'});writes++;
  life.fence('incomplete_stream');assert.throws(()=>life.begin({id:'second-write',kind:'tool',business:'tracked'}),/no longer admits/);
  const close=life.close();proc.confirm(exit);clock.advance(15000);assert.equal(life.signal.aborted,true);
  let settled=false;void close.then(()=>settled=true);await flush();assert.equal(settled,false);
  ticket.confirm({evidenceId:'original-commit',proof:'tool_callback_settled',business:'committed'});
  const receipt=await close;assert.equal(receipt.releaseEligible,true);assert.equal(writes,1);
  assert.equal(ticket.confirm({evidenceId:'original-commit',proof:'tool_callback_settled',business:'committed'}),'ignored_closed');
});

test('local completion with a lost business receipt remains protected; rejected promise alone proves nothing',async()=>{
  const {life}=fixture(),proc=native(life),write=life.begin({id:'push',kind:'tool',business:'tracked'});
  await assert.rejects(Promise.reject(new Error('response lost')));assert.equal(life.snapshot().resources[1].local,'active');
  assert.throws(()=>write.confirm({evidenceId:'process-closed',proof:'tool_callback_settled'}),/explicit business/);
  proc.confirm(exit);write.confirm({evidenceId:'process-closed',proof:'tool_callback_settled',business:'unknown'});
  const r=await life.close();assert.equal(r.localSettled,true);assert.equal(r.releaseEligible,false);
  assert.deepEqual(r.protectedResourceIds,[]);assert.deepEqual(r.protectedBusinessIds,['push']);assert.equal(r.quarantineReason,'business_unknown');
});

test('explicitly uncommitted local work can drain; native exit cannot masquerade as host exit',async()=>{
  const {life}=fixture(),proc=native(life),host=life.begin({id:'host-tool',kind:'host',business:'tracked'});
  assert.throws(()=>host.confirm({...exit,business:'not_committed'}),/matching resource/);
  proc.confirm(exit);host.confirm({evidenceId:'host-exit',proof:'host_tree_exit',business:'not_committed'});
  assert.equal((await life.close()).releaseEligible,true);
});

test('unknown resource exit is sticky and is not changed by an unrelated successful operation',async()=>{
  const {life}=fixture(),proc=native(life),host=life.begin({id:'host',kind:'host',business:'not_tracked'});
  proc.markUnknown('control_lost');host.confirm({evidenceId:'host-exit',proof:'host_tree_exit'});
  const r=await life.close();assert.equal(r.localSettled,false);assert.deepEqual(r.protectedResourceIds,['native']);
  assert.equal(proc.confirm(exit),'ignored_closed');assert.equal(r.releaseEligible,false);
});

test('same ticket confirmations replay once; conflicting results quarantine the exact lifecycle',async()=>{
  const {life,events}=fixture(),proc=native(life);assert.equal(proc.confirm(exit),'applied');assert.equal(proc.confirm({...exit}),'replayed');
  assert.throws(()=>proc.confirm({...exit,evidenceId:'other-exit'}),/different completion/);
  const receipt=await life.close();assert.equal(receipt.releaseEligible,false);assert.equal(receipt.stopReason,'resource_conflict');
  assert.equal(events.filter(e=>e.type==='resource_settled').length,1);
});

test('empty registry is not evidence; explicit no-execution-started proof permits preflight close',async()=>{
  const none=fixture();assert.equal((await none.life.close()).quarantineReason,'missing_start_proof');
  const f=fixture();f.life.confirmNoExecutionStarted('preflight-observation');f.life.confirmNoExecutionStarted('preflight-observation');
  assert.throws(()=>native(f.life),/no longer admits/);const r=await f.life.close();assert.equal(r.releaseEligible,true);assert.equal(r.resources.length,0);
  const started=fixture();native(started.life);assert.throws(()=>started.life.confirmNoExecutionStarted('not-valid'),/conflicts/);started.life.quarantine('control_lost');await started.life.close();
});

test('managed job transfer avoids waiting for its long-lived task but needs a durable owner witness',async()=>{
  const {life}=fixture(),proc=native(life),job=life.begin({id:'service',kind:'job',business:'tracked'});
  assert.throws(()=>job.transfer({evidenceId:'ack',managedJobId:'service-1',ownerId:''}),/evidenced owner/);
  const transfer={evidenceId:'owner-ack',managedJobId:'service-1',ownerId:'service-manager'};
  assert.equal(job.transfer(transfer),'applied');assert.equal(job.transfer({...transfer}),'replayed');
  proc.confirm(exit);const r=await life.close();assert.equal(r.releaseEligible,true);assert.equal(r.resources[1].local,'transferred');
  assert.equal(r.resources[1].businessState,'pending'); // transferred responsibility is not business success
});

test('fenced or stopped jobs cannot be adopted and unknown jobs keep protection',async()=>{
  for(const trigger of ['fence','stop'] as const){
    const {life}=fixture(),job=life.begin({id:'service',kind:'job',business:'tracked'});
    if(trigger==='fence')life.fence('upstream_http');else life.requestStop('user_cancel');
    assert.throws(()=>job.transfer({evidenceId:'ack',managedJobId:'service-1',ownerId:'manager'}),/cannot transfer/);
    job.markUnknown('exit_unconfirmed');const r=await life.close();assert.equal(r.releaseEligible,false);assert.deepEqual(r.protectedBusinessIds,['service']);
  }
});

test('a tool cannot transfer responsibility using a managed-job shaped receipt',async()=>{
  const {life}=fixture(),tool=life.begin({id:'write',kind:'tool',business:'tracked'});
  assert.throws(()=>tool.transfer({evidenceId:'ack',managedJobId:'job',ownerId:'manager'}),/Only a managed job/);
  tool.markUnknown('evidence_unavailable');await life.close();
});

test('close is a single promise; repeated seals and stop requests do not write unbounded evidence',async()=>{
  const {life,events,clock}=fixture(),proc=native(life);life.fence('upstream_http');
  const close=life.close();assert.equal(life.close(),close);
  for(let i=0;i<500;i++){life.seal('adapter_finished');life.fence('transport_exception');}
  life.requestStop('service_stop');for(let i=0;i<500;i++)life.requestStop('user_cancel');
  proc.confirm(exit);await close;clock.advance(60000);assert.equal(clock.pending.size,0);
  assert.equal(events.filter(e=>e.type==='close_recorded').length,1);assert.equal(events.filter(e=>e.type==='sealed').length,1);
  assert.equal(events.filter(e=>e.type==='stop_requested').length,1);
});

test('closing persistence failure cannot produce a release receipt even when every resource exited',async()=>{
  const {life}=fixture({persist:event=>{if(event.type==='close_recorded')throw new Error('storage unavailable');}}),proc=native(life);
  proc.confirm(exit);const r=await life.close();assert.equal(r.localSettled,true);assert.equal(r.closePersisted,false);assert.equal(r.releaseEligible,false);
  assert.equal(r.quarantineReason,'persistence_failed');assert.equal(life.signal.aborted,true);
  assert.equal(await life.close(),r);
});

test('registration is durably attempted before work; failed registration does not hand a ticket to the caller',async()=>{
  let called=0;const {life}=fixture({persist:event=>{if(event.type==='resource_started'){called++;throw new Error('DB full');}}});
  let workStarted=false;assert.throws(()=>{native(life);workStarted=true;},/registration/);assert.equal(called,1);assert.equal(workStarted,false);
  const r=await life.close();assert.equal(r.releaseEligible,false);assert.equal(r.persistenceFailed,true);assert.equal(r.resources[0].local,'active');
});

test('settlement storage failure leaves the ticket protected, not merely a logged error',async()=>{
  const {life}=fixture({persist:e=>{if(e.type==='resource_settled')throw new Error('commit unknown');}}),proc=native(life);
  assert.equal(proc.confirm(exit),'unconfirmed');const r=await life.close();assert.equal(r.releaseEligible,false);assert.deepEqual(r.protectedResourceIds,['native']);
});

test('external cancellation also closes admission and reaches the same runtime signal',async()=>{
  const {life,controller}=fixture(),proc=native(life);controller.abort(new Error('user cancelled'));
  assert.equal(life.snapshot().stopReason,'external_abort');assert.equal(life.signal,controller.signal);assert.throws(()=>native(life),/no longer admits/);
  proc.confirm(exit);await life.close();
});

test('one controller cannot be reused across turns, including after the first lifecycle closed',async()=>{
  const {life,controller}=fixture();life.confirmNoExecutionStarted('preflight');await life.close();
  assert.throws(()=>fixture({controller}),/already owned/);
});

test('unknown close has no forged exits and does not wait forever on an inaccessible callback',async()=>{
  const {life,events}=fixture();native(life);life.begin({id:'host',kind:'host',business:'tracked'});
  const close=life.close();life.quarantine('control_lost');const r=await close;
  assert.equal(r.releaseEligible,false);assert.deepEqual(r.protectedResourceIds,['native','host']);
  assert.equal(events.some(e=>e.type==='resource_settled'),false);assert.equal(life.signal.aborted,true);
});

test('mutation of caller inputs, snapshots and receipt objects cannot change the safety decision',async()=>{
  const {life,identity}=fixture();identity.invocationId='another';assert.notEqual(life.identity.invocationId,'another');
  const meta:ExecutionResource={id:'host',kind:'host',business:'tracked'},ticket=life.begin(meta);meta.business='not_tracked';
  const snap=life.snapshot();snap.resources[0].local='settled';snap.resources[0].businessState='committed';assert.equal(life.snapshot().resources[0].local,'active');
  ticket.confirm({evidenceId:'host-end',proof:'host_request_settled',business:'unknown'});const r=await life.close();
  assert.throws(()=>{r.releaseEligible=true;},TypeError);assert.equal(r.releaseEligible,false);
});

test('opaque IDs and fixed enums exclude raw paths and failure payloads from durable events',async()=>{
  const {life,events}=fixture();
  assert.throws(()=>life.begin({id:'/Users/private/project',kind:'tool',business:'tracked'}),/Invalid/);
  assert.throws(()=>life.fence('secret upstream body' as never),/Invalid/);
  life.confirmNoExecutionStarted('preflight');await life.close();assert(!JSON.stringify(events).includes('/Users/private'));
});

test('capability diagnostics marker is not a substitute for the independent close policy',()=>{
  assert.throws(()=>createExecutionLifecycle({policy:'capability-v1' as never,identity:{invocationId:'r',contractId:'c',lifecycleId:'l',sourceRevision:1,cancelRevision:0},controller:new AbortController(),persist(){}}),/policy/);
});

test('grace starts at the first fence, never at execution start or the upstream request start',async()=>{
  const {life,clock}=fixture(),proc=native(life);clock.advance(80000);life.fence('upstream_http');
  clock.advance(14999);assert.equal(life.signal.aborted,false);clock.advance(1);assert.equal(life.signal.aborted,true);
  assert.equal(life.snapshot().fencedAt,80000);assert.equal(life.snapshot().stoppedAt,95000);proc.confirm(exit);await life.close();
});

test('an asynchronous persistence function cannot silently acknowledge durable registration',async()=>{
  const identity={invocationId:'async-run',contractId:'async-contract',lifecycleId:'async-life',sourceRevision:1,cancelRevision:0};
  const life=createExecutionLifecycle({policy:executionClosePolicy,identity,controller:new AbortController(),persist:async()=>{throw new Error('async DB failure');}});
  assert.equal(life.snapshot().persistenceFailed,true);assert.throws(()=>native(life),/no longer admits/);
  const receipt=await life.close();assert.equal(receipt.releaseEligible,false);assert.equal(receipt.closePersisted,false);await flush();
});

test('cancellation during durable begin does not return permission to start a side effect',async()=>{
  const controller=new AbortController(),{life}=fixture({controller,persist:e=>{if(e.type==='resource_started')controller.abort();}});
  let performed=false;assert.throws(()=>{life.begin({id:'write',kind:'tool',business:'tracked'});performed=true;},/admission ended/);
  assert.equal(performed,false);const receipt=await life.close();assert.equal(receipt.releaseEligible,false);assert.deepEqual(receipt.protectedResourceIds,['write']);
});

test('cancel while the fence record is written cannot rearm a grace timer after stopping',async()=>{
  const controller=new AbortController(),{life,clock}=fixture({controller,persist:e=>{if(e.type==='fenced')controller.abort();}}),proc=native(life);
  life.fence('upstream_http');assert.equal(clock.pending.size,0);assert.equal(life.snapshot().stopReason,'external_abort');
  proc.confirm(exit);await life.close();
});

test('an initially cancelled lifecycle only releases with an explicit preflight no-start witness',async()=>{
  const controller=new AbortController();controller.abort();const {life}=fixture({controller});
  assert.throws(()=>native(life),/no longer admits/);life.confirmNoExecutionStarted('not-dispatched');
  const r=await life.close();assert.equal(r.releaseEligible,true);assert.equal(r.stopReason,'external_abort');
});

test('duplicate resource registration cannot hide a second operation behind the same ticket',async()=>{
  const {life,events}=fixture(),proc=native(life);assert.throws(()=>native(life),/already registered/);
  assert.equal(events.filter(e=>e.type==='resource_started').length,1);proc.confirm(exit);await life.close();
});
