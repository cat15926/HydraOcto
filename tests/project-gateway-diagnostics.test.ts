import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeEvent, RuntimeRequest } from '../shared/collaboration.js';
import { createProjectGateway } from '../server/collaboration/project-vm-gateway.js';
import { readProjectGatewayDiagnostic } from '../shared/project-gateway-diagnostics.js';

async function fixture(t: TestContext, enabled = true) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'gateway-diagnostic-'))), st = await stat(cwd);
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const envName = 'SYNTHETIC_GATEWAY_' + randomUUID().replaceAll('-','').toUpperCase(), secret = 'synthetic-key-' + randomUUID();
  process.env[envName] = secret; t.after(() => { delete process.env[envName]; });
  const events: RuntimeEvent[] = [], controller = new AbortController();
  const request: RuntimeRequest = {invocationId:'run',conversationId:'room',cwd,prompt:'synthetic fixture',projectWork:true,
    ...(enabled ? {toolGuidancePolicy:'capability-v1' as const} : {}),toolPolicyVersion:'cross-action-v1',signal:controller.signal,
    member:{id:'claude',name:'Claude',enabled:true,carrier:'claude-cli',accountId:'api',model:'fixture',instructions:''},
    account:{id:'api',name:'Synthetic API',provider:'claude',auth:'api',apiKeyEnv:envName,baseUrl:'https://example.invalid/anthropic'},
    workspaceGrant:{path:cwd,device:st.dev,inode:st.ino,mode:'project-work',authorizedAt:new Date().toISOString(),revision:1,conversationId:'room',memberIds:['claude']},
    onEvent:event => events.push(event),onToolCall:async()=>({ok:true})};
  return {request,events,controller,secret,cwd};
}
const frame = (path: string, body: unknown, id = randomUUID() as string) => ({id,path,bodyBase64:Buffer.from(JSON.stringify(body)).toString('base64')});
const model = (message='fixture',id?:string) => frame('/model/v1/messages',{model:'fixture',messages:message},id);
const rpc = (method: string, params?:unknown,id?:string) => frame('/mcp',{jsonrpc:'2.0',method,params,...(id ? {id} : {})});
const good = () => new Response('data: {"type":"message_stop"}\n\n',{headers:{'content-type':'text/event-stream'}});

test('legacy gateway contracts keep their previous silent diagnostics and refusal behavior',async t=>{
  const {request,events}=await fixture(t,false), gate=createProjectGateway(request);
  t.mock.method(globalThis,'fetch',async()=>new Response('upstream private data',{status:500}));
  assert.equal((await gate(model())).status,502);
  assert.equal((await gate(model('next'))).status,409);
  assert.deepEqual(events,[]);
});

test('a real gateway fence records safe upstream status, blocks both routes and never adds a retry',async t=>{
  const {request,events,secret,cwd}=await fixture(t), gate=createProjectGateway(request); let sent=0;
  t.mock.method(globalThis,'fetch',async()=>{sent++;return new Response(secret+' '+cwd,{status:500,headers:{'x-private':secret}});});
  assert.equal((await gate(model(secret))).status,502);
  assert.equal((await gate(model('different retry'))).status,409);
  assert.equal((await gate(rpc('tools/call',{name:'task_list'},'tool-secret'))).status,409);
  assert.equal(sent,1);
  const details=events.map(e=>readProjectGatewayDiagnostic(e.detail)!);
  assert(details.every(Boolean));
  assert.equal(details.filter(e=>e.event==='gateway_fenced').length,1);
  assert.equal(details.find(e=>e.event==='upstream_failed')?.httpStatus,500);
  assert.equal(details.at(-1)?.rejectedModel,1);assert.equal(details.at(-1)?.rejectedMcp,1);
  assert.equal(details.find(e=>e.event==='gateway_drained')?.activeModels,0);
  assert.doesNotMatch(JSON.stringify(events),new RegExp(secret+'|'+cwd+'|tool-secret|different retry|example.invalid'));
  assert.equal(request.signal.aborted,false,'R1 adds observations, not early stopping');
});

test('duplicate frame and body refusals are distinguished and event flooding is bounded',async t=>{
  const {request,events}=await fixture(t), gate=createProjectGateway(request); let sent=0;
  t.mock.method(globalThis,'fetch',async()=>{sent++;return sent===1 ? good() : new Response('',{status:500});});
  const first=model();assert.equal((await gate(first)).status,200);
  assert.equal((await gate(model())).status,409);
  assert.equal((await gate(first)).status,409);
  assert.equal(events.at(-1)?.detail.duplicateBodies,1);assert.equal(events.at(-1)?.detail.duplicateFrames,1);
  for(let index=0;index<1000;index++) assert.equal((await gate(first)).status,409);
  assert.equal(events.filter(e=>e.detail.event==='diagnostics_limited').length,1);
  assert(events.length<=25);
  assert.equal((await gate(model('new-error'))).status,502);
  assert.equal(events.filter(e=>e.detail.event==='gateway_fenced').length,1,'fence has a reserved diagnostic even after the cap');
  assert.equal(events.filter(e=>e.detail.event==='gateway_drained').length,1);
  assert(events.length<=27);assert.equal(sent,2);
});

