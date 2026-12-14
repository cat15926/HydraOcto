import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {boundResponsibilityError,legacyResponsibilityReferenceError} from '../server/collaboration/obligations.js';
import {obligationTools,supportsBoundResponsibility} from '../server/collaboration/obligation-tools.js';
import {runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import {safeToolDiagnostic} from '../server/collaboration/tool-diagnostics.js';
import type {Obligation} from '../shared/obligations.js';
import type {RuntimeRequest} from '../shared/collaboration.js';

// Synthetic domain calls and fault injection only; no native CLI, network or real account.
function fixture({legacy=false,delegate=true,requiredOutcome=false}:{legacy?:boolean;delegate?:boolean;requiredOutcome?:boolean}={}) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'Bound responsibility fixture',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.prepareInput(run.id);store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_bound_reference'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮已结束。');};
  const tool=(id:string,name:string,args:Record<string,unknown>,callId=randomUUID())=>(store.obligations.tool(id,name,args,callId) as {obligation:Obligation}).obligation;
  const read=(id:string)=>store.obligations.list(cid).find(o=>o.id===id)!;
  const sent=store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 独立核对两份材料，再告诉我实际结论。'});
  if(legacy){const source={...sent.source};delete source.responsibilityReferencePolicy;owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),source.id);}
  const author=start();let reviewer=author,peer=author;
  if(delegate){store.requestCollaboration(author,'delegate',{targets:['claude'],content:'独立核对日期与约定是否一致。',delivery:{goal:'核对并如实告知',version:'V1',acceptance:'说明实际日期和核对结论',...(requiredOutcome&&{requiredOutcome:'passed'})}});
    finish(author);peer=start();const child=store.obligations.list(cid).find(o=>o.parentId)!;
    tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'实际日期与约定不同。'});finish(peer);reviewer=start();}
  const root=store.obligations.list(cid).find(o=>!o.parentId)!,child=store.obligations.list(cid).find(o=>o.parentId)!;
  const review=(extra:Record<string,unknown>={},key=randomUUID())=>tool(reviewer,'obligation_review_report',{childId:child.id,reportRevision:1,decision:'accept',reason:'报告已证明日期不符。',reviewedOutcome:'failed',...extra},key);
  const deliver=(extra:Record<string,unknown>={},key=randomUUID())=>tool(reviewer,'obligation_deliver',{summary:'独立核对已完成，实际日期不符合约定。',...extra},key);
  return {owner,store,cid,sourceId:sent.source.id,author,peer,reviewer,root,child,read,tool,review,deliver,finish};
}
function snapshot(owner:Store){return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(r=>{const name=String(r.name);assert.match(name,/^cc_[a-z_]+$/);return [name,owner.db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()];}));}
function change(owner:Store,table:string,id:string,mutate:(row:any)=>void){assert.match(table,/^cc_[a-z_]+$/);const row=JSON.parse((owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}).value);mutate(row);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(row),id);}
function noWrites(f:ReturnType<typeof fixture>,operation:()=>unknown,message?:string){const before=snapshot(f.owner);assert.throws(operation,message ? {message} : undefined);assert.deepEqual(snapshot(f.owner),before);}

test('bound review and final delivery omit only the root ID and reuse the same exact responsibility',()=>{
  const f=fixture();try{assert.equal(f.root.responsibilityReferencePolicy,'bound-v1');assert.equal(f.child.responsibilityReferencePolicy,'bound-v1');
    assert.notEqual(f.root.currentSourceId,f.sourceId);assert.equal(f.root.currentSourceId,f.store.contract(f.reviewer).primarySourceId);
    assert.match(f.store.input(f.reviewer)!.prompt,/优先省略 obligation_review_report 与 obligation_deliver 的 obligationId/);
    f.review();f.deliver();f.finish(f.reviewer);assert.equal(f.read(f.root.id).state,'delivered');assert.equal(f.read(f.child.id).state,'delivered');
    assert.equal(f.store.obligations.list(f.cid).length,2);assert.equal(f.store.detail(f.cid).tasks.length,1);
  }finally{f.owner.close();}
});

