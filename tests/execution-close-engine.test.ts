import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {CollaborationEngine} from '../server/collaboration/engine.js';
import type {RuntimeRequest,CollaborationRuntime} from '../shared/collaboration.js';
import {AppError} from '../server/store.js';
import {RuntimeOutcomeUnknown} from '../server/collaboration/runtime-common.js';
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
async function until(predicate:()=>boolean){for(let n=0;n<250;n++){if(predicate())return;await sleep(20);}assert.ok(predicate(),'expected final condition');}
function fixture(invoke:(request:RuntimeRequest,store:CollaborationStore)=>Promise<string>,marked=true){
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{workspace:tmpdir()});
  const room=store.create({requestId:randomUUID(),title:'Synthetic R4 engine',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  let calls=0;
  const runtime:CollaborationRuntime={executionClosePolicy:'drain-v1',probe:async()=>[],invoke:async request=>{calls++;return {text:await invoke(request,store)};}};
  const engine=new CollaborationEngine(store,runtime,{workspace:tmpdir()});
  store.admitSource({conversationId:room.id,kind:'user',content:'核对合成资料',requestedTargets:['codex'],depth:0,...(marked?{executionClosePolicy:'drain-v1' as const}:{})});
  const run=()=>store.detail(room.id).invocations[0]!;
  return {owner,store,room,engine,run,calls:()=>calls,start:()=>engine.start(),close:async()=>{await engine.stop();owner.close();}};
}
function native(request:RuntimeRequest){
  const ticket=request.executionLifecycle!.begin({id:'fixture-native:'+randomUUID(),kind:'native',business:'not_tracked'});ticket.started('fixture-start:'+randomUUID());
  request.onEvent({kind:'prepared',detail:{processStarted:true,source:'synthetic_protocol'}});
  request.onEvent({kind:'accepted',detail:{source:'synthetic_protocol'}});
  return ()=>{ticket.confirm({proof:'native_tree_exit',evidenceId:'fixture-native-exit:'+randomUUID()});request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});request.executionLifecycle!.seal('native_terminal');};
}
test('Engine persists full receipt before exact deferred lease release and reports completion afterwards',async()=>{
  let released=false;const h=fixture(async(r,store)=>{
    const done=native(r);r.deferProjectRelease!(async receipt=>{assert.equal(receipt.releaseEligible,true);assert.equal(store.invocation(r.invocationId).executionClose?.phase,'persisted');assert.equal(store.invocation(r.invocationId).teardown,'unknown');released=true;});
    done();return '已核对合成资料';
  });try{h.start();await until(()=>h.run()?.status==='succeeded');assert.equal(released,true);assert.equal(h.run().executionClose?.phase,'released');assert.equal(h.run().teardown,'confirmed');assert.equal(h.calls(),1);}finally{await h.close();}
});
test('Engine keeps native-terminal invocation protected while already entered tool callback drains',async()=>{
  let release!:()=>void,called=false,released=false;
  const h=fixture(async(r,store)=>{
    const done=native(r);
    store.memory.search=(async()=>{called=true;await new Promise<void>(resolve=>{release=resolve;});return {results:[]};}) as typeof store.memory.search;
    const pending=r.onToolCall('material_search',{query:'synthetic'},'search-1');void pending.catch(()=>{});
    r.deferProjectRelease!(async()=>{released=true;});done();return '工具仍在途的合成原生终态';
  });try{h.start();await until(()=>called);await sleep(50);assert.equal(h.run().teardown,'unknown');assert.equal(h.run().status,'running');assert.equal(released,false);release();await until(()=>h.run().status==='succeeded');assert.equal(released,true);}finally{await h.close();}
});
test('Engine local native exit cannot release after a resource reports unknown',async()=>{
  let releases=0;const h=fixture(async r=>{const done=native(r);const lost=r.executionLifecycle!.begin({id:'lost-host',kind:'host',business:'not_tracked'});lost.started('lost-dispatch');lost.markUnknown('exit_unconfirmed');r.deferProjectRelease!(async()=>{releases++;});done();return 'not publishable success';});
  try{h.start();await until(()=>['interrupted','failed'].includes(h.run()?.status));assert.equal(h.run().status,'interrupted');assert.equal(h.run().teardown,'unknown');assert.equal(h.run().executionClose?.phase,'protected');assert.equal(releases,0);assert.equal(h.calls(),1);}finally{await h.close();}
});
test('Engine cancellation retains original lifecycle identity while current cancellation advances',async()=>{
  let entered=false;const h=fixture(async r=>{const done=native(r);entered=true;await new Promise<void>(resolve=>r.signal.addEventListener('abort',()=>resolve(),{once:true}));done();return 'late success';});
  try{h.start();await until(()=>entered);h.engine.cancel(h.run().id);await until(()=>h.run().status==='cancelled');assert.equal(h.run().executionClose?.identity.cancelRevision,0);assert.equal(h.run().cancelRevision,1);assert.equal(h.run().teardown,'confirmed');assert.equal(h.calls(),1);}finally{await h.close();}
});
test('Engine does not accept bare process_exit without the native resource ledger',async()=>{
  const h=fixture(async r=>{r.onEvent({kind:'accepted',detail:{source:'synthetic'}});r.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});return 'bare event';});
  try{h.start();await until(()=>['interrupted','failed'].includes(h.run()?.status));assert.equal(h.run().teardown,'unknown');assert.notEqual(h.run().executionClose?.phase,'released');}finally{await h.close();}
});
test('unmarked Engine keeps historical raw-exit behavior without injecting lifecycle handles',async()=>{
  const h=fixture(async r=>{assert.equal(r.executionLifecycle,undefined);r.onEvent({kind:'accepted',detail:{source:'synthetic'}});r.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});return 'legacy';},false);
  try{h.start();await until(()=>h.run()?.status==='succeeded');assert.equal(h.run().executionClose,undefined);assert.equal(h.run().teardown,'confirmed');}finally{await h.close();}
});
for(const stage of ['input','session'] as const)test('drain-v1 settles a proven pre-dispatch '+stage+' rejection through an exact no-start receipt',async()=>{
  const h=fixture(async()=>{assert.fail('rejected preflight must not invoke the runtime');});
  if(stage==='input')h.store.prepareInput=()=>{throw new AppError(409,'Synthetic withdrawn material.','verification_material_changed');};
  else h.store.prepareSession=()=>{throw new AppError(409,'Synthetic withdrawn material after identity.','verification_material_changed');};
  try{
    h.start();await until(()=>h.run()?.status==='failed');
    const run=h.run();assert.equal(h.calls(),0);assert.equal(run.dispatchStarted,false);assert.equal(run.acceptance,'not_accepted');
    assert.equal(run.teardown,'confirmed');assert.equal(run.executionClose?.phase,'released');
    const evidence=h.store.detail(h.room.id).evidence.filter(e=>e.invocationId===run.id);
    assert(evidence.some(e=>e.kind==='diagnostic'&&e.detail.observation==='execution_not_started'&&e.detail.lifecycleId===run.executionClose!.identity.lifecycleId));
    assert(!evidence.some(e=>e.kind==='process_exit'),'preflight must not manufacture a process exit');
  }finally{await h.close();}
});
test('an entered asynchronous runtime startup failure is not recast as pre-dispatch no-start',async()=>{
  const h=fixture(async()=>{await Promise.resolve();throw new RuntimeOutcomeUnknown('Synthetic startup channel lost.');});
  try{
    h.start();await until(()=>h.run()?.status==='interrupted');const run=h.run();
    assert.equal(h.calls(),1);assert.equal(run.dispatchStarted,true);assert.equal(run.teardown,'unknown');assert.notEqual(run.executionClose?.phase,'released');
    assert(!h.store.detail(h.room.id).evidence.some(e=>e.invocationId===run.id&&e.kind==='diagnostic'&&e.detail.observation==='execution_not_started'));
  }finally{await h.close();}
});
