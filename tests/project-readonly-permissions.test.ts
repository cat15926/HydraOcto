import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {isNativeProjectGrant,type WorkspaceGrant,type SourceWork} from '../shared/collaboration.js';
import {sessionFingerprint} from '../server/collaboration/continuity.js';

function setup() {
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-permission-')),project=join(dir,'project');mkdirSync(project);
 const owner=new Store(join(dir,'private','state.sqlite'));let available=true,attested=true;
 const supported=new Set(['claude','codex']);
 const options={atomicFollowup:true,workspace:project,projectWorkAvailability:(member:{id:string},_account:unknown,grant?:WorkspaceGrant)=>
  ({available:available&&supported.has(member.id),...(attested&&grant?.mode==='project-read-only'?{projectReadOnly:true as const}:{})})};
 const store=new CollaborationStore(owner,options);
 for(const id of ['claude','codex'])store.saveMember({...store.members().find(m=>m.id===id)!,model:'synthetic-fixed'});
 const cid=store.create({requestId:randomUUID(),title:'原生只读合成权限',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation.id;
 const preview=(mode:WorkspaceGrant['mode']='project-read-only')=>store.workbench.previewWorkspace(cid,{path:project,mode});
 const apply=(p:ReturnType<typeof preview>)=>store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},cid);
 const grant=(mode:WorkspaceGrant['mode']='project-read-only')=>{apply(preview(mode));return store.workbench.conversation(cid).workspaceGrant!;};
 const submit=(content='@Claude Code 数据库中有多少订单？')=>store.projects.submit(cid,{content,requestId:randomUUID()});
 const admit=()=>store.admitNext()!.invocations[0]!;
 const finish=(id:string)=>{store.startInvocation(id);store.recordEvidence(id,{kind:'accepted',detail:{source:'synthetic'}});store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true}});store.finish(id,'succeeded','合成结果');};
 return {dir,project,owner,options,store,cid,supported,preview,apply,grant,submit,admit,finish,setAvailable(v:boolean){available=v;},setAttested(v:boolean){attested=v;},close(){owner.close();rmSync(dir,{recursive:true,force:true});}};
}

test('R5 a positive historical RW probe cannot authorize native RO',()=>{
 const h=setup();try{h.grant('project-work');const before=h.store.workbench.conversation(h.cid);h.setAttested(false);
  assert.throws(()=>h.preview(),/没有成员通过原生只读/);assert.deepEqual(h.store.workbench.conversation(h.cid),before);
  const grant={...before.workspaceGrant!,mode:'project-read-only' as const};assert.equal(h.store.workbench.projectCapability('claude',grant).available,false);
 }finally{h.close();}
});
test('R5 legacy text grants remain text grants and are not native capabilities',()=>{
 const h=setup();try{const grant=h.grant('read-only');assert.equal(isNativeProjectGrant(grant),false);
  const sent=h.submit();assert('source'in sent);assert.equal(sent.source.projectWork,undefined);const run=h.admit();assert.equal(h.store.contract(run.id).projectAccessMode,undefined);
 }finally{h.close();}
});
test('R5 RO binds only explicitly supported room members and keeps the others outside authority',()=>{
 const h=setup();try{h.supported.delete('codex');const p=h.preview();assert.deepEqual((p.value as WorkspaceGrant).memberIds,['claude']);
  assert.equal(p.projectCapabilities?.find(x=>x.memberId==='codex')?.available,false);h.apply(p);
  assert.throws(()=>h.submit('@Codex 查一下订单数量。'),/未覆盖/);assert.equal(h.store.detail(h.cid).sources.length,0);
 }finally{h.close();}
});
for(const change of ['capability','binding','directory'] as const)test('R5 apply rejects stale '+change+' and preserves the original grant',()=>{
 const h=setup();try{h.grant('project-work');const before=h.store.workbench.conversation(h.cid).workspaceGrant,p=h.preview();
  if(change==='capability')h.setAvailable(false);
  if(change==='binding')h.store.saveMember({...h.store.members().find(m=>m.id==='claude')!,instructions:'changed'});
  if(change==='directory'){renameSync(h.project,h.project+'-old');mkdirSync(h.project);}
  assert.throws(()=>h.apply(p),/变化|失效|改变/);assert.deepEqual(h.store.workbench.conversation(h.cid).workspaceGrant,before);
 }finally{h.close();}
});
for(const content of ['@Claude Code 有多少订单？','@Claude Code 请只读查看数据，不要修改文件。','@Claude Code 帮我修改这个文件。'])
 test('R5 structured RO enters native work without keyword upgrade or downgrade: '+content,()=>{
  const h=setup();try{const grant=h.grant();const sent=h.submit(content);assert('source'in sent);assert.equal(sent.source.projectWork,true);assert.equal(sent.source.projectAccessMode,'project-read-only');
   const c=h.store.contract(h.admit().id);assert.equal(c.projectWork,true);assert.equal(c.projectAccessMode,'project-read-only');assert.deepEqual(c.workspaceGrant,grant);
   for(const key of ['gitDelivery','projectPreview','mayExportProjectFile','mayRequestProjectReview','mayRunProjectNpmTest','projectNpmChecks'] as const)assert.equal(c[key],undefined,key);
  }finally{h.close();}
 });
