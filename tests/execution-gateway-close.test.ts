import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {mkdtemp,realpath,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import {runtimeDeadline,runtimeLifecycle} from '../server/collaboration/execution-runtime-close.js';
import {createProjectGateway} from '../server/collaboration/project-vm-gateway.js';
import type {RuntimeRequest} from '../shared/collaboration.js';
import type {ExecutionLifecycleEvent} from '../shared/execution-lifecycle.js';

function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>resolve=r);return {promise,resolve};}
function clock(){let now=0,callback:(()=>void)|undefined;return {clock:{now:()=>now,setTimeout(fn:()=>void,ms:number){assert.equal(ms,15000);callback=fn;return 1;},clearTimeout(){callback=undefined;}},advance(ms:number){now+=ms;if(now>=15000){const fn=callback;callback=undefined;fn?.();}}};}
async function fixture(t:TestContext){
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'r4-gateway-')));t.after(()=>rm(cwd,{recursive:true,force:true}));const st=await stat(cwd);
  const env='R4_SYNTHETIC_'+randomUUID().replaceAll('-','').toUpperCase();process.env[env]='synthetic-key-'+randomUUID();t.after(()=>{delete process.env[env];});
  const controller=new AbortController(),events:ExecutionLifecycleEvent[]=[],time=clock();
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'r4-run',contractId:'r4-contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist:event=>{events.push(event);},clock:time.clock});
  const request:RuntimeRequest={executionClosePolicy:'drain-v1',executionLifecycle:lifecycle,projectWork:true,invocationId:'r4-run',conversationId:'room',cwd,prompt:'synthetic',signal:controller.signal,
    member:{id:'m',name:'m',enabled:true,carrier:'claude-cli',accountId:'a',model:'frozen',instructions:''},
    account:{id:'a',name:'synthetic',provider:'claude',auth:'api',apiKeyEnv:env,baseUrl:'http://127.0.0.1:9'},
    workspaceGrant:{path:cwd,device:st.dev,inode:st.ino,mode:'project-work',authorizedAt:new Date().toISOString(),revision:1,conversationId:'room',memberIds:['m']},
    toolPolicyVersion:'cross-action-v1',onEvent:()=>{},onToolCall:async()=>({ok:true})};
  return {request,lifecycle,controller,events,time};
}
const frame=(path:string,value:unknown)=>({id:randomUUID(),path,bodyBase64:Buffer.from(JSON.stringify(value)).toString('base64')});
const model=(text:string)=>frame('/model/v1/messages',{model:'frozen',messages:[{role:'user',content:text}],max_tokens:128});
const ok=()=>new Response('data: {"type":"message_stop"}\n\n',{headers:{'content-type':'text/event-stream'}});
const turn=()=>new Promise<void>(r=>setImmediate(r));

test('R4 runtime requires exact Engine lifecycle and leaves unmarked requests on the old signal contract',async t=>{
  const f=await fixture(t);assert.equal(runtimeLifecycle(f.request),f.lifecycle);
  assert.throws(()=>runtimeLifecycle({...f.request,signal:new AbortController().signal}));
  assert.throws(()=>runtimeLifecycle({...f.request,invocationId:'another'}));
  assert.throws(()=>runtimeLifecycle({...f.request,executionLifecycle:undefined}));
  assert.equal(runtimeLifecycle({...f.request,executionClosePolicy:undefined}),undefined);
  const legacy=runtimeDeadline({...f.request,executionClosePolicy:undefined},5);await new Promise(r=>setTimeout(r,15));
  assert.equal(legacy.signal.aborted,true);assert.equal(f.controller.signal.aborted,false);legacy.dispose();
});

