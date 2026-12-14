import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {realpathSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import type {RuntimeRequest,RuntimeEvent} from '../shared/collaboration.js';
import {createExecutionLifecycle, type LifecycleClock} from '../server/collaboration/execution-lifecycle.js';
import {watchProgress,progressCorrectionHint} from '../server/collaboration/execution-progress.js';
import {createCollaborationRuntime} from '../server/collaboration/runtime.js';
import {createProjectGateway} from '../server/collaboration/project-vm-gateway.js';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';

class Clock implements LifecycleClock {
  time=0;
  timers=new Map<symbol,{at:number;run:()=>void}>();
  now(){return this.time;}
  setTimeout(run:()=>void,ms:number){
    const key=Symbol();
    this.timers.set(key,{at:this.time+ms,run});
    return key;
  }
  clearTimeout(key:unknown){this.timers.delete(key as symbol);}
  tick(ms:number){
    const end=this.time+ms;
    for (;;) {
      const entry=[...this.timers].sort((a,b)=>a[1].at-b[1].at).find(([,t])=>t.at<=end);
      if (!entry) break;
      this.timers.delete(entry[0]);
      this.time=Math.max(this.time,entry[1].at);
      entry[1].run();
    }
    this.time=end;
  }
}
function fixture(extra:Partial<RuntimeRequest>={}) {
  const time=new Clock(), events:RuntimeEvent[]=[];
  const life=createExecutionLifecycle({controller:new AbortController(),policy:'drain-v1',clock:time,persist:()=>{},
    identity:{invocationId:'run',contractId:'contract',lifecycleId:randomUUID(),cancelRevision:0,sourceRevision:1}});
  const request:RuntimeRequest={invocationId:'run',conversationId:'room',cwd:realpathSync(tmpdir()),prompt:'synthetic',
    progressPolicy:'adaptive-v1',executionClosePolicy:'drain-v1',executionLifecycle:life,signal:life.signal,
    member:{id:'peer',name:'peer',enabled:true,carrier:'codex-app-server',model:'synthetic',accountId:'a',instructions:''},
    account:{id:'a',provider:'codex',name:'synthetic',auth:'api',baseUrl:'http://127.0.0.1:9/v1'},
    onToolCall:async()=>({}),onEvent:event=>events.push(event),...extra};
  const watch=watchProgress(request,life,time);
  return {time,life,events,request,watch,states:()=>events.map(e=>e.detail.state)};
}
const min=60_000;
const text=(text:string):RuntimeEvent=>({kind:'text',detail:{text}});
const diag=(observation:string,extra={}) :RuntimeEvent=>({kind:'diagnostic',detail:{observation,...extra}});
const tool=(callId:string,state:string,name='obligation_report'):RuntimeEvent=>({kind:'tool',detail:{name,callId,state}});

test('ongoing text, public summaries, distinct updates, tool and provider progress keep a long session alive',()=>{
  const {time,life,watch,events}=fixture();
  watch.observe({kind:'accepted',detail:{}});
  for (const event of [text('new'),diag('reasoning_summary',{summary:'public'}),diag('work_progress',{message:'checking'}),
    diag('provider_progress',{characters:500,round:0}),diag('provider_progress',{characters:1,round:1}),tool('first','started'),tool('first','completed')]) {
    time.tick(169_000);
    watch.observe(event);
  }
  assert(time.time>19*min);
  assert(!life.signal.aborted);
  assert.deepEqual(events,[]);
  watch.dispose();
  assert.equal(time.timers.size,0);
});

test('quiet period checks unsettled resources without claiming exits, then grants the full recovery window',()=>{
  const {time,life,watch,states,events}=fixture();
  const proc=life.begin({id:'proc',kind:'native',business:'not_tracked'});proc.started('started');
  watch.observe(tool('working','started'));
  time.tick(3*min);
  assert.deepEqual(states(),['idle']);
  time.tick(2*min);
  assert.deepEqual(states(),['idle','checking']);
  assert.equal(events[1].detail.activeNative,1);
  assert.equal(events[1].detail.pendingTools,1);
  assert.equal(life.snapshot().phase,'active');
  time.tick(3*min-1);
  watch.observe(text('recovered'));
  assert.deepEqual(states(),['idle','checking','recovered']);
  time.tick(8*min);
  assert.deepEqual(states().slice(-3),['idle','checking','stalled']);
  assert.equal(life.snapshot().stopReason,'execution_stalled');
  assert.equal(life.snapshot().resources[0].local,'active');
  assert.equal(time.timers.size,0);
});

test('clock jump before first health check must not consume the grace period',()=>{
  const {time,life,states}=fixture();
  time.time+=25*min;
  time.tick(0);
  assert.deepEqual(states(),['checking']);
  time.tick(3*min-1);
  assert(!life.signal.aborted);
  time.tick(1);
  assert(life.signal.aborted);
});

test('heartbeats, repeated counters, replayed tool events, empty output and repeated progress notes never renew',()=>{
  const {time,life,watch,events}=fixture();
  for(let i=0;i<9;i++){
    watch.observe(diag('heartbeat'));
    watch.observe({kind:'accepted',detail:{}});
    watch.observe(text(' '));
    watch.observe(tool('known','completed'));
    watch.observe(tool('update-'+i,'started','work_progress'));
    watch.observe(diag('work_progress',{message:'unchanged'}));
    watch.observe(tool('update-'+i,'completed','work_progress'));
    watch.observe(diag('provider_progress',{characters:42}));
    time.tick(min);
  }
  assert.equal(life.snapshot().stopReason,'execution_stalled');
  assert.equal(events.at(-1)?.detail.idleMs,8*min);
  assert.equal(events.at(-1)?.detail.activityAgeMs,min);
});

test('identical failed operations surface one correction hint, then stop without automatic retry',()=>{
  const {time,life,watch,events,request}=fixture();
  for (let i=0;i<8;i++){
    watch.observe(tool('retry-'+i,'started'));
    watch.observe(tool('retry-'+i,'failed'));
    if (i>=2) assert.match(progressCorrectionHint(request)!,/调整策略/);
    time.tick(min);
  }
  assert.equal(life.snapshot().stopReason,'execution_stalled');
  assert.equal(events.filter(e=>e.detail.state==='repeating').length,1);
  assert.equal(progressCorrectionHint(request),undefined);
});

test('new provider rounds with repeated tool arguments cannot keep a failure loop alive',()=>{
  const {time,life,watch,events}=fixture();
  for(const id of ['a','b','c']) watch.observe(tool(id,'failed'));
  for(let round=1;round<=8;round++){
    watch.observe(diag('provider_progress',{characters:100*round,round}));
    watch.observe(tool('loop-'+round,'started'));
    watch.observe(tool('loop-'+round,'failed'));
    time.tick(min);
  }
  assert.equal(life.snapshot().stopReason,'execution_stalled');
  assert.deepEqual(events.map(e=>e.detail.state),['repeating','idle','checking','stalled']);
});

test('a successful correction removes the hint for that operation',()=>{
  const {watch,request}=fixture();
  for (const id of ['a','b','c']) watch.observe(tool(id,'failed'));
  assert(progressCorrectionHint(request));
  watch.observe(tool('d','completed'));
  assert.equal(progressCorrectionHint(request),undefined);
  watch.dispose();
});

test('managed tests and interaction callbacks own their waits; concurrent waits release individually',async()=>{
  const interaction=Promise.withResolvers<{state:'answered'}>(), toolDone=Promise.withResolvers<string>();
  const {watch,time,life,events}=fixture({onInteraction:()=>interaction.promise,onToolCall:()=>toolDone.promise});
  watch.observe(tool('test','started','project_review_test'));
  const run=watch.callbacks.onToolCall('project_review_test',{},'test');
  const answer=watch.callbacks.onInteraction!({kind:'question',operation:'user_question',providerRequestId:'form',payload:{}});
  time.tick(3*min);
  assert.equal(events.at(-1)?.detail.wait,'interaction');
  interaction.resolve({state:'answered'});await answer;
  time.tick(8*min);
  assert.equal(events.at(-1)?.detail.wait,'tool');
  assert(!life.signal.aborted);
  toolDone.resolve('OK');assert.equal(await run,'OK');
  watch.observe(tool('test','completed','project_review_test'));
  assert.equal(events.at(-1)?.detail.state,'recovered');
  time.tick(8*min);assert(life.signal.aborted);
});

test('the watch cannot interfere with cancellation, gateway fences, native completion or another lifecycle',()=>{
  for(const outcome of ['user_cancel','gateway_grace','native_terminal'] as const) {
    const {life,time,watch,states}=fixture();
    assert.throws(()=>watchProgress({...fixture().request,invocationId:'another'},life,time));
    const stale=[...time.timers.values()][0].run;
    time.tick(8*min-1);
    if (outcome==='user_cancel') life.requestStop(outcome);
    if (outcome==='gateway_grace') life.fence('upstream_http');
    if (outcome==='native_terminal') life.seal(outcome);
    time.tick(5*min);
    stale();watch.observe(text('too late'));
    assert.equal(life.snapshot().stopReason,outcome==='native_terminal'?undefined:outcome);
    assert.deepEqual(states(),['idle','checking']);
    assert.equal(time.timers.size,0);
  }
});

test('stalled stop persists in exact durable ledger and release still needs a real close receipt',async()=>{
  const owner=new Store(':memory:');
  try {
    const store=new CollaborationStore(owner,{workspace:tmpdir(),executionClosePolicy:'drain-v1'});
    const room=store.create({requestId:randomUUID(),title:'progress',memberIds:['codex'],defaultMemberId:'codex',collaborationMode:'continuous'}).conversation;
    const source=store.admitSource({conversationId:room.id,kind:'user',content:'progress fixture',requestedTargets:['codex'],depth:0});
    const {id}=store.admitNext()!.invocations[0]!;
    store.startInvocation(id);
    const contract=store.contract(id);
    assert.equal(contract.progressPolicy,'adaptive-v1');
    const identity={invocationId:id,contractId:contract.id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};
    store.openExecutionClose(id,identity);
    const life=createExecutionLifecycle({policy:'drain-v1',identity,controller:new AbortController(),persist:e=>store.recordExecutionCloseEvent(id,e)});
    const native=life.begin({id:'native',kind:'native',business:'not_tracked'});native.started('start');
    const {request,time,watch}=fixture();watch.dispose();
    watchProgress({...request,invocationId:id,signal:life.signal,executionLifecycle:life,onEvent:e=>store.recordEvidence(id,e)},life,time);
    time.tick(8*min);
    assert.equal(store.invocation(id).teardown,'unknown');
    native.confirm({proof:'native_tree_exit',evidenceId:'exit'});
    const receipt=await life.close();assert.equal(receipt.stopReason,'execution_stalled');
    const permit=store.commitExecutionClose(id,receipt);
    assert.equal(store.invocation(id).teardown,'unknown');
    store.recordExecutionLeaseReleased(id,permit,true);
    assert.equal(store.invocation(id).teardown,'confirmed');
  } finally {owner.close();}
});

function credentials(t:TestContext) {
  const env='PROGRESS_TEST_'+randomUUID().replaceAll('-','').toUpperCase();
  process.env[env]='synthetic-'+randomUUID();
  t.after(()=>{delete process.env[env];});
  return env;
}

for (const mode of ['adaptive','legacy','explicit','unavailable'] as const) test(mode+' runtime API uses the exact invocation signal and correct time limit',async t=>{
  const {request,watch,life,events}=fixture();
  watch.dispose();
  if (mode==='legacy') delete request.progressPolicy;
  if (mode==='unavailable') {
    const record=request.onEvent;
    request.onEvent=e=>{
      if (e.detail.observation==='progress_watch'||e.detail.observation==='runtime_stop_requested') throw new Error('unavailable');
      record(e);
    };
  }
  request.member.carrier='openai-api';request.account.provider='openai';request.account.apiKeyEnv=credentials(t);
  const started=Promise.withResolvers<void>();
  t.mock.method(globalThis,'fetch',async(_url:unknown,init:RequestInit)=>{
    assert.equal(init.signal,life.signal);started.resolve();
    return new Promise((_,reject)=>life.signal.addEventListener('abort',()=>reject(life.signal.reason),{once:true}));
  });
  t.mock.timers.enable({apis:['setTimeout','Date']});
  t.mock.method(performance,'now',()=>Date.now());
  const runtime=createCollaborationRuntime(mode==='explicit'?{timeoutMs:20_000}:{});
  const result=runtime.invoke(request);
  await started.promise;
  if (mode==='adaptive') {
    t.mock.timers.tick(3*min);assert(!life.signal.aborted);
    t.mock.timers.tick(2*min);assert(!life.signal.aborted);
    t.mock.timers.tick(3*min);
  } else t.mock.timers.tick(mode==='explicit'?20_000:3*min);
  await assert.rejects(result);
  if (mode==='unavailable') {
    assert.equal(life.snapshot().stopReason,'persistence_failed');
    assert.equal((await life.close()).releaseEligible,false);
    return;
  }
  const reason=mode==='adaptive'?'execution_stalled':'execution_deadline';
  assert.equal(life.snapshot().stopReason,reason);
  assert.equal(events.find(e=>e.detail.observation==='runtime_stop_requested')?.detail.reason,reason);
  assert((await life.close()).releaseEligible);
});

const frame=(path:string,data:unknown)=>({id:randomUUID(),path,bodyBase64:Buffer.from(JSON.stringify(data)).toString('base64')});
function projectRequest(t:TestContext,claude:boolean) {
  const {request,events,watch}=fixture();watch.dispose();
  request.projectWork=true;
  const info=statSync(request.cwd);
  request.workspaceGrant={conversationId:request.conversationId,path:request.cwd,mode:'project-work',memberIds:['peer'],revision:1,device:info.dev,inode:info.ino,authorizedAt:new Date().toISOString()};
  request.account.apiKeyEnv=credentials(t);
  if (claude) {request.member.carrier='claude-cli';request.account.provider='claude';}
  return {request,events};
}
test('the project MCP tool declares the 64 KiB transport limit and rejects oversized reports before dispatch',async t=>{
  const {request}=projectRequest(t,true);
  let dispatched=false;
  const gate=createProjectGateway({...request,toolPolicyVersion:'cross-action-v1',obligationPolicy:true,
    onToolCall:async()=>{dispatched=true;return {};}});
  const call=(method:string,id?:number,params?:unknown)=>gate(frame('/mcp',{jsonrpc:'2.0',method,id,params}));
  await call('initialize',1,{protocolVersion:'2025-06-18'});
  await call('notifications/initialized');
  const tools=JSON.parse(Buffer.from((await call('tools/list',2)).bodyBase64,'base64').toString()).result.tools;
  assert.match(tools.find((t:{name:string})=>t.name==='obligation_report').description,/64 KiB/);
  const result=await call('tools/call',3,{name:'obligation_report',arguments:{body:'文'.repeat(22_000)}});
  assert.equal(result.status,413);
  assert.match(Buffer.from(result.bodyBase64,'base64').toString(),/65536/);
  assert(!dispatched);
});
for (const claude of [true,false]) test('buffered project SSE only emits validated delta lengths and preserves the original wire data '+(claude?'Claude':'Codex'),async t=>{
  const {request,events}=projectRequest(t,claude);
  const gate=createProjectGateway(request);
  const path=claude?'/model/v1/messages':'/model/v1/responses';
  const wire=[':heartbeat','data: {"type":"ping"}','data: {}','data: bad',
    'data: '+JSON.stringify(claude?{type:'content_block_delta',delta:{type:'input_json_delta',partial_json:'保密'}}:{type:'response.output_text.delta',delta:'保密'}),
    'data: '+JSON.stringify({type:claude?'message_stop':'response.completed'}),''].join('\r\n');
  const encoded=Buffer.from(wire),split=encoded.indexOf('保')+1;
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({start(controller){
    controller.enqueue(encoded.subarray(0,split));controller.enqueue(encoded.subarray(split));controller.close();
  }}),{headers:{'content-type':'text/event-stream'}}));
  const body={model:'synthetic',...(claude?{messages:[]}:{input:[]})};
  const result=await gate(frame(path,body));
  assert.equal(result.status,200);
  assert.equal(Buffer.from(result.bodyBase64,'base64').toString(),wire);
  assert.deepEqual(events.map(e=>e.detail),[{observation:'provider_progress',characters:2,round:1}]);
  const old=createProjectGateway({...request,progressPolicy:undefined});
  assert.equal((await old(frame(path,body))).status,200);
  assert.equal(events.length,1);
});