test('a non-fencing HTTP rejection does not falsely claim that the execution is fenced',async t=>{
  const {request,events}=await fixture(t), gate=createProjectGateway(request);let sent=0;
  t.mock.method(globalThis,'fetch',async()=>++sent===1 ? new Response('',{status:429}) : good());
  assert.equal((await gate(model())).status,429);assert.equal((await gate(model('next'))).status,200);
  assert.equal(events.length,1);assert.equal(events[0]!.detail.fenced,false);assert.equal(events[0]!.detail.httpStatus,429);
});

test('Codex model and Claude token-count failures keep their exact fixed route categories',async t=>{
  for (const codex of [false,true]) await t.test(codex ? 'codex' : 'claude token count',async child=>{
    const {request,events}=await fixture(child);
    if(codex) { request.member.carrier='codex-app-server'; request.account.provider='codex'; }
    const gate=createProjectGateway(request);
    child.mock.method(globalThis,'fetch',async()=>new Response('',{status:408}));
    const reply=await gate(frame(codex ? '/model/v1/responses' : '/model/v1/messages/count_tokens',
      codex ? {model:'fixture',input:'count'} : {model:'fixture',messages:'count'}));
    assert.equal(reply.status,502);
    const fence=events.find(e=>e.detail.event==='gateway_fenced')!.detail;
    assert.equal(fence.requestKind,codex ? 'model' : 'token_count');assert.equal(fence.httpStatus,408);
  });
});

test('a response echoing credentials is fenced without copying the secret to diagnostics',async t=>{
  const {request,events,secret}=await fixture(t), gate=createProjectGateway(request);
  t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({text:secret}),{headers:{'content-type':'application/json'}}));
  assert.equal((await gate(model())).status,502);
  assert.equal(events.find(e=>e.detail.event==='gateway_fenced')?.detail.reason,'sensitive_response');
  assert(!JSON.stringify(events).includes(secret));
});

test('response failures preserve their cause without exposing response bytes or exception messages',async t=>{
  const cases = [
    ['unexpected_content_type',()=>new Response('private',{headers:{'content-type':'text/html'}})],
    ['invalid_response',()=>new Response('{private',{headers:{'content-type':'application/json'}})],
    ['incomplete_stream',()=>new Response('data: {"type":"message_start"}\n\n',{headers:{'content-type':'text/event-stream'}})],
    ['transport_exception',()=>{throw new Error('private-url-secret');}],
  ] as const;
  for(const [reason,response] of cases) await t.test(reason,async child=>{
    const {request,events}=await fixture(child), gate=createProjectGateway(request);
    child.mock.method(globalThis,'fetch',async()=>response());
    assert.equal((await gate(model())).status,502);
    assert.equal(events.find(e=>e.detail.event==='gateway_fenced')?.detail.reason,reason);
    assert.doesNotMatch(JSON.stringify(events),/private/);
  });
});

test('a concurrent model response is held after another request fences and all inflight counts settle',async t=>{
  const {request,events}=await fixture(t), gate=createProjectGateway(request), pending=Promise.withResolvers<Response>();let sent=0;
  t.mock.method(globalThis,'fetch',async()=>++sent===1 ? pending.promise : new Response('',{status:500}));
  const first=gate(model('first'));assert.equal((await gate(model('second'))).status,502);
  assert.equal(events.find(e=>e.detail.event==='gateway_fenced')?.detail.activeModels,2);
  assert.equal(events.some(e=>e.detail.event==='gateway_drained'),false);
  pending.resolve(good());assert.equal((await first).status,502);
  assert.equal(events.filter(e=>e.detail.event==='gateway_fenced').length,1);
  assert.equal(events.at(-1)?.detail.activeModels,0);assert.equal(events.at(-1)?.detail.modelRequests,2);
});

test('fencing does not claim an already admitted MCP tool was cancelled or had no effect',async t=>{
  const {request,events}=await fixture(t), tool=Promise.withResolvers<{ok:boolean}>(), started=Promise.withResolvers<void>();
  request.onToolCall=async()=>{started.resolve();return tool.promise;};
  const gate=createProjectGateway(request);
  await gate(rpc('initialize',{protocolVersion:'2025-06-18'},'init'));await gate(rpc('notifications/initialized'));
  const running=gate(rpc('tools/call',{name:'task_list',arguments:{}},'call'));
  await started.promise;
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:500}));
  assert.equal((await gate(model())).status,502);
  assert.equal(events.find(e=>e.detail.event==='gateway_fenced')?.detail.activeTools,1);
  assert.equal(events.some(e=>e.detail.event==='gateway_drained'),false);
  tool.resolve({ok:true});assert.equal((await running).status,200,'existing admitted tool may still finish');
  assert.equal(events.at(-1)?.detail.activeTools,0);assert.equal(events.at(-1)?.detail.toolCalls,1);
});

test('an abort during an upstream call is identified without adding a new abort policy',async t=>{
  const {request,events,controller}=await fixture(t), gate=createProjectGateway(request);
  t.mock.method(globalThis,'fetch',async()=>{controller.abort();throw new Error('private abort');});
  assert.equal((await gate(model())).status,502);
  assert.equal(events.find(e=>e.detail.event==='gateway_fenced')?.detail.reason,'request_aborted');
  assert.equal((await gate(model('after'))).status,409);
});