test('R4 total deadline reaches the exact Engine controller and a disposed old deadline cannot stop a later execution',async t=>{
  const f=await fixture(t),deadline=runtimeDeadline(f.request,5);assert.equal(deadline.signal,f.controller.signal);
  await new Promise(r=>setTimeout(r,15));assert.equal(f.controller.signal.aborted,true);assert.equal(deadline.expired(),true);
  assert.equal(f.events.filter(e=>e.type==='stop_requested').length,1);assert.equal(f.lifecycle.snapshot().stopReason,'execution_deadline');deadline.dispose();
  const next=await fixture(t),disposed=runtimeDeadline(next.request,5);disposed.dispose();await new Promise(r=>setTimeout(r,15));assert.equal(next.controller.signal.aborted,false);
});

test('R4 gateway uses a direct fence hook before an optional diagnostic sink can throw',async t=>{
  const f=await fixture(t);f.request.toolGuidancePolicy='capability-v1';f.request.onEvent=()=>{throw new Error('diagnostic sink unavailable');};
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:500}));const gateway=createProjectGateway(f.request);
  await assert.rejects(gateway(model('first')));assert.equal(f.lifecycle.snapshot().phase,'fenced');
  assert.equal(f.events.filter(e=>e.type==='fenced').length,1);f.time.advance(14999);assert.equal(f.controller.signal.aborted,false);f.time.advance(1);assert.equal(f.controller.signal.aborted,true);
  assert.equal((await gateway(model('new'))).status,409);
});

test('R4 first fence blocks new model calls while drain retains an earlier late response and never clears the fence',async t=>{
  const f=await fixture(t),slow=deferred<Response>();let calls=0;
  t.mock.method(globalThis,'fetch',async()=>++calls===1?slow.promise:new Response('',{status:408}));const gateway=createProjectGateway(f.request);
  const earlier=gateway(model('slow'));await turn();assert.equal((await gateway(model('fails'))).status,502);
  assert.equal((await gateway(model('blocked'))).status,409);assert.equal(calls,2);
  let drained=false;const drain=gateway.drain().then(()=>{drained=true;});await turn();assert.equal(drained,false);assert.equal(gateway.pendingCount(),1);
  slow.resolve(ok());assert.equal((await earlier).status,502);await drain;assert.equal(gateway.pendingCount(),0);assert.equal(f.lifecycle.snapshot().phase,'fenced');
  assert.equal(f.events.filter(e=>e.type==='fenced').length,1);f.lifecycle.seal('native_terminal');f.time.advance(15000);assert.equal(f.controller.signal.aborted,false);
});

test('R4 in-flight MCP callback remains registered through grace stop and finishes only once',async t=>{
  const f=await fixture(t),callback=deferred<unknown>();let writes=0;f.request.onToolCall=async()=>{writes++;return callback.promise;};
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:500}));const gateway=createProjectGateway(f.request);
  await gateway(frame('/mcp',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}}));
  await gateway(frame('/mcp',{jsonrpc:'2.0',method:'notifications/initialized'}));
  const tool=gateway(frame('/mcp',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'collaboration_request',arguments:{targets:['peer'],content:'synthetic'}}}));
  await turn();assert.equal(writes,1);assert.equal((await gateway(model('fence'))).status,502);
  f.time.advance(15000);assert.equal(f.controller.signal.aborted,true);let drained=false;const draining=gateway.drain().then(()=>{drained=true;});await turn();assert.equal(drained,false);
  callback.resolve({committed:true});await tool;await draining;assert.equal(writes,1);
  assert.equal((await gateway(frame('/mcp',{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'collaboration_request',arguments:{}}}))).status,409);
  assert.equal(f.lifecycle.snapshot().resources.every(r=>r.local==='settled'),true);
  assert.equal(f.lifecycle.snapshot().resources.every(r=>r.businessState==='not_tracked'),true,'gateway request drain must not claim nested tool business correctness');
});

test('R4 sealed gateway rejects admission while unmarked gateway keeps historical handling',async t=>{
  const f=await fixture(t);let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;return ok();});
  const gateway=createProjectGateway(f.request);gateway.seal();assert.equal((await gateway(model('blocked'))).status,409);assert.equal(calls,0);
  const old=createProjectGateway({...f.request,executionClosePolicy:undefined});old.seal();assert.equal((await old(model('legacy'))).status,200);assert.equal(calls,1);
});