test('R5 native RW remains RW even when natural language asks for a read-only task',()=>{
 const h=setup();try{h.grant('project-work');const sent=h.submit('@Claude Code 不要修改文件，只核对当前数据。');assert('source'in sent);assert.equal(sent.source.projectAccessMode,'project-work');
  const c=h.store.contract(h.admit().id);assert.equal(c.projectWork,true);assert.equal(c.workspaceGrant?.mode,'project-work');assert.equal(c.mayExportProjectFile,true);
 }finally{h.close();}
});
test('R5 runtime outage after authorization rejects new RO work rather than silently consulting',()=>{
 const h=setup();try{h.grant();h.setAvailable(false);assert.throws(()=>h.submit(),/只读/);assert.equal(h.store.detail(h.cid).sources.length,0);assert.equal(h.store.projects.pending(h.cid).length,0);
 }finally{h.close();}
});
test('R5 switching from RO to RW rechecks capabilities before changing the original authority',()=>{
 const h=setup();try{h.grant();const before=h.store.workbench.conversation(h.cid).workspaceGrant,p=h.preview('project-work');
  h.setAvailable(false);assert.throws(()=>h.apply(p),/环境已变化/);assert.deepEqual(h.store.workbench.conversation(h.cid).workspaceGrant,before);
 }finally{h.close();}
});
for(const kind of ['queued','running','unknown'] as const)test('R5 mode switching cannot bypass '+kind+' work or stop it implicitly',()=>{
 const h=setup();try{h.grant();const p=h.preview('project-work');h.submit();let id:string|undefined;
  if(kind!=='queued'){id=h.admit().id;h.store.startInvocation(id);if(kind==='unknown')h.store.finish(id,'failed','unknown exit');}
  assert.throws(()=>h.apply(p),/待投递|未释放/);assert.equal(h.store.workbench.conversation(h.cid).workspaceGrant?.mode,'project-read-only');
  if(id)assert.equal(h.store.invocation(id).cancelRevision??0,0);
 }finally{h.close();}
});
test('R5 same RO mode resumes its exact successful history, mode change starts a new generation',()=>{
 const h=setup();try{h.grant();const identity={supported:true,reason:'synthetic',fingerprint:'same-carrier'};
  h.submit();const first=h.admit(),p1=h.store.prepareSession(first.id,identity);h.store.startInvocation(first.id);
  h.store.recordEvidence(first.id,{kind:'session',detail:{nativeSessionId:randomUUID(),anchor:randomUUID(),historyVerified:true,continuity:'fresh'}});
  h.store.recordEvidence(first.id,{kind:'accepted',detail:{}});h.store.recordEvidence(first.id,{kind:'process_exit',detail:{confirmed:true}});h.store.finish(first.id,'succeeded','V1');
  h.submit();const second=h.admit(),p2=h.store.prepareSession(second.id,identity);assert.equal(p2.mode,'resume');assert.equal(p2.fingerprint,p1.fingerprint);h.finish(second.id);
  h.grant('project-work');h.submit();const third=h.admit(),p3=h.store.prepareSession(third.id,identity);assert.equal(p3.mode,'replace');assert.notEqual(p3.fingerprint,p1.fingerprint);assert.equal(p3.nativeSessionId,undefined);
  const c=h.store.contract(third.id);assert.notEqual(sessionFingerprint(c,identity),sessionFingerprint({...c,projectAccessMode:'project-read-only',workspaceGrant:{...c.workspaceGrant!,mode:'project-read-only'}},identity));
 }finally{h.close();}
});
test('R5 a pending historical project source without the new mode remains RW across schema migration',()=>{
 const h=setup();try{h.grant('project-work');const sent=h.submit();assert('source'in sent);const legacy={...sent.source};delete legacy.projectAccessMode;
  h.store.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(legacy),legacy.id);h.store.db.exec('UPDATE cc_schema SET version=20');
  const next=new CollaborationStore(h.owner,h.options);assert.equal((next.db.prepare('SELECT version FROM cc_schema').get() as {version:number}).version,23);
  assert.equal(next.detail(h.cid).sources[0]!.projectAccessMode,undefined);const run=next.admitNext()!.invocations[0]!;assert.equal(next.contract(run.id).workspaceGrant?.mode,'project-work');assert.equal(next.contract(run.id).projectAccessMode,undefined);
 }finally{h.close();}
});
test('R5 a missing source-mode marker can never authorize a native RO grant',()=>{
 const h=setup();try{h.grant();const sent=h.submit();assert('source'in sent);const malformed={...sent.source};delete malformed.projectAccessMode;
  h.store.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(malformed),malformed.id);
  assert.equal(h.store.admitNext(),undefined);assert.equal(h.store.invocations(h.cid).length,0);
 }finally{h.close();}
});
test('R5 derived native source inherits frozen parent access and rejects an authority change',()=>{
 const h=setup();try{h.grant();h.submit();const parent=h.admit();
  const base={conversationId:h.cid,kind:'job_result' as const,requestedTargets:['claude'],content:'continue',depth:1,parentInvocationId:parent.id,projectWork:true as const,projectGrantRevision:1};
  const derived=h.store.admitSource(base);assert.equal(derived.projectAccessMode,'project-read-only');
  assert.throws(()=>h.store.admitSource({...base,projectAccessMode:'project-work'}),/不能改变/);
 }finally{h.close();}
});
test('R5 the active-input project-access gate rejects a different or absent mode at the same grant revision',()=>{
 const h=setup();try{h.grant();h.submit();const run=h.admit();h.store.startInvocation(run.id);h.store.recordEvidence(run.id,{kind:'accepted',detail:{}});
  const next=h.submit('@Claude Code 再核对取消订单数量。');assert('source'in next);
  // Project guidance has a separate next-turn guard. Check this access gate itself
  // so that guard cannot conceal a false-positive authorization test.
  const access=h.store.cooperation as unknown as {sameProjectAccess(invocation:typeof run,source:SourceWork):boolean};
  assert.equal(access.sameProjectAccess(h.store.invocation(run.id),next.source),true);
  assert.equal(access.sameProjectAccess(h.store.invocation(run.id),{...next.source,projectAccessMode:'project-work'}),false);
  const absent={...next.source};delete absent.projectAccessMode;
  assert.equal(access.sameProjectAccess(h.store.invocation(run.id),absent),false);
 }finally{h.close();}
});
test('R5 migration from 21 preserves original source and configuration bytes; future schema fails closed',()=>{
 const h=setup();try{h.grant('read-only');const sent=h.submit();assert('source'in sent);
  const snapshot=()=>['cc_sources','cc_conversations','cc_accounts'].map(table=>h.store.db.prepare('SELECT value FROM '+table+' ORDER BY id').all());
  const before=snapshot();h.store.db.exec('UPDATE cc_schema SET version=21');new CollaborationStore(h.owner,h.options);assert.deepEqual(snapshot(),before);
  assert.equal((h.store.db.prepare('SELECT version FROM cc_schema').get() as {version:number}).version,23);
  h.store.db.exec('UPDATE cc_schema SET version=24');assert.throws(()=>new CollaborationStore(h.owner,h.options),/版本较新/);assert.deepEqual(snapshot(),before);
 }finally{h.close();}
});
