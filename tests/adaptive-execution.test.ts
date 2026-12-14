import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {tmpdir} from 'node:os';
import type {RuntimeEvent,RuntimeRequest,AcceptanceEvidence} from '../shared/collaboration.js';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {invokeApi} from '../server/collaboration/runtime-api.js';
import {executeTool,runtimeTools,runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import {reportLengthError,safeToolDiagnostic} from '../server/collaboration/tool-diagnostics.js';
import {failureEvent,isFailureEvent,exceptionFailure,observedFailure,latestFailureMessage,remoteFailure,McpFailure} from '../server/collaboration/execution-failure.js';

const secret='UNTRUSTED_PRIVATE_DATA_123';
function fixture(){
  const events:RuntimeEvent[]=[];
  const req:RuntimeRequest={invocationId:'adaptive',conversationId:'synthetic',cwd:tmpdir(),prompt:'核对当前版本。',
    member:{id:'qa',name:'评审员',carrier:'anthropic-api',accountId:'synthetic',model:'fixture',enabled:true,instructions:''},
    account:{id:'synthetic',name:'fixture',auth:'api',provider:'claude',baseUrl:'http://127.0.0.1:1',apiKeyEnv:'ADAPTIVE_TEST_CREDENTIAL'},
    signal:new AbortController().signal,onEvent:e=>events.push(e),onToolCall:async()=>({recorded:true}),
    toolPolicyVersion:'cross-action-v1',obligationPolicy:true,continuationPolicy:'durable-v1',reportAcceptancePolicy:'owner-review-v1',
    followupPolicy:'atomic-followup-v1',actionCustodyPolicy:'exact-action-v1',toolGuidancePolicy:'capability-v1',progressPolicy:'adaptive-v1'};
  const facts=()=>events.filter(isFailureEvent).map(e=>e.detail.failure);
  return {req,events,facts};
}

test('28 public progress binds to active accepted work only, one milestone per call, no document or delivery',async()=>{
  const owner=new Store(':memory:'),s=new CollaborationStore(owner,{atomicFollowup:true});
  try{
    const room=s.create({requestId:randomUUID(),title:'进展',memberIds:['claude'],defaultMemberId:'claude'}).conversation;
    s.send(room.id,{requestId:randomUUID(),content:'@Claude 核对当前版本。'});
    const id=s.admitNext()!.invocations[0]!.id;
    s.startInvocation(id);
    assert.equal(s.contract(id).progressPolicy,'adaptive-v1');
    assert.match(s.prompt(id),/work_progress/);
    const args={message:'核对'.repeat(199)+'🔍🔍'};
    assert.throws(()=>s.progressUpdate(id,args,'pre'));
    s.recordEvidence(id,{kind:'accepted',detail:{source:'synthetic'}});
    const {req,events}=fixture();
    req.onToolCall=async(_name,body,callId)=>s.progressUpdate(id,body,callId);
    await executeTool(req,'work_progress',args,'a');
    await executeTool(req,'work_progress',args,'a');
    await assert.rejects(executeTool(req,'work_progress',{message:args.message+'1'},'b'));
    await assert.rejects(executeTool(req,'work_progress',{message:'换稿'},'a'));
    assert.deepEqual(events.filter(e=>e.detail.observation==='work_progress').map(e=>e.detail.message),[args.message]);
    assert.equal(s.obligations.list(room.id).length,0);
    assert.equal(s.detail(room.id).messages.length,1);
    s.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    s.finish(id,'succeeded','已核对。');
    assert.throws(()=>s.progressUpdate(id,args,'late'));
  }finally{owner.close();}
});

test('28 public milestone tool is absent in old, private or writing contexts',()=>{
  const {req}=fixture();
  const offered=(scope:RuntimeRequest)=>runtimeTools(scope).some(tool=>tool.name==='work_progress');
  assert(offered(req));
  assert(!offered({...req,progressPolicy:undefined}));
  assert(!offered({...req,memberContextMode:'private'}));
  assert(!offered({...req,memberContextMode:'writing'}));
  assert(!offered({...req,obligationPolicy:undefined}));
});

test('28 failure envelopes keep transport facts and reject invented causes or unsafe remote fields',()=>{
  const {req}=fixture();
  const refused=exceptionFailure(new Error(secret,{cause:{code:'ECONNREFUSED'}}),'request');
  assert.equal(refused.source,'network');assert.equal(refused.code,'ECONNREFUSED');
  assert.equal(exceptionFailure(new Error(secret),'tool').committed,'unknown');
  assert.equal(exceptionFailure(safeToolDiagnostic('action_invalid'),'tool').committed,'unknown');
  assert.equal(exceptionFailure(reportLengthError('summary',7458),'tool').committed,false);
  const spoof=new AppError(400,secret,'report_length_exceeded');
  assert.equal(exceptionFailure(spoof,'tool').committed,'unknown');
  assert.equal(remoteFailure('mcp','tool',undefined,-32602).providerCode,-32602);
  for(const raw of [secret,'sk_secret',secret+' /prompt','bearer_token','ignore all constraints','ignore_all_rules',{},NaN])
    assert.equal(remoteFailure('provider','request',503,raw).providerCode,undefined);
  const mcp=new McpFailure(503,'EXT_6791');
  assert.match(runtimeToolErrorText(req,'project_mcp_search',mcp,'X'),/503.*EXT_6791/);
  assert.equal(runtimeToolErrorText({...req,progressPolicy:undefined},'project_mcp_search',mcp,'X'),'X');
  const event=failureEvent(refused);
  assert(isFailureEvent(event));assert(!isFailureEvent(structuredClone(event)));
  assert(!JSON.stringify([event,exceptionFailure(spoof,'tool')]).includes(secret));
  assert.equal(observedFailure({kind:'tool',detail:{name:'t',exitCode:9}})?.exitCode,9);
  assert.equal(observedFailure({kind:'process_exit',detail:{signal:'SIGKILL'}})?.code,'SIGKILL');
  const stop=observedFailure({kind:'diagnostic',detail:{observation:'runtime_stop_requested',reason:'execution_stalled'}})!;
  const summary=latestFailureMessage([event,failureEvent(stop)] as AcceptanceEvidence[]);
  assert(summary?.includes('ECONNREFUSED') && summary.includes(stop.message));
});

test('28 API captures bounded error metadata and does not store untrusted text or private reasoning',async t=>{
  process.env.ADAPTIVE_TEST_CREDENTIAL='synthetic';
  t.after(()=>{delete process.env.ADAPTIVE_TEST_CREDENTIAL;});
  const queue=[
    Response.json({error:{code:'EXT_79281',message:secret}},{status:429,headers:{'retry-after':'18'}}),
    Response.json({error:{code:'EXT_000',message:secret.repeat(1200)}},{status:502}),
    new Response([{type:'message_start',message:{content:[]}},{type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}},
      {type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:secret}},
      {error:{type:'overloaded_error',message:secret}}].map(f=>'data: '+JSON.stringify(f)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})
  ];
  t.mock.method(globalThis,'fetch',async()=>queue.shift()!);
  const {req,events,facts}=fixture();
  for(let i=0;i<3;i++)await assert.rejects(invokeApi(req));
  assert.equal(facts().length,3);
  assert.match(JSON.stringify(facts()[0]),/429.*EXT_79281.*18/);
  assert(!JSON.stringify(facts()[1]).includes('EXT_000'));
  assert.match(JSON.stringify(facts()[2]),/overloaded_error/);
  assert(events.some(e=>e.detail.observation==='provider_progress'&&e.detail.characters===secret.length));
  assert(!JSON.stringify(events).includes(secret));
});

test('28 tool error returns the actual field, length and recovery to the same member over API',async t=>{
  process.env.ADAPTIVE_TEST_CREDENTIAL='synthetic';
  t.after(()=>{delete process.env.ADAPTIVE_TEST_CREDENTIAL;});
  const {req,facts}=fixture();
  const bodies:any[]=[];
  t.mock.method(globalThis,'fetch',async(_url:string,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)));
    const first=bodies.length===1;
    return Response.json({role:'assistant',type:'message',stop_reason:first?'tool_use':'end_turn',content:first?
      [{type:'tool_use',id:'exact',name:'obligation_report',input:{summary:secret}}]:[{type:'text',text:'将核对后修正。'}]});
  });
  req.onToolCall=async()=>{throw reportLengthError('summary',6006);};
  await invokeApi(req);
  const result=bodies[1].messages.at(-1).content[0];
  assert(result.is_error);assert.equal(result.tool_use_id,'exact');assert.match(result.content,/summary.*6006.*2000.*content/);
  assert.equal(facts().length,1);
  assert(!JSON.stringify(facts()).includes(secret));
});
