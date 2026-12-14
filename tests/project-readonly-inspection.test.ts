import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {ProjectInspection} from '../server/collaboration/project-inspection.js';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import type {Conversation,ExecutionContractSnapshot,SourceWork} from '../shared/collaboration.js';

function fixture(t:import('node:test').TestContext,running=false){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-inspection-')),project=join(dir,'project');mkdirSync(project);writeFileSync(join(project,'orders.txt'),'orders=3\n');
 const owner=new Store(join(dir,'private','db.sqlite'));
 const store=new CollaborationStore(owner,{workspace:project,executionClosePolicy:'drain-v1',projectWorkAvailability:()=>({available:true,projectReadOnly:true})});
 t.after(()=>{owner.close();rmSync(dir,{recursive:true,force:true});});
 const cid=store.create({title:'原生只读现场',memberIds:['codex'],defaultMemberId:'codex',requestId:randomUUID()}).conversation.id;
 const p=store.workbench.previewWorkspace(cid,{path:project,mode:'project-read-only'});store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},cid);
 const sent=store.projects.submit(cid,{content:'@Codex 只查看当前订单数量。',requestId:randomUUID()});assert('source'in sent);
 const run=store.admitNext()!.invocations[0]!,id=run.id;store.startInvocation(id);
 const native={nativeSessionId:randomUUID(),nativeTurnId:randomUUID()};store.recordEvidence(id,{kind:'session',detail:native});store.recordEvidence(id,{kind:'accepted',detail:{...native,evidence:'synthetic-native-accepted'}});
 store.recordEvidence(id,{kind:'tool',detail:{...native,origin:'native',state:'completed',callId:'read-1',name:'commandExecution',path:'orders.txt'}});
 if(!running)store.finish(id,'interrupted','合成断连，退出未确认',undefined,8,'runtime_unknown');
 const contract=store.contract(id),grant=contract.workspaceGrant!;
 const mutate=<T>(table:string,key:string,fn:(value:T)=>void)=>{const row=owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(key)!;const value=JSON.parse(String(row.value)) as T;fn(value);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(value),key);};
 return {dir,project,owner,store,cid,id,contract,grant,source:sent.source,mutate};
}

