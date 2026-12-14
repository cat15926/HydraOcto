import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {ProjectPreviews} from '../server/collaboration/project-preview.js';
import {acquireProjectVm,ProjectVmBusyBeforeAcquire} from '../server/collaboration/project-vm-mount.js';
import {runProjectService} from '../server/collaboration/project-dev-service.js';
import type {ProjectVm} from '../server/collaboration/project-vm.js';
import type {ProjectServiceRequest} from '../shared/project-preview.js';

async function fixture(){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-service-permission-')),project=join(dir,'project'),journal=join(dir,'journal');mkdirSync(project);
 const db=new Store(join(dir,'private','db.sqlite'));let manager:ProjectPreviews;
 const store=new CollaborationStore(db,{workspace:project,projectWorkAvailability:()=>({available:true,projectReadOnly:true}),workspaceChangeBlock:(cid:string)=>manager?.workspaceChangeBlock(cid)});
 const cid=store.create({requestId:randomUUID(),title:'service owner finished',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
 const grant=store.workbench.previewWorkspace(cid,{path:project,mode:'project-work'});store.workbench.applyPreview({previewId:grant.id,requestId:randomUUID()},cid);
 // A real completed store execution no longer blocks the ordinary invocation idle gate.
 store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 修改项目测试。'});const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{}});store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true}});store.finish(run.id,'succeeded','服务交给受管宿主继续运行');
 let request:ProjectServiceRequest|undefined,resolve!:()=>void;
 const task=new Promise<void>(r=>{resolve=r;});
 manager=new ProjectPreviews(id=>store.workbench.conversation(id),async req=>{request=req;req.listening(async()=>({status:200,mime:'text/plain',body:'synthetic'}));await task;},journal);
 const preview=()=>store.workbench.previewWorkspace(cid,{useCurrent:true,mode:'project-read-only'});
 const apply=(p:ReturnType<typeof preview>)=>store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},cid);
 return {dir,project,journal,db,store,cid,manager,preview,apply,get request(){return request!;},resolve,
 async start(){const state=manager.start(cid,null,store.workbench.conversation(cid).workspaceGrant!.revision,'service');for(let n=0;n<100&&manager.state(cid).status!=='running';n++)await delay(5);assert.equal(manager.state(cid).status,'running');return state;},
 async close(){resolve();await manager.close();db.close();rmSync(dir,{recursive:true,force:true});}};
}
for(const boundary of ['preview','apply'] as const)test('R5 blocks '+boundary+' while transferred service outlives a confirmed author',async()=>{
 const f=await fixture();try{const p=f.preview(),before=f.store.workbench.conversation(f.cid).workspaceGrant;await f.start();
  assert(f.store.invocations(f.cid).every(i=>i.teardown==='confirmed'));
  assert.throws(()=>boundary==='preview'?f.preview():f.apply(p),/项目服务/);
  assert.deepEqual(f.store.workbench.conversation(f.cid).workspaceGrant,before);assert.equal(f.request.signal.aborted,false);
  const c=f.store.workbench.conversation(f.cid);f.store.workbench.organize(f.cid,{requestId:randomUUID(),expectedRevision:c.revision,action:'rename',title:'renamed without stopping'});assert.equal(f.request.signal.aborted,false);
 }finally{await f.close();}
});
test('R5 stopped display without teardown receipt does not unlock a permission switch',async()=>{
 const f=await fixture();try{const state=await f.start();f.manager.end(f.cid,state.id);assert.equal(f.manager.state(f.cid).status,'stopped');
  assert.throws(()=>f.preview(),/项目服务/);f.resolve();await f.manager.endAndWait(f.cid,state.id);assert.throws(()=>f.preview(),/核查|退出/);
 }finally{await f.close();}
});
test('R5 exact service exit receipt permits the new grant only after callback and task settlement',async()=>{
 const f=await fixture();try{const state=await f.start();f.manager.end(f.cid,state.id);f.request.teardown?.(true);assert.throws(()=>f.preview(),/项目服务/);f.resolve();await f.manager.endAndWait(f.cid,state.id);
  const p=f.preview();f.apply(p);assert.equal(f.store.workbench.conversation(f.cid).workspaceGrant!.mode,'project-read-only');
 }finally{await f.close();}
});
test('R5 an explicit unknown receipt is sticky and cannot be cleared by a late success callback',async()=>{
 const f=await fixture();try{const state=await f.start();f.manager.end(f.cid,state.id);f.request.teardown?.(false);f.request.teardown?.(true);f.resolve();await f.manager.endAndWait(f.cid,state.id);assert.throws(()=>f.preview(),/核查|退出/);
 }finally{await f.close();}
});
test('R5 old journal without exact teardown receipt remains blocked after manager restart',async()=>{
 const f=await fixture();try{mkdirSync(f.journal,{recursive:true});writeFileSync(join(f.journal,f.cid+'.json'),JSON.stringify({id:'old-service',revision:1,status:'stopped',settled:true}));assert.throws(()=>f.preview(),/核查|退出/);
 }finally{await f.close();}
});
test('R5 unbound directory is never authorized by a useCurrent preview or by cancelling a picker preview',async()=>{
 const f=await fixture();try{const c=f.store.create({requestId:randomUUID(),title:'unbound',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  assert.throws(()=>f.store.workbench.previewWorkspace(c.id,{useCurrent:true,mode:'project-read-only'}),/尚未绑定/);
  const picked=f.store.workbench.previewWorkspace(c.id,{path:f.project,mode:'read-only'});
  const mode=f.store.workbench.previewWorkspace(c.id,{fromPreviewId:picked.id,mode:'project-read-only'});
  assert.equal(f.store.workbench.conversation(c.id).workspaceGrant,undefined);
  f.store.workbench.applyPreview({previewId:mode.id,requestId:mode.id},c.id);assert.equal(f.store.workbench.conversation(c.id).workspaceGrant!.revision,1);
 }finally{await f.close();}
});

test('R5 an unresolved previous service cannot be erased by starting another service or static preview',async()=>{
 const f=await fixture();try{const state=await f.start();f.manager.end(f.cid,state.id);const revision=f.store.workbench.conversation(f.cid).workspaceGrant!.revision;
  for(const mode of ['static','service'] as const)assert.throws(()=>f.manager.start(f.cid,state.id,revision,mode),/项目服务/);
  f.request.teardown?.(false);f.resolve();await f.manager.endAndWait(f.cid,state.id);
  for(const mode of ['static','service'] as const)assert.throws(()=>f.manager.start(f.cid,state.id,revision,mode),/核查/);
  assert.equal(f.manager.state(f.cid).id,state.id);
 }finally{await f.close();}
});
test('R5 durable exact settled journal allows switch after manager restart; plain status or a partial receipt does not',async()=>{
 const f=await fixture();try{const state=await f.start();f.manager.end(f.cid,state.id);f.request.teardown?.(true);f.resolve();await f.manager.endAndWait(f.cid,state.id);
  const journal=JSON.parse(readFileSync(join(f.journal,f.cid+'.json'),'utf8'));assert.equal(journal.id,state.id);assert.match(journal.grantDigest,/^[a-f0-9]{64}$/);
  const restarted=new ProjectPreviews(id=>f.store.workbench.conversation(id),undefined,f.journal);
  try{assert.equal(restarted.workspaceChangeBlock(f.cid),undefined);delete journal.grantDigest;writeFileSync(join(f.journal,f.cid+'.json'),JSON.stringify(journal));assert.equal(restarted.workspaceChangeBlock(f.cid)?.state,'unknown');}finally{await restarted.close();}
 }finally{await f.close();}
});
test('R5 explicit revocation still takes effect while a managed service is running',async()=>{
 const f=await fixture();try{await f.start();const c=f.store.workbench.conversation(f.cid);
  f.store.workbench.revokeWorkspace(f.cid,c.revision ?? 1,randomUUID());
  assert.equal(f.store.workbench.conversation(f.cid).workspaceGrant!.mode,'read-only');f.manager.reconcile(f.cid);assert.equal(f.request.signal.aborted,true);
 }finally{await f.close();}
});

test('R5 project-service cancellation before any lease attempt is an exact not-started fact',async()=>{
 const controller=new AbortController();controller.abort();const receipts:boolean[]=[];
 const request={signal:controller.signal,teardown:(value:boolean)=>receipts.push(value)} as ProjectServiceRequest;
 await assert.rejects(runProjectService({} as ProjectVm,[],()=>true,request));assert.deepEqual(receipts,[true]);
});
test('R5 permission protection is room-local and does not block ordinary consultation',async()=>{
 const f=await fixture();try{await f.start();const other=f.store.create({requestId:randomUUID(),title:'unrelated',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  const p=f.store.workbench.previewWorkspace(other.id,{path:f.project,mode:'project-work'});assert.equal(p.conversationId,other.id);
  const before=f.store.cooperation.sources(f.cid).length;
  f.store.send(f.cid,{requestId:randomUUID(),content:'@Codex 解释什么是升序，不操作项目。'});
  assert.equal(f.store.cooperation.sources(f.cid).length,before+1);assert.equal(f.request.signal.aborted,false);
 }finally{await f.close();}
});

test('R5 cancelling an actual occupied lease wait does not assign the other room unknown cleanup to this service',async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-occupied-')),project=join(dir,'project'),limaHome=join(dir,'lima'),bin=join(dir,'runtime','bin');
 for(const p of [project,limaHome,join(limaHome,'fixture'),bin])mkdirSync(p,{recursive:true,mode:0o700});
 const lima=join(bin,'lima');writeFileSync(lima,'never execute this synthetic file',{mode:0o700});const lock=join(limaHome,'.multi-agent-fixture.lock');writeFileSync(lock,'original-other-owner',{mode:0o600});
 const info=statSync(project),grant={path:project,device:info.dev,inode:info.ino,mode:'project-work' as const,authorizedAt:'synthetic',revision:1,conversationId:'new-service-room',memberIds:['codex']};
 const vm={lima,limaHome,instance:'fixture'} as ProjectVm,controller=new AbortController(),receipts:boolean[]=[];
 try{
  await assert.rejects(acquireProjectVm(vm,grant,controller.signal),ProjectVmBusyBeforeAcquire);
  const task=runProjectService(vm,[],()=>false,{grant,signal:controller.signal,verify(){},teardown:value=>receipts.push(value)} as ProjectServiceRequest);
  const rejection=assert.rejects(task);await delay(100);controller.abort();await rejection;
  assert.deepEqual(receipts,[true]);assert.equal(readFileSync(lock,'utf8'),'original-other-owner');
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('R5 a rejected preflight that actually releases its own lease permits a later correction',async()=>{
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-released-')),project=join(dir,'project'),limaHome=join(dir,'lima'),bin=join(dir,'runtime','bin');
 for(const p of [project,limaHome,join(limaHome,'fixture'),bin])mkdirSync(p,{recursive:true,mode:0o700});
 const lima=join(bin,'lima');writeFileSync(lima,'never execute this synthetic file',{mode:0o700});
 writeFileSync(join(limaHome,'.multi-agent-fixture.json'),'malformed private mount state',{mode:0o600});
 const info=statSync(project),grant={path:project,device:info.dev,inode:info.ino,mode:'project-work' as const,authorizedAt:'synthetic',revision:1,conversationId:'preflight-room',memberIds:['codex']};
 const vm={lima,limaHome,instance:'fixture',manageMount:true,hostRoot:project,device:info.dev,inode:info.ino} as ProjectVm,controller=new AbortController(),settlements:string[]=[],receipts:boolean[]=[];
 try{
  await assert.rejects(acquireProjectVm(vm,grant,controller.signal,[],undefined,state=>settlements.push(state)),/JSON/);
  assert.deepEqual(settlements,['released']);assert.throws(()=>statSync(join(limaHome,'.multi-agent-fixture.lock')),e=>(e as NodeJS.ErrnoException).code==='ENOENT');
  await assert.rejects(runProjectService(vm,[],()=>false,{grant,signal:controller.signal,verify(){},teardown:value=>receipts.push(value)} as ProjectServiceRequest),/JSON/);
  assert.deepEqual(receipts,[true]);
  const early:string[]=[];await assert.rejects(acquireProjectVm(vm,{...grant,path:join(dir,'missing')},controller.signal,[],undefined,state=>early.push(state)));
  assert.deepEqual(early,['not_acquired']);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
