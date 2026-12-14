import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import {JsonProcess,executeTool} from '../server/collaboration/runtime-common.js';
import type {ExecutionLifecycleEvent} from '../shared/execution-lifecycle.js';
import type {RuntimeRequest} from '../shared/collaboration.js';
const fixture=()=>{const controller=new AbortController(),events:ExecutionLifecycleEvent[]=[];const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'test',contractId:'contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist:e=>{events.push(e);}});return {controller,events,lifecycle};};
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));

test('admitted but never dispatched lane has explicit not_started proof; dispatched cannot claim it',async()=>{
  const {lifecycle}=fixture();
  const skipped=lifecycle.begin({id:'skip',kind:'tool',business:'tracked'});
  assert.throws(()=>skipped.confirm({proof:'not_started',evidenceId:'wrong',business:'committed'}));
  skipped.confirm({proof:'not_started',evidenceId:'skip-proof',business:'not_committed'});
  const dispatched=lifecycle.begin({id:'real',kind:'host',business:'not_tracked'});
  dispatched.started('actual-start');
  assert.throws(()=>dispatched.confirm({proof:'not_started',evidenceId:'fake'}));
  dispatched.confirm({proof:'host_request_settled',evidenceId:'actual-end'});
  assert.equal((await lifecycle.close()).releaseEligible,true);
});

test('real ENOENT host spawn is not_started, never a fabricated process-tree exit',async()=>{
  const {lifecycle,events}=fixture();
  const proc=new JsonProcess('/nonexistent/hydraocto-r4-'+randomUUID(),[],{lifecycle});
  await proc.closed;await proc.stop();
  const receipt=await lifecycle.close();
  assert.equal(receipt.releaseEligible,true);
  assert.equal(receipt.resources[0]?.confirmation?.proof,'not_started');
  assert.equal(events.some(e=>e.type==='resource_dispatch_started'),false);
});

test('real detached Node process cancellation confirms exact host process group before close',async()=>{
  const {lifecycle}=fixture();
  const proc=new JsonProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{lifecycle});
  await sleep(30);assert.ok(proc.pid);
  lifecycle.requestStop('user_cancel');await proc.stop();
  const receipt=await lifecycle.close();
  assert.equal(receipt.releaseEligible,true);
  assert.equal(receipt.resources[0]?.confirmation?.proof,'native_tree_exit');
  assert.throws(()=>process.kill(-proc.pid!,0),{code:'ESRCH'});
});

test('native stop drains an already admitted delayed tool callback and rejects later callback',async()=>{
  const {lifecycle}=fixture();
  const proc=new JsonProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{lifecycle});
  let finish!:()=>void,completed=false;
  const callback=proc.callback(async()=>{await new Promise<void>(r=>{finish=r;});completed=true;});
  await sleep(20);lifecycle.requestStop('user_cancel');
  let stopped=false;const stopping=proc.stop().then(()=>{stopped=true;});
  await sleep(40);assert.equal(stopped,false);assert.equal(completed,false);
  assert.throws(()=>proc.callback(async()=>{}),/no longer admits/);
  finish();await callback;await stopping;
  const receipt=await lifecycle.close();assert.equal(receipt.releaseEligible,true);
  assert.equal(receipt.resources.filter(r=>r.kind==='tool').length,1);
});

test('fenced executeTool cannot dispatch a new tool; entered callback is not mistaken for a native exit',async()=>{
  const {lifecycle,controller}=fixture();let calls=0;
  const request={invocationId:'test',signal:controller.signal,executionClosePolicy:'drain-v1',executionLifecycle:lifecycle,
    onEvent:()=>{},onToolCall:async()=>{calls++;return {};},member:{carrier:'claude-cli'},toolPolicyVersion:'cooperation-v2'} as unknown as RuntimeRequest;
  const previous=lifecycle.begin({id:'previous-http',kind:'host',business:'not_tracked'});
  previous.started('previous-dispatched');
  lifecycle.fence('transport_exception');
  await assert.rejects(executeTool(request,'collaboration_request',{targets:['a'],content:'hello'},'tool-1'),/no longer admits/);
  assert.equal(calls,0);previous.confirm({proof:'host_request_settled',evidenceId:'previous-settled'});
  assert.equal((await lifecycle.close()).releaseEligible,true);
});