test('R5 native RO scene reports exact file digest and exited observation without gaining review authority or releasing unknown work',async t=>{
 const h=fixture(t);let probes=0;const inspect=new ProjectInspection(h.store,async()=>{probes++;return {state:'exited',reason:'合成原进程观察，不是收尾回执'};});
 const before=h.store.invocation(h.id),cursor=h.store.cursor();assert.equal(h.contract.mayExportProjectFile,undefined);
 assert.equal(inspect.pickRoot(h.cid,h.id),h.grant.path);
 assert.equal(inspect.selectedPath(h.cid,h.id,join(h.project,'orders.txt')),'orders.txt');
 const result=await inspect.check(h.cid,h.id,['orders.txt']);assert.equal(result.canPickFile,true);assert.equal(result.domain.state,'exited');assert.equal(result.teardown,'unknown');assert.equal(probes,1);
 assert.deepEqual(result.files,[{path:'orders.txt',origin:'receipt',status:'present',bytes:9,sha256:createHash('sha256').update('orders=3\n').digest('hex')}]);
 assert.deepEqual(h.store.invocation(h.id),before);assert.equal(h.store.cursor(),cursor);
 assert.throws(()=>h.store.projectReviews.requireGrant(h.cid,'codex',h.grant.revision,h.grant),/授权已变化/);
 assert.throws(()=>h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'}),/未释放|待投递/);
});

for(const change of ['mode','revision','member-binding','member-removed','source-mode','contract-mode','source-revision','directory-replaced'] as const)
 test('R5 native RO scene refuses changed '+change+' without probing or disclosing file digest',async t=>{
  const h=fixture(t);let probes=0;const inspect=new ProjectInspection(h.store,async()=>{probes++;return {state:'exited',reason:'must not probe'};});
  // Deliberate stale/corrupt persisted authorization counterexamples; public
  // permission changes already refuse while this execution is unresolved.
  if(change==='mode')h.mutate<Conversation>('cc_conversations',h.cid,c=>{c.workspaceGrant!.mode='project-work';});
  if(change==='revision')h.mutate<Conversation>('cc_conversations',h.cid,c=>{c.workspaceGrant!.revision++;});
  if(change==='member-binding')h.store.saveMember({...h.store.members().find(m=>m.id==='codex')!,instructions:'new member authority'});
  if(change==='member-removed')h.mutate<Conversation>('cc_conversations',h.cid,c=>{c.memberIds=[];});
  if(change==='source-mode')h.mutate<SourceWork>('cc_sources',h.source.id,s=>{s.projectAccessMode='project-work';});
  if(change==='contract-mode')h.mutate<ExecutionContractSnapshot>('cc_contracts',h.contract.id,c=>{c.projectAccessMode='project-work';});
  if(change==='source-revision')h.mutate<SourceWork>('cc_sources',h.source.id,s=>{s.revision++;});
  if(change==='directory-replaced'){renameSync(h.project,h.project+'-old');mkdirSync(h.project);writeFileSync(join(h.project,'orders.txt'),'replacement');}
  const result=await inspect.check(h.cid,h.id,['orders.txt']);assert.equal(result.canPickFile,false);assert.equal(result.domain.state,'unknown');assert.equal(result.files[0]?.status,'unavailable');assert.equal(result.files[0]?.sha256,undefined);assert.equal(probes,0);
  assert.throws(()=>inspect.pickRoot(h.cid,h.id),/授权/);
 });

test('R5 native RO scene rechecks authority after asynchronous domain observation and never returns a revoked digest',async t=>{
 const h=fixture(t);let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),pending=new Promise<void>(r=>release=r);
 const inspect=new ProjectInspection(h.store,async()=>{enter();await pending;return {state:'exited',reason:'原进程已退出'};});
 const checking=inspect.check(h.cid,h.id,['orders.txt']);await entered;
 h.store.workbench.revokeWorkspace(h.cid,h.store.workbench.conversation(h.cid).revision!,randomUUID());const afterRevoke=h.store.invocation(h.id),cursor=h.store.cursor();release();
 const result=await checking;assert.equal(result.canPickFile,false);assert.equal(result.domain.state,'unknown');assert.equal(result.files[0]?.sha256,undefined);
 assert.deepEqual(h.store.invocation(h.id),afterRevoke);assert.equal(h.store.cursor(),cursor);assert.equal(h.store.invocation(h.id).teardown,'unknown');
});

test('R5 exited scene evidence cannot release a drain-v1 execution with an unknown host file-service ticket',async t=>{
 const h=fixture(t,true),identity={invocationId:h.id,contractId:h.contract.id,lifecycleId:randomUUID(),sourceRevision:h.source.revision,cancelRevision:0};
 // Lifecycle resources are explicit synthetic evidence in this Store test.
 // They do not claim an actual guest or host process was started.
 h.store.openExecutionClose(h.id,identity);
 const lc=createExecutionLifecycle({policy:'drain-v1',identity,controller:new AbortController(),persist:e=>h.store.recordExecutionCloseEvent(h.id,e)});
 const native=lc.begin({id:'synthetic-native',kind:'native',business:'not_tracked'}),host=lc.begin({id:'synthetic-host-fs',kind:'host',business:'not_tracked'});
 native.started('synthetic-native-start');host.started('synthetic-host-start');native.confirm({proof:'native_tree_exit',evidenceId:'synthetic-native-exit'});host.markUnknown('exit_unconfirmed');
 const receipt=await lc.close();assert.equal(receipt.releaseEligible,false);assert.throws(()=>h.store.commitExecutionClose(h.id,receipt));
 h.store.finish(h.id,'interrupted','宿主文件服务退出未知',undefined,8,'runtime_unknown');
 const before=h.store.invocation(h.id),cursor=h.store.cursor();const result=await new ProjectInspection(h.store,async()=>({state:'exited',reason:'合成原guest已退出'})).check(h.cid,h.id,[]);
 assert.equal(result.domain.state,'exited');assert.equal(result.teardown,'unknown');assert.deepEqual(h.store.invocation(h.id),before);assert.equal(h.store.cursor(),cursor);
 assert.throws(()=>h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'}),/未释放|待投递/);
});
