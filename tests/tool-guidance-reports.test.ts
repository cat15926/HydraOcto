import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {safeToolDiagnostic,safeToolDiagnosticText} from '../server/collaboration/tool-diagnostics.js';
import {runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import type {RuntimeRequest} from '../shared/collaboration.js';
import type {Obligation} from '../shared/obligations.js';
import {boundResponsibilityError} from '../server/collaboration/obligations.js';

// Synthetic lifecycle evidence and in-memory databases. No CLI/model/project I/O.
function fixture({legacy=false,requiredOutcome=false}:{legacy?:boolean;requiredOutcome?:boolean}={}) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'R1 report guidance',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const patch=(table:string,id:string,change:(value:any)=>void)=>{
    assert.match(table,/^cc_[a-z_]+$/);
    const row=JSON.parse((owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}).value);
    change(row);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(row),id);
  };
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_R1'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮已结束。');};
  const tool=(id:string,name:string,args:Record<string,unknown>,callId=randomUUID())=>store.obligations.tool(id,name,args,callId) as any;
  const sent=store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 独立核对材料日期，并向我说明。'});
  if(legacy)patch('cc_sources',sent.source.id,s=>{delete s.toolGuidancePolicy;});
  const author=start();
  store.requestCollaboration(author,'delegate',{targets:['claude'],content:'核对实际日期与约定日期。',delivery:{goal:'核对并告知',version:'V1',acceptance:'报告依据和对象结论',...(requiredOutcome && {requiredOutcome:'passed'})}});
  const read=(id:string)=>store.obligations.list(cid).find(o=>o.id===id)!;
  const root=store.obligations.list(cid).find(o=>!o.parentId)!,child=store.obligations.list(cid).find(o=>o.parentId===root.id)!;
  finish(author);const peer=start();
  tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'日期存在差异。'});finish(peer);const reviewer=start();
  const list=()=>tool(reviewer,'obligation_list',{});
  const review=(extra:Record<string,unknown>={},callId=randomUUID())=>tool(reviewer,'obligation_review_report',{
    childId:child.id,reportRevision:1,decision:'accept',reason:'核对过实际日期和结论。',reviewedOutcome:'failed',...extra},callId);
  return {owner,store,cid,patch,start,finish,tool,read,sourceId:sent.source.id,author,peer,reviewer,root,child,list,review};
}
function snapshot(owner:Store) {
  return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(row=>{
    const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
  }));
}
function denied(f:ReturnType<typeof fixture>,work:()=>unknown,code?:string) {
  const before=snapshot(f.owner);assert.throws(work,(error:unknown)=>error instanceof AppError && (!code || error.code===code));assert.deepEqual(snapshot(f.owner),before);
}

test('R1 diagnostic codes render only fixed safe text and reject spoofed status or unknown failures',()=>{
  const error=safeToolDiagnostic('report_already_decided');
  assert.match(safeToolDiagnosticText(error)!,/已有固定验收决定/);
  error.message='/private/secret-path token=never-disclose';
  assert.equal(safeToolDiagnosticText(error),safeToolDiagnostic('report_already_decided').message);
  assert.equal(safeToolDiagnosticText(new AppError(500,'secret','report_already_decided')),undefined);
  assert.equal(safeToolDiagnosticText(new AppError(409,'secret','unknown_code')),undefined);
  assert.equal(safeToolDiagnosticText({status:409,code:'report_already_decided',message:'secret'}),undefined);
  assert.equal(safeToolDiagnosticText(new Error('secret')),undefined);
});

test('R1 report capabilities and actions follow the frozen source through delegation and return',()=>{
  const f=fixture();try{
    for(const id of [f.author,f.peer,f.reviewer])assert.equal(f.store.contract(id).toolGuidancePolicy,'capability-v1');
    assert.equal(f.read(f.root.id).toolGuidancePolicy,'capability-v1');assert.equal(f.read(f.child.id).toolGuidancePolicy,'capability-v1');
    const before=snapshot(f.owner),view=f.list();assert.deepEqual(snapshot(f.owner),before);
    assert.deepEqual(view.receipts[0].allowedDecisions,['accept','supplement','rework']);
    assert.equal(view.receipts[0].decisionLocked,false);assert.equal(view.receipts[0].projectReview,false);
    assert.equal(view.capabilities.mayRequestProjectReview,false);assert.equal(view.capabilities.mayReviewReport,true);
    assert.equal(view.capabilities.projectionOnly,true);assert.equal(view.capabilities.authorityRecheckedOnCall,true);
  }finally{f.owner.close();}
});

