import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {CollaborationEngine} from '../server/collaboration/engine.js';
import {openReadOnlyProject} from '../server/collaboration/project-readonly-host.js';
import {createProjectGateway} from '../server/collaboration/project-vm-gateway.js';
import type {RuntimeRequest,CollaborationRuntime} from '../shared/collaboration.js';

async function fixture(project=false){
 const base=await mkdtemp(join(await realpath(tmpdir()),'r5-cancel-delivery-'));const path=join(base,'project');await mkdir(path);await writeFile(join(path,'visible.txt'),'synthetic-'+randomUUID());
 const owner=new Store(':memory:'),store=new CollaborationStore(owner,{workspace:path,executionClosePolicy:'drain-v1',projectWorkAvailability:()=>({available:true,projectReadOnly:true})});
 const key='CANCEL_TEST_'+randomUUID().replaceAll('-','').toUpperCase();process.env[key]='synthetic-key';
 store.saveAccount({id:'synthetic',name:'Synthetic local fixture',provider:'codex',auth:'api',apiKeyEnv:key,baseUrl:'https://example.invalid/v1'});
 store.saveMember({...store.members().find(m=>m.id==='codex')!,accountId:'synthetic',model:'synthetic-fixed',accountBinding:'override',modelBinding:'override'});
 const requests=new Map<string,RuntimeRequest>(),services=new Map<string,Awaited<ReturnType<typeof openReadOnlyProject>>>();
 const ready=new Map<string,()=>void>(),finished=new Map<string,Promise<void>>();
 const runtime:CollaborationRuntime={executionClosePolicy:'drain-v1',probe:async()=>[],invoke:async request=>{
  const ticket=request.executionLifecycle!.begin({id:'synthetic-native:'+randomUUID(),kind:'native',business:'not_tracked'});ticket.started('synthetic-start:'+randomUUID());
  request.onEvent({kind:'accepted',detail:{source:'synthetic_no_cli'}});
  const ended=Promise.withResolvers<void>();finished.set(request.invocationId,ended.promise);
  try{
   if(project)services.set(request.invocationId,await openReadOnlyProject(request.workspaceGrant!,request.signal,request.executionLifecycle));
   requests.set(request.conversationId,request);ready.get(request.conversationId)?.();
   if(!request.signal.aborted)await new Promise<void>(resolve=>request.signal.addEventListener('abort',()=>resolve(),{once:true}));
   if(project)assert.equal(await services.get(request.invocationId)!.close(),true);
   ticket.confirm({proof:'native_tree_exit',evidenceId:'synthetic-exit:'+randomUUID()});
   request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});return {text:'synthetic fixture ended'};
  }finally{ended.resolve();}
 }};
 const engine=new CollaborationEngine(store,runtime,{workspace:path});
 async function addRoom(){
  const c=store.create({requestId:randomUUID(),title:'Cancellation propagation synthetic',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  if(project){const p=store.workbench.previewWorkspace(c.id,{path,mode:'project-read-only'});store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},c.id);}
  const started=Promise.withResolvers<void>();ready.set(c.id,started.resolve);
  if(project)store.projects.submit(c.id,{requestId:randomUUID(),content:'@Codex 只读核对合成资料'});
  else store.admitSource({conversationId:c.id,kind:'user',content:'核对合成资料',requestedTargets:['codex'],depth:0,executionClosePolicy:'drain-v1'});
  engine.kick();await Promise.race([started.promise,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(new Error('Synthetic runtime was not entered')),3000);timer.unref();})]);
  return {cid:c.id,request:requests.get(c.id)!};
 }
 return {owner,store,engine,services,requests,addRoom,start:()=>engine.start(),async close(){
  for(const request of requests.values())engine.cancel(request.invocationId);
  await engine.stop();await Promise.allSettled([...finished.values()]);
  for(const service of services.values())await service.close();owner.close();delete process.env[key];await rm(base,{recursive:true,force:true});
 }};
}

