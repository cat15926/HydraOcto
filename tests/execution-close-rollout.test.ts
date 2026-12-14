import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createApplication} from '../server/index.js';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {CollaborationEngine} from '../server/collaboration/engine.js';
async function until(p:()=>boolean){for(let n=0;n<300;n++){if(p())return;await new Promise(r=>setTimeout(r,20));}assert(p(),'final state expected');}
for(const carrier of ['openai-api','anthropic-api'] as const)test(`server built-in ${carrier} HTTP send freezes drain-v1 and confirms API loop without inventing native exit`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'r4-api-')),key='R4_SCRIPTED_API_'+carrier.replaceAll('-','_').toUpperCase();process.env[key]='synthetic-only';let calls=0;
 const upstream=createServer(async(req,res)=>{for await(const _ of req){}calls++;res.setHeader('content-type','application/json');res.end(JSON.stringify(carrier==='openai-api'?{id:'response-1',choices:[{finish_reason:'stop',message:{role:'assistant',content:'合成材料已核对。'}}]}:{id:'response-1',role:'assistant',type:'message',stop_reason:'end_turn',content:[{type:'text',text:'合成材料已核对。'}]}));});
 await new Promise<void>((r,j)=>{upstream.once('error',j);upstream.listen(0,'127.0.0.1',r);});const address=upstream.address();assert(address&&typeof address!=='string');
 const app=await createApplication({dataDir:dir,port:0,atomicFollowup:false});
 try{
  app.collaborationStore.saveAccount({id:'api',name:'synthetic',provider:carrier==='openai-api'?'openai':'anthropic',auth:'api',apiKeyEnv:key,baseUrl:`http://127.0.0.1:${address.port}/v1`});
  app.collaborationStore.saveMember({id:'api',name:'API',carrier,accountId:'api',model:'synthetic',instructions:'核对合成材料',enabled:true,accountBinding:'override',modelBinding:'override'});
  const cid=app.collaborationStore.create({requestId:randomUUID(),title:'API normal',memberIds:['api'],defaultMemberId:'api'}).conversation.id;
  const {url}=await app.start();const response=await fetch(`${url}/api/conversations/${cid}/messages`,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify({requestId:randomUUID(),content:'@API 核对合成材料'})});assert.equal(response.status,201);
  assert.equal(app.collaborationStore.detail(cid).sources[0]!.executionClosePolicy,'drain-v1');
  await until(()=>app.collaborationStore.detail(cid).invocations.some(i=>i.status==='succeeded'));
  const run=app.collaborationStore.detail(cid).invocations[0]!;assert.equal(run.executionClose?.phase,'released');assert.equal(run.teardown,'confirmed');assert.equal(calls,1);
  const events=app.store.db.prepare('SELECT value FROM cc_execution_close_events WHERE invocation_id=?').all(run.id).map((x:any)=>JSON.parse(x.value));
  assert(events.some(e=>e.type==='resource_settled'&&e.confirmation.proof==='host_request_settled'));
  assert(!events.some(e=>e.type==='resource_settled'&&e.confirmation.proof==='native_tree_exit'));
 }finally{await app.close();upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));delete process.env[key];await rm(dir,{recursive:true,force:true});}
});
test('trusted rollout does not upgrade an existing source or its returned descendant',()=>{
 const owner=new Store(':memory:'),old=new CollaborationStore(owner),cid=old.create({requestId:randomUUID(),title:'legacy',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
 try{const original=old.send(cid,{requestId:randomUUID(),content:'@Codex 核对'}).source;const run=old.admitNext().invocations[0]!;old.startInvocation(run.id);
  const current=new CollaborationStore(owner,{executionClosePolicy:'drain-v1'});
  assert.equal(current.contract(run.id).executionClosePolicy,undefined);
  const returned=current.admitSource({conversationId:cid,kind:'a2a',content:'核对',requestedTargets:['claude'],depth:1,parentInvocationId:run.id,authorMemberId:'codex'});
  assert.equal(returned.executionClosePolicy,undefined);assert.equal(current.detail(cid).sources.find(s=>s.id===original.id)!.executionClosePolicy,undefined);
  assert.equal(current.send(cid,{requestId:randomUUID(),content:'@Claude 新委托'}).source.executionClosePolicy,'drain-v1');
 }finally{owner.close();}
});
test('unmarked injected adapter remains legacy while a marked source is rejected before invoking an unsupported adapter',async()=>{
 const owner=new Store(':memory:'),store=new CollaborationStore(owner,{executionClosePolicy:'drain-v1'});let calls=0;
 const cid=store.create({requestId:randomUUID(),title:'unsupported',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
 const engine=new CollaborationEngine(store,{probe:async()=>[],invoke:async()=>{calls++;return {text:'must not run'};}},{workspace:tmpdir()});
 try{store.send(cid,{requestId:randomUUID(),content:'@Codex 核对'});engine.start();await until(()=>store.detail(cid).invocations.some(i=>i.status==='failed'));
  assert.equal(calls,0);const run=store.detail(cid).invocations[0]!;assert.match(run.error??'',/未声明安全收尾协议/);assert.equal(run.teardown,'confirmed');
 }finally{await engine.stop();owner.close();}
 const dir=await mkdtemp(join(tmpdir(),'r4-legacy-adapter-'));const app=await createApplication({dataDir:dir,collaborationRuntime:{probe:async()=>[],invoke:async()=>({text:'legacy'})},startWorker:false});
 try{const room=app.collaborationStore.create({requestId:randomUUID(),title:'legacy',memberIds:['codex'],defaultMemberId:'codex'}).conversation;assert.equal(app.collaborationStore.send(room.id,{requestId:randomUUID(),content:'@Codex 普通询问'}).source.executionClosePolicy,undefined);}finally{await app.close();await rm(dir,{recursive:true,force:true});}
});