test('R1 accepted report is locked with a concrete same-loop diagnostic, never reopened',()=>{
  const f=fixture();try{f.review();const view=f.list().receipts[0];
    assert.equal(view.decisionLocked,true);assert.deepEqual(view.allowedDecisions,[]);assert.equal(view.unavailableReason,'report_already_decided');
    denied(f,()=>f.review({decision:'supplement'}),'report_already_decided');
    assert.equal(f.read(f.child.id).reportReceipts!.length,1);assert.equal(f.read(f.child.id).state,'delivered');
  }finally{f.owner.close();}
});

test('R1 wrong or missing report revision is rejected without changing the original receipt',()=>{
  const f=fixture();try{for(const reportRevision of [undefined,0,2,'1',null])denied(f,()=>f.review({reportRevision}),'report_revision_stale');f.review();}
  finally{f.owner.close();}
});

test('R1 missing, foreign and unrelated child IDs produce the same non-disclosing result',()=>{
  const f=fixture();try{
    const other=f.store.create({requestId:randomUUID(),title:'Private other context',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
    const foreign={...f.child,id:randomUUID(),conversationId:other,report:{...f.read(f.child.id).report!,summary:'DO_NOT_DISCLOSE'}};
    f.owner.db.prepare('INSERT INTO cc_obligations VALUES(?,?,?)').run(foreign.id,other,JSON.stringify(foreign));
    for(const childId of [randomUUID(),foreign.id,f.root.id])denied(f,()=>f.review({childId}),'report_unavailable');
    assert.doesNotMatch(JSON.stringify(f.list()),/DO_NOT_DISCLOSE/);
  }finally{f.owner.close();}
});

test('R1 a stale projection cannot authorize an action after the root starts waiting',()=>{
  const f=fixture();try{assert(f.list().receipts[0].allowedDecisions.includes('accept'));
    f.patch('cc_obligations',f.root.id,o=>{o.state='waiting';});
    const current=f.list().receipts[0];assert.deepEqual(current.allowedDecisions,[]);assert.equal(current.unavailableReason,'report_review_unavailable');
    denied(f,()=>f.review(),'report_review_unavailable');
  }finally{f.owner.close();}
});

test('R1 original child source withdrawal removes available actions without leaking the cause',()=>{
  const f=fixture();try{f.patch('cc_sources',f.child.originSourceId,s=>{s.withdrawnAt=new Date().toISOString();});
    assert.deepEqual(f.list().receipts[0].allowedDecisions,[]);denied(f,()=>f.review(),'report_unavailable');
  }finally{f.owner.close();}
});

test('R1 retired peer instance cannot be targeted by an old report action',()=>{
  const f=fixture();try{f.store.roomMembers.sync(f.cid,['codex']);f.store.roomMembers.sync(f.cid,['codex','claude']);
    assert.deepEqual(f.list().receipts[0].allowedDecisions,[]);denied(f,()=>f.review(),'report_unavailable');
  }finally{f.owner.close();}
});

test('R1 unavailable project authority permits historical acceptance but not new project work',()=>{
  const f=fixture();try{
    // Synthetic missing-authority fault: a report marked as project work lacks an
    // original project grant. No filesystem scan or native process is performed.
    f.patch('cc_obligations',f.child.id,o=>{o.projectReview=true;});
    const receipt=f.list().receipts[0];assert.equal(receipt.projectReview,true);assert.deepEqual(receipt.allowedDecisions,['accept']);
    assert.equal(receipt.decisionUnavailableReasons.supplement,'project_review_authority_changed');
    denied(f,()=>f.review({decision:'supplement'}),'project_review_authority_changed');
    denied(f,()=>f.review({decision:'rework'}),'project_review_authority_changed');
    f.review();assert.equal(f.read(f.child.id).state,'delivered');
    denied(f,()=>f.tool(f.reviewer,'obligation_deliver',{summary:'任务成功。'}),'report_subject_not_passed');
  }finally{f.owner.close();}
});

test('R1 unaccepted normal report can still request supplement and preserves both report editions',()=>{
  const f=fixture();try{f.review({decision:'supplement',reason:'补充日期来源。'});f.finish(f.reviewer);
    const next=f.start();f.tool(next,'obligation_report',{obligationId:f.child.id,version:'V1',outcome:'failed',summary:'补充实际日期来源。'});f.finish(next);
    const owner=f.start(),view=f.tool(owner,'obligation_list',{});assert.equal(view.receipts[0].reportRevision,2);assert.deepEqual(view.receipts[0].allowedDecisions,['accept','supplement','rework']);
    assert.equal(f.read(f.child.id).reportReceipts![0]!.decision!.kind,'supplement');
    assert.equal(f.read(f.child.id).reportReceipts!.length,2);assert.equal(f.read(f.child.id).id,f.child.id);
  }finally{f.owner.close();}
});

test('R1 required passed outcome retains its delivery gate after accepting an effective failure report',()=>{
  const f=fixture({requiredOutcome:true});try{f.review();denied(f,()=>f.tool(f.reviewer,'obligation_deliver',{summary:'修复完成。'}),'report_subject_not_passed');}
  finally{f.owner.close();}
});

test('R1 old frozen source retains original response shape and errors across delegation/return',()=>{
  const f=fixture({legacy:true});try{
    for(const id of [f.author,f.peer,f.reviewer])assert.equal(f.store.contract(id).toolGuidancePolicy,undefined);
    assert.equal(f.read(f.root.id).toolGuidancePolicy,undefined);assert.equal(f.read(f.child.id).toolGuidancePolicy,undefined);
    const view=f.list();assert.equal('capabilities' in view,false);assert.equal('allowedDecisions' in view.receipts[0],false);
    f.review();denied(f,()=>f.review({decision:'supplement'}),'obligation_conflict');
    assert.equal(f.store.detail(f.cid).sources.some(s=>s.toolGuidancePolicy),false);
  }finally{f.owner.close();}
});

test('R1 old child-policy mismatch retains the exact legacy bound-reference error',()=>{
  const f=fixture({legacy:true});try{
    f.patch('cc_obligations',f.child.id,o=>{delete o.responsibilityReferencePolicy;});
    const before=snapshot(f.owner);assert.throws(()=>f.review(),{message:boundResponsibilityError});assert.deepEqual(snapshot(f.owner),before);
  }finally{f.owner.close();}
});

test('R1 read-only project report return can supplement through its original granted scope',async()=>{
  const workspace=mkdtempSync(join(tmpdir(),'r1-project-scope-')),owner=new Store(':memory:');
  const store=new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  try{
    writeFileSync(join(workspace,'f.txt'),'v2');
    const version=createHash('sha256').update(Buffer.from('Ff.txt\0')).update(createHash('sha256').update('v2').digest()).digest('hex');
    const cid=store.create({requestId:randomUUID(),title:'R1 project report',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
    const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_R1_project'}});return run.id;};
    const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮结束。');};
    const tool=(id:string,name:string,args:Record<string,unknown>)=>store.obligations.tool(id,name,args,randomUUID()) as any;
    const preview=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work',reviewMode:'project'});
    store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
    store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 修改文件并请同伴评审。'});const author=start(),argv=['npm','test'];
    store.recordEvidence(author,{kind:'tool',detail:{origin:'project_author_test',name:'project_npm_test',state:'tested',treeExited:true,snapshotSha256:version,argv,exitCode:0}});
    const delegated=store.requestCollaboration(author,'project-delegate',{targets:['claude'],content:'独立读取 f.txt 并检查。',projectReview:{paths:['f.txt']},delivery:{goal:'完成项目核对',acceptance:'实际文件和测试结果',version}});
    finish(author);const peer=start();
    await store.projectReviews.read(peer,{path:'f.txt'},'read-original',new AbortController().signal);
    store.recordEvidence(peer,{kind:'tool',detail:{origin:'project_review',name:'project_review_test',state:'tested',treeExited:true,snapshotSha256:version,argv,exitCode:1}});
    tool(peer,'obligation_report',{obligationId:delegated.childId,version,outcome:'failed',summary:'检查未通过。'});finish(peer);
    const reviewer=start(),contract=store.contract(reviewer),view=tool(reviewer,'obligation_list',{});
    assert.equal(contract.projectWork,undefined);assert.equal(view.capabilities.mayRequestProjectReview,false);
    assert.deepEqual(view.receipts[0].allowedDecisions,['accept','supplement','rework']);
    assert.equal(view.receipts[0].projectReview,true);
    tool(reviewer,'obligation_review_report',{childId:delegated.childId,reportRevision:1,decision:'supplement',reason:'补充证据说明。'});
    finish(reviewer);const resumed=start();
    assert.deepEqual(store.contract(resumed).projectReview,store.contract(peer).projectReview);
    assert.equal(store.contract(resumed).projectWork,undefined);
    assert.equal(store.obligations.list(cid).filter(o=>o.parentId).length,1);
    assert.equal(store.obligations.list(cid).find(o=>o.id===delegated.childId)!.reportReceipts![0]!.decision!.kind,'supplement');
  }finally{owner.close();rmSync(workspace,{recursive:true,force:true});}
});

test('R1 runtime diagnostic rollout does not disclose new codes to an old frozen runtime',()=>{
  const f=fixture();try{
    const request=f.store.contract(f.reviewer) as unknown as RuntimeRequest,error=safeToolDiagnostic('report_already_decided');
    assert.match(runtimeToolErrorText(request,'obligation_review_report',error,'generic'),/已有固定验收决定/);
    assert.equal(runtimeToolErrorText({...request,toolGuidancePolicy:undefined},'obligation_review_report',error,'generic'),'generic');
    assert.equal(runtimeToolErrorText(request,'obligation_review_report',new AppError(409,'/secret/path','unknown_code'),'generic'),'generic');
  }finally{f.owner.close();}
});