test('direct store.cancel aborts the exact Engine signal before the domain method returns',async()=>{
 const h=await fixture();try{h.start();const a=await h.addRoom();h.store.cancel(a.request.invocationId);assert.equal(a.request.signal.aborted,true);}finally{await h.close();}
});
test('direct workspace revoke rejects fresh host open/read and new model work before returning',async t=>{
 const h=await fixture(true);let fetches=0;
 t.mock.method(globalThis,'fetch',async()=>{fetches++;return new Response('data: {"type":"response.completed"}\n\n',{headers:{'content-type':'text/event-stream'}});});
 try{h.start();const a=await h.addRoom(),service=h.services.get(a.request.invocationId)!;
  const opened=await service.request({id:'before-open',op:'open',path:'visible.txt'});assert(opened.result);
  const handle=(opened.result as {handle:string}).handle,send=createProjectGateway(a.request);
  const c=h.store.workbench.conversation(a.cid);h.store.workbench.revokeWorkspace(a.cid,c.revision??1,randomUUID());
  assert.equal(a.request.signal.aborted,true);
  await assert.rejects(service.request({id:'fresh-open-after-revoke',op:'open',path:'visible.txt'}));
  await assert.rejects(service.request({id:'fresh-read-after-revoke',op:'read',handle,size:256,offset:0}));
  const response=await send({id:'fresh-model-after-revoke',path:'/model/v1/responses',bodyBase64:Buffer.from(JSON.stringify({model:'synthetic-fixed',input:'synthetic after revoke'})).toString('base64')});
  assert.equal(response.status,409);assert.equal(fetches,0);assert.equal(await service.close(),true);
 }finally{await h.close();}
});
test('transaction rollback emits no cancellation; another room retains its active signal',async()=>{
 const h=await fixture();try{h.start();const a=await h.addRoom(),b=await h.addRoom();
  assert.throws(()=>(h.store as unknown as {tx<T>(fn:()=>T):T}).tx(()=>{h.store.cancel(a.request.invocationId);throw new Error('synthetic rollback');}),/synthetic rollback/);
  assert.equal(a.request.signal.aborted,false);assert.equal(h.store.invocation(a.request.invocationId).status,'running');
  h.store.cancel(a.request.invocationId);assert.equal(a.request.signal.aborted,true);assert.equal(b.request.signal.aborted,false);
 }finally{await h.close();}
});
test('all ordinary event listeners receive original events before abort creates later lifecycle events',async()=>{
 const h=await fixture(),first:number[]=[],second:number[]=[],order:string[]=[];const unsub=[h.store.subscribe(events=>{first.push(...events.map(e=>e.id));order.push('first:'+events.map(e=>e.id).join(','));}),h.store.subscribe(events=>{second.push(...events.map(e=>e.id));order.push('second:'+events.map(e=>e.id).join(','));})];
 try{h.start();const a=await h.addRoom();first.length=0;second.length=0;order.length=0;
  a.request.signal.addEventListener('abort',()=>order.push('abort'),{once:true});h.store.cancel(a.request.invocationId);
  assert.equal(a.request.signal.aborted,true);assert.deepEqual(first,[...first].sort((x,y)=>x-y));assert.deepEqual(second,[...second].sort((x,y)=>x-y));assert.deepEqual(first,second);
  assert(order.indexOf('abort')>1);assert(order[0]!.startsWith('first:'));assert(order[1]!.startsWith('second:'));
 }finally{for(const stop of unsub)stop();await h.close();}
});
test('ordinary listener mutation or failure cannot change the pre-extracted exact cancellation IDs',async()=>{
 const h=await fixture();try{h.start();const a=await h.addRoom(),b=await h.addRoom();
  const unsubscribe=h.store.subscribe(events=>{for(const event of events)if(event.type==='invocation.cancel_requested'){event.data.invocationId=b.request.invocationId;throw new Error('synthetic listener failure');}});
  try{h.store.cancel(a.request.invocationId);assert.equal(a.request.signal.aborted,true);assert.equal(b.request.signal.aborted,false);}finally{unsubscribe();}
 }finally{await h.close();}
});
test('start subscribes once, repeated cancel aborts once, and stop removes its subscription once',async()=>{
 const h=await fixture();const subscribe=h.store.subscribeCancellation.bind(h.store);let registered=0,removed=0,aborts=0;
 h.store.subscribeCancellation=listener=>{registered++;const off=subscribe(listener);return()=>{removed++;off();};};
 try{h.start();h.start();assert.equal(registered,1);const a=await h.addRoom();a.request.signal.addEventListener('abort',()=>aborts++);
  h.store.cancel(a.request.invocationId);h.store.cancel(a.request.invocationId);assert.equal(aborts,1);await h.engine.stop();await h.engine.stop();assert.equal(removed,1);h.start();assert.equal(registered,1);
 }finally{await h.close();}
});
test('persisted cancellation polling still recovers when the synchronous notifier is unavailable',async()=>{
 const h=await fixture();h.store.subscribeCancellation=()=>()=>{};
 try{h.start();const a=await h.addRoom();h.store.cancel(a.request.invocationId);assert.equal(a.request.signal.aborted,false);
  await Promise.race([new Promise<void>(resolve=>a.request.signal.addEventListener('abort',()=>resolve(),{once:true})),new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(new Error('poll did not recover persisted cancel')),1500);timer.unref();})]);assert.equal(a.request.signal.aborted,true);
 }finally{await h.close();}
});