test('explicitly supplied correct root is supported; wrong IDs never silently fall back',()=>{
  const f=fixture();try{for(const obligationId of ['missing-root',f.child.id,'', '   ',null,undefined,42,[]])noWrites(f,()=>f.review({obligationId}),boundResponsibilityError);
    f.review({obligationId:f.root.id});noWrites(f,()=>f.deliver({obligationId:'wrong-root'}),boundResponsibilityError);f.deliver({obligationId:f.root.id});
  }finally{f.owner.close();}
});

test('nonexistent, other-room, and visible but unbound roots produce the same non-disclosing error',()=>{
  const f=fixture();try{
    const room=f.store.create({requestId:randomUUID(),title:'Other room',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
    for(const foreign of [true,false]){const other={...f.root,id:randomUUID(),conversationId:foreign?room:f.cid,currentSourceId:f.sourceId,taskId:undefined};
      f.owner.db.prepare('INSERT INTO cc_obligations VALUES(?,?,?)').run(other.id,other.conversationId,JSON.stringify(other));
      noWrites(f,()=>f.review({obligationId:other.id}),boundResponsibilityError);}
    noWrites(f,()=>f.review({obligationId:randomUUID()}),boundResponsibilityError);f.review();
  }finally{f.owner.close();}
});

test('a plain execution with zero roots cannot create one through review or delivery',()=>{
  const f=fixture({delegate:false});try{noWrites(f,()=>f.tool(f.author,'obligation_review_report',{childId:'x',reportRevision:1,decision:'accept',reason:'x',reviewedOutcome:'passed'}),boundResponsibilityError);
    noWrites(f,()=>f.deliver(),boundResponsibilityError);assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.store.detail(f.cid).tasks.length,0);
  }finally{f.owner.close();}
});

test('multiple currently bound owned roots are rejected without guessing, including explicit choice',()=>{
  const f=fixture();try{const other={...f.root,id:randomUUID(),taskId:undefined};f.owner.db.prepare('INSERT INTO cc_obligations VALUES(?,?,?)').run(other.id,f.cid,JSON.stringify(other));
    f.owner.db.prepare('INSERT INTO cc_obligation_sources VALUES(?,?)').run(f.root.currentSourceId,other.id);
    noWrites(f,()=>f.review(),boundResponsibilityError);noWrites(f,()=>f.review({obligationId:f.root.id}),boundResponsibilityError);noWrites(f,()=>f.deliver(),boundResponsibilityError);
  }finally{f.owner.close();}
});

for(const [label,mutate] of [
  ['missing persisted binding',(f:ReturnType<typeof fixture>)=>{f.owner.db.prepare('DELETE FROM cc_obligation_sources WHERE source_id=? AND obligation_id=?').run(f.root.currentSourceId,f.root.id);} ],
  ['old current source',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_obligations',f.root.id,o=>{o.currentSourceId=f.sourceId;})],
  ['different owner',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_obligations',f.root.id,o=>{o.owner={...f.child.owner};})],
  ['stale root generation',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_obligations',f.root.id,o=>{o.owner.generation++;})],
  ['cancelled root',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_obligations',f.root.id,o=>{o.state='cancelled';})],
] as const)test('bound lookup rejects '+label+' without writes',()=>{const f=fixture();try{mutate(f);noWrites(f,()=>f.review(),boundResponsibilityError);noWrites(f,()=>f.deliver(),boundResponsibilityError);}finally{f.owner.close();}});

for(const [label,mutate] of [
  ['withdrawn source',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_sources',f.root.currentSourceId,o=>{o.withdrawnAt=new Date().toISOString();})],
  ['revoked task authority',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_ordinary_tasks',f.root.taskId!,o=>{o.status='blocked';})],
  ['cancelled execution',(f:ReturnType<typeof fixture>)=>change(f.owner,'cc_invocations',f.reviewer,o=>{o.cancelRevision=1;})],
  ['retired member generation',(f:ReturnType<typeof fixture>)=>{f.store.roomMembers.sync(f.cid,['claude']);f.store.roomMembers.sync(f.cid,['codex','claude']);}],
] as const)test('existing actor/authorization rejects '+label+' without writes',()=>{const f=fixture();try{mutate(f);noWrites(f,()=>f.review());noWrites(f,()=>f.deliver());}finally{f.owner.close();}});

test('report identity, latest revision, explicit conclusion and prior acceptance remain mandatory',()=>{
  const f=fixture();try{for(const extra of [{childId:f.root.id},{reportRevision:2},{reviewedOutcome:'passed'},{reviewedOutcome:undefined},{decision:'other'},{reason:''}])noWrites(f,()=>f.review(extra));
    noWrites(f,()=>f.deliver());change(f.owner,'cc_obligations',f.child.id,o=>{delete o.responsibilityReferencePolicy;});
    noWrites(f,()=>f.review(),safeToolDiagnostic('report_unavailable').message);
  }finally{f.owner.close();}
});
test('accepting a failure report cannot deliver an original required pass',()=>{const f=fixture({requiredOutcome:true});try{f.review();noWrites(f,()=>f.deliver());}finally{f.owner.close();}});

test('same-loop correction and repeated call IDs preserve idempotency without another execution',()=>{
  const f=fixture();try{noWrites(f,()=>f.review({obligationId:'mistyped'},'correct-in-same-loop'),boundResponsibilityError);const result=f.review({},'correct-in-same-loop'),before=snapshot(f.owner);
    assert.deepEqual(f.review({},'correct-in-same-loop'),result);assert.deepEqual(snapshot(f.owner),before);
    noWrites(f,()=>f.review({reason:'different'},'correct-in-same-loop'));
    const delivered=f.deliver({},'one-delivery'),after=snapshot(f.owner);assert.deepEqual(f.deliver({},'one-delivery'),delivered);assert.deepEqual(snapshot(f.owner),after);
    assert.equal(f.store.detail(f.cid).invocations.length,3);
  }finally{f.owner.close();}
});

test('legacy frozen sources keep explicit ID requirements and behavior across delegation and return',()=>{
  const f=fixture({legacy:true});try{assert.equal(f.root.responsibilityReferencePolicy,undefined);assert.equal(f.child.responsibilityReferencePolicy,undefined);assert.equal(f.store.contract(f.reviewer).responsibilityReferencePolicy,undefined);
    assert.doesNotMatch(f.store.input(f.reviewer)!.prompt,/优先省略 obligation_review_report 与 obligation_deliver/);noWrites(f,()=>f.review());f.review({obligationId:f.root.id});noWrites(f,()=>f.deliver());f.deliver({obligationId:f.root.id});
  }finally{f.owner.close();}
});

test('a genuine blocked legacy project root reopens on a new quoted project request and retains explicit-ID delivery',()=>{
  const workspace=mkdtempSync(join(tmpdir(),'bound-legacy-project-')),owner=new Store(':memory:');
  const store=new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  try{
    const cid=store.create({requestId:randomUUID(),title:'Upgrade project return',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
    const preview=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work',reviewMode:'project'});store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
    const sent=store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 修复项目并告知结果。'});assert('source' in sent);
    // Persist a source issued under the prior explicit-outcome policy, before its first admission.
    change(owner,'cc_sources',sent.source.id,o=>{delete o.responsibilityReferencePolicy;});
    const start=()=>{const run=store.admitNext()!.invocations[0]!;store.prepareInput(run.id);store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_legacy_project'}});return run.id;};
    const first=start(),root=(store.obligations.tool(first,'obligation_open',{goal:'修复项目并告知结果'},'open') as {obligation:Obligation}).obligation;
    assert.equal(root.responsibilityReferencePolicy,undefined);assert.equal(root.reportOutcomeReviewPolicy,'explicit-v1');
    store.recordEvidence(first,{kind:'process_exit',detail:{confirmed:true,code:1}});store.finish(first,'failed','原执行受阻。');
    assert.equal(store.obligations.list(cid).find(o=>o.id===root.id)!.state,'blocked');
    const message=store.detail(cid).messages.find(m=>m.author==='user'&&m.sourceId===root.originSourceId)!;
    const next=store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 继续修复原项目并向我交付。',replyTo:message.id});assert('source' in next);assert.equal(next.source.responsibilityReferencePolicy,'bound-v1');
    const resumed=start();assert.equal(store.contract(resumed).responsibilityReferencePolicy,'bound-v1');
    const current=store.obligations.list(cid).find(o=>o.id===root.id)!;assert.equal(current.state,'open');assert.equal(current.currentSourceId,next.source.id);assert.equal(current.responsibilityReferencePolicy,undefined);
    const before=snapshot(owner);let error:unknown;try{store.obligations.tool(resumed,'obligation_deliver',{summary:'已处理原项目。'},'omit');}catch(e){error=e;}
    assert.equal((error as Error).message,legacyResponsibilityReferenceError);assert.deepEqual(snapshot(owner),before);
    assert.equal(runtimeToolErrorText(store.contract(resumed) as unknown as RuntimeRequest,'obligation_deliver',error,'generic'),legacyResponsibilityReferenceError);
    const delivered=store.obligations.tool(resumed,'obligation_deliver',{obligationId:root.id,summary:'已处理原项目。'},'exact') as {obligation:Obligation};assert.equal(delivered.obligation.id,root.id);
    store.recordEvidence(resumed,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(resumed,'succeeded','已处理原项目。');
    assert.equal(store.obligations.list(cid).find(o=>o.id===root.id)!.state,'delivered');assert.equal(store.obligations.list(cid).length,1);
  }finally{owner.close();rmSync(workspace,{recursive:true,force:true});}
});

test('bound schema is final, object-compatible, and needs the full new frozen policy combination',()=>{
  const old={obligationPolicy:true,continuationPolicy:'durable-v1' as const,reportAcceptancePolicy:'owner-review-v1' as const,followupPolicy:'atomic-followup-v1' as const,toolPolicyVersion:'cross-action-v1',reportOutcomeReviewPolicy:'explicit-v1' as const};
  for(const extra of [{},{packageReplyReceipt:true as const},{finalTextPolicy:'registered-v1' as const},{finalTextPolicy:'registered-v1' as const,itemEvidenceField:'refs' as const}]){
    const original=obligationTools({...old,...extra}),current=obligationTools({...old,...extra,responsibilityReferencePolicy:'bound-v1'});
    for(const name of ['obligation_review_report','obligation_deliver']){const a=original.find(t=>t.name===name)!,b=current.find(t=>t.name===name)!;assert(a.inputSchema.required.includes('obligationId'));assert(!b.inputSchema.required.includes('obligationId'));assert.equal(b.inputSchema.type,'object');assert.equal('anyOf' in b.inputSchema,false);assert.equal(b.inputSchema.additionalProperties,false);assert.deepEqual(b.inputSchema.required,a.inputSchema.required.filter(x=>x!=='obligationId'));}
    assert.deepEqual(obligationTools({...old,...extra}),original);
  }
  assert.equal(supportsBoundResponsibility({...old,responsibilityReferencePolicy:'bound-v1'}),true);
  for(const absent of ['followupPolicy','reportAcceptancePolicy','reportOutcomeReviewPolicy','continuationPolicy','obligationPolicy','responsibilityReferencePolicy'])assert.equal(supportsBoundResponsibility({...old,responsibilityReferencePolicy:'bound-v1',[absent]:undefined}),false);
});

test('actual tool error transport exposes only the new bounded recovery message in the eligible scope',()=>{
  const f=fixture();try{const scope=f.store.contract(f.reviewer) as unknown as RuntimeRequest;let error:unknown;try{f.review({obligationId:'incorrect'});}catch(e){error=e;}
    for(const tool of ['obligation_review_report','obligation_deliver']){assert.equal(runtimeToolErrorText(scope,tool,error,'generic'),boundResponsibilityError);assert.equal(runtimeToolErrorText({...scope,responsibilityReferencePolicy:undefined},tool,error,'generic'),'generic');assert.equal(runtimeToolErrorText(scope,tool,new Error('/private/internal-detail'),'generic'),'generic');}
    assert.equal(runtimeToolErrorText(scope,'obligation_report',error,'generic'),'generic');
  }finally{f.owner.close();}
});
