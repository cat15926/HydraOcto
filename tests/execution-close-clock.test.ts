import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import type {ExecutionLifecycleEvent} from '../shared/execution-lifecycle.js';

for(const boundary of ['native-terminal','user-stop','fence-then-native-terminal'] as const)test('close grants permit when clock advances between observations: '+boundary,async()=>{
  const owner=new Store(':memory:');
  const store=new CollaborationStore(owner,{executionClosePolicy:'drain-v1'});
  try{
    const {id:cid}=store.create({requestId:randomUUID(),title:'R4 clock boundary',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
    const source=store.send(cid,{requestId:randomUUID(),content:'@Codex 合成时间戳测试。'}).source;
    const id=store.admitNext()!.invocations[0]!.id;
    store.startInvocation(id);
    const identity={invocationId:id,contractId:store.contract(id).id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};
    const raw:ExecutionLifecycleEvent[]=[];
    let ticks=1000;
    store.openExecutionClose(id,identity);
    const lc=createExecutionLifecycle({policy:'drain-v1',identity,controller:new AbortController(),persist:event=>{
      store.recordExecutionCloseEvent(id,event);
      raw.push(event);
    },clock:{now:()=>ticks++,setTimeout:()=>1,clearTimeout:()=>{}}});
    const native=lc.begin({id:'local-identity-fixture',kind:'native',business:'not_tracked'});
    native.started('start-local-fixture');
    if(boundary==='user-stop')lc.requestStop('user_cancel');
    if(boundary==='fence-then-native-terminal')lc.fence('upstream_http');
    native.confirm({proof:'native_tree_exit',evidenceId:'exit-local-fixture'});
    if(boundary!=='user-stop')lc.seal('native_terminal');
    const receipt=await lc.close();
    assert.equal(receipt.releaseEligible,true);
    assert.equal(receipt.closedAt,raw.find(e=>e.type==='close_recorded')!.at);
    for(const [field,type] of [['fencedAt','fenced'],['stoppedAt','stop_requested'],['sealedAt','sealed'],['nativeTerminalAt','native_terminal_observed']] as const){
      assert.equal(receipt[field],raw.find(e=>e.type===type)?.at,field+' must reuse its durable observation timestamp');
    }
    let permit:ReturnType<typeof store.commitExecutionClose>|undefined;
    let errorCode:string|null=null;
    try{permit=store.commitExecutionClose(id,receipt);}catch(error){errorCode=(error as {code:string}).code;}
    console.log(JSON.stringify({boundary,receipt:{fencedAt:receipt.fencedAt,stoppedAt:receipt.stoppedAt,sealedAt:receipt.sealedAt,nativeTerminalAt:receipt.nativeTerminalAt,releaseEligible:receipt.releaseEligible},
     durable:raw.filter(e=>['fenced','stop_requested','sealed','native_terminal_observed'].includes(e.type)).map(e=>[e.type,e.at]),errorCode,phase:store.invocation(id).executionClose?.phase}));
    assert(permit,'a valid resource ledger must grant the permit even when a single transition crosses a clock tick');
    store.recordExecutionLeaseReleased(id,permit,true);
    assert.equal(store.invocation(id).teardown,'confirmed');
  }finally{owner.close();}
});

function clockFixture(){
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{executionClosePolicy:'drain-v1'});
  const room=store.create({requestId:randomUUID(),title:'Synthetic close clock',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  const source=store.send(room.id,{requestId:randomUUID(),content:'@Codex 时间边界。'}).source;
  const invocation=store.admitNext()!.invocations[0]!;store.startInvocation(invocation.id);
  const identity={invocationId:invocation.id,contractId:store.contract(invocation.id).id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};
  const raw:ExecutionLifecycleEvent[]=[],timers=new Map<number,()=>void>();let tick=5000,nextTimer=0;
  const controller=new AbortController();store.openExecutionClose(invocation.id,identity);
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity,controller,persist:event=>{store.recordExecutionCloseEvent(invocation.id,event);raw.push(event);},clock:{
    now:()=>tick++,setTimeout:callback=>{timers.set(++nextTimer,callback);return nextTimer;},clearTimeout:handle=>{timers.delete(handle as number);},
  }});
  const native=lifecycle.begin({id:'clock-native',kind:'native',business:'not_tracked'});native.started('clock-dispatch');
  return {owner,store,id:invocation.id,lifecycle,native,raw,controller,timers};
}

for(const stop of ['external-abort','gateway-grace'] as const)test('derived stop timestamps retain exact persisted values: '+stop,async()=>{
  const h=clockFixture();try{
    if(stop==='external-abort')h.controller.abort();
    else{h.lifecycle.fence('upstream_http');assert.equal(h.timers.size,1);[...h.timers.values()][0]!();}
    h.native.confirm({proof:'native_tree_exit',evidenceId:'clock-native-exit'});
    const receipt=await h.lifecycle.close();
    for(const [field,type] of [['fencedAt','fenced'],['stoppedAt','stop_requested'],['sealedAt','sealed']] as const)assert.equal(receipt[field],h.raw.find(e=>e.type===type)?.at);
    assert.equal(receipt.closedAt,h.raw.find(e=>e.type==='close_recorded')!.at);
    const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

for(const field of ['fencedAt','stoppedAt','sealedAt','nativeTerminalAt'] as const)test('one millisecond tampering remains rejected for '+field,async()=>{
  const h=clockFixture();try{
    h.lifecycle.fence('upstream_http');h.lifecycle.requestStop('user_cancel');
    h.native.confirm({proof:'native_tree_exit',evidenceId:'clock-native-exit'});h.lifecycle.seal('native_terminal');
    const receipt=await h.lifecycle.close();assert.equal(receipt.releaseEligible,true);
    assert.throws(()=>h.store.commitExecutionClose(h.id,{...receipt,[field]:receipt[field]!+1}),{code:'execution_close_conflict'});
    assert.equal(h.store.invocation(h.id).teardown,'unknown');
    const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

test('repeated terminal observations do not retimestamp or duplicate the original fact',async()=>{
  const h=clockFixture();try{
    h.lifecycle.fence('upstream_http');const first=h.lifecycle.snapshot();assert.equal(h.lifecycle.fence('upstream_http'),false);
    h.native.confirm({proof:'native_tree_exit',evidenceId:'clock-native-exit'});h.lifecycle.seal('native_terminal');const terminal=h.lifecycle.snapshot();
    assert.equal(h.lifecycle.seal('native_terminal'),false);const receipt=await h.lifecycle.close();
    assert.equal(receipt.fencedAt,first.fencedAt);assert.equal(receipt.sealedAt,terminal.sealedAt);assert.equal(receipt.nativeTerminalAt,terminal.nativeTerminalAt);
    assert.equal(h.raw.filter(e=>e.type==='fenced').length,1);assert.equal(h.raw.filter(e=>e.type==='native_terminal_observed').length,1);assert.equal(h.raw.filter(e=>e.type==='sealed').length,1);
    assert.equal(h.timers.size,0);const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);
  }finally{h.owner.close();}
});

for(const delta of [-1,1])test('new final close receipt rejects a '+delta+' millisecond timestamp change, then accepts the exact original',async()=>{
  const h=clockFixture();try{
    h.native.confirm({proof:'native_tree_exit',evidenceId:'clock-native-exit'});h.lifecycle.seal('native_terminal');
    const receipt=await h.lifecycle.close();assert.equal(receipt.closedAt,h.raw.find(e=>e.type==='close_recorded')!.at);
    const before=h.owner.db.prepare('SELECT * FROM cc_execution_closes WHERE invocation_id=?').get(h.id);
    assert.throws(()=>h.store.commitExecutionClose(h.id,{...receipt,closedAt:receipt.closedAt+delta}),{code:'execution_close_conflict'});
    assert.deepEqual(h.owner.db.prepare('SELECT * FROM cc_execution_closes WHERE invocation_id=?').get(h.id),before);
    assert.equal(h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_close_receipts WHERE invocation_id=?').get(h.id)!.n,0);
    assert.equal(h.store.invocation(h.id).teardown,'unknown');
    const permit=h.store.commitExecutionClose(h.id,receipt);
    assert.deepEqual(h.store.commitExecutionClose(h.id,structuredClone(receipt)),permit);
    assert.throws(()=>h.store.commitExecutionClose(h.id,{...receipt,closedAt:receipt.closedAt+delta}),{code:'execution_close_conflict'});
    assert.equal(h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_close_receipts WHERE invocation_id=?').get(h.id)!.n,1);
    h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});
