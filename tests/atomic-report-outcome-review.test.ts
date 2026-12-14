import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {obligationTools} from '../server/collaboration/obligation-tools.js';
import {runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import type {RuntimeRequest} from '../shared/collaboration.js';
import type {Obligation} from '../shared/obligations.js';

// Synthetic domain evidence only. No model, CLI, source editing, or production database.
function fixture({legacy=false,requiredOutcome=false}:{legacy?:boolean;requiredOutcome?:boolean}={}) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'Explicit object outcome',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.prepareInput(run.id);store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_explicit_outcome'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮工作已结束。');};
  const tool=(id:string,name:string,args:Record<string,unknown>,callId=randomUUID())=>(store.obligations.tool(id,name,args,callId) as {obligation:Obligation}).obligation;
  const read=(id:string)=>store.obligations.list(cid).find(o=>o.id===id)!;
  const sent=store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 独立核对两份材料的日期，向我如实报告。'});
  if(legacy){const source={...sent.source};delete source.reportOutcomeReviewPolicy;owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),source.id);}
  const author=start();store.requestCollaboration(author,'delegate',{targets:['claude'],content:'核对材料日期是否符合约定，并报告依据。',delivery:{goal:requiredOutcome?'修复差异并验证通过':'核对材料并如实告知',version:'V1',acceptance:'给出实际日期、约定日期和核对结论',...(requiredOutcome&&{requiredOutcome:'passed'})}});
  const root=store.obligations.list(cid).find(o=>!o.parentId)!,child=store.obligations.list(cid).find(o=>o.parentId===root.id)!;
  finish(author);const peer=start();
  const report=(id=peer,outcome='failed',summary='实际日期与约定日期不相符。')=>tool(id,'obligation_report',{obligationId:child.id,version:'V1',outcome,summary});
  const review=(id:string,extra:Record<string,unknown>={},callId=randomUUID())=>tool(id,'obligation_review_report',{obligationId:root.id,childId:child.id,reportRevision:read(child.id).reportReceipts!.at(-1)!.reportRevision,decision:'accept',reason:'核对对象结论与报告依据。',...extra},callId);
  return {owner,store,cid,start,finish,tool,read,author,peer,root,child,report,review};
}
function snapshot(owner:Store){return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(r=>{const name=String(r.name);assert.match(name,/^cc_[a-z_]+$/);return [name,owner.db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()];}));}

test('new report acceptance requires explicit object outcome and rejects missing/mismatched values without writes',()=>{
  const f=fixture();try{
    assert.equal(f.root.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(f.child.reportOutcomeReviewPolicy,'explicit-v1');
    f.report();f.finish(f.peer);const reviewer=f.start(),before=snapshot(f.owner),original=structuredClone(f.read(f.child.id).report);
    for(const extra of [{},{reviewedOutcome:'passed'},{reviewedOutcome:'complete'},{reviewedOutcome:null},{reviewedOutcome:['failed']}]){assert.throws(()=>f.review(reviewer,extra),/reviewedOutcome/);assert.deepEqual(snapshot(f.owner),before);}
    const accepted=f.review(reviewer,{reviewedOutcome:'failed'},'same-loop-corrected');
    assert.equal(accepted.state,'delivered');assert.equal(accepted.reportReceipts!.at(-1)!.decision!.reviewedOutcome,'failed');assert.deepEqual(accepted.report,original);
    assert.equal(f.read(f.root.id).state,'open');
    f.tool(reviewer,'obligation_deliver',{obligationId:f.root.id,summary:'核对已完成，材料存在日期差异。'});f.finish(reviewer);
    assert.equal(f.read(f.root.id).state,'delivered');
    assert.deepEqual(f.store.detail(f.cid).invocations.map(i=>i.memberId),['codex','claude','codex']);
  }finally{f.owner.close();}
});

test('a failed request can be corrected in the same loop without another invocation or duplicate decision',()=>{
  const f=fixture();try{
    f.report();f.finish(f.peer);const reviewer=f.start();
    assert.throws(()=>f.review(reviewer,{reviewedOutcome:'passed'},'retry-same-call'),/supplement/);
    const result=f.review(reviewer,{reviewedOutcome:'failed'},'retry-same-call'),after=snapshot(f.owner);
    assert.deepEqual(f.review(reviewer,{reviewedOutcome:'failed'},'retry-same-call'),result);assert.deepEqual(snapshot(f.owner),after);
    assert.throws(()=>f.review(reviewer,{reviewedOutcome:'passed'},'retry-same-call'));
    assert.equal(f.read(f.child.id).reportReceipts!.length,1);
  }finally{f.owner.close();}
});

test('incorrect report outcome is supplemented on the same child and old reports/decisions remain intact',()=>{
  const f=fixture();try{
    f.report(f.peer,'passed','已发现对象不符合约定。');f.finish(f.peer);const reviewer=f.start();
    const first=structuredClone(f.read(f.child.id).reportReceipts![0]);
    assert.throws(()=>f.review(reviewer,{reviewedOutcome:'failed'}),/同一 childId.*supplement/);
    f.review(reviewer,{decision:'supplement',reason:'报告正文指出对象有缺陷，请更正对象结论，不必重做已完成的核对。'});f.finish(reviewer);
    const peer=f.start();f.report(peer,'failed','对象不符合约定；更正结构化结论，保留原核对依据。');f.finish(peer);
    const next=f.start();assert.equal(f.read(f.child.id).reportReceipts!.length,2);
    assert.throws(()=>f.review(next,{reportRevision:first.reportRevision,reviewedOutcome:'failed'}),/当前送达/);
    f.review(next,{reviewedOutcome:'failed'});
    const child=f.read(f.child.id);assert.equal(child.id,f.child.id);assert.equal(child.parentId,f.root.id);
    assert.deepEqual(child.reportReceipts![0]!.report,first.report);assert.equal(child.reportReceipts![0]!.decision!.kind,'supplement');
    assert.equal(child.reportReceipts![1]!.decision!.reviewedOutcome,'failed');assert.equal(child.reportSubmissions!.length,2);
    assert.equal(f.store.detail(f.cid).obligations!.length,2);
  }finally{f.owner.close();}
});

test('accepting an evidenced failure does not relax an original required pass',()=>{
  const f=fixture({requiredOutcome:true});try{f.report();f.finish(f.peer);const reviewer=f.start();f.review(reviewer,{reviewedOutcome:'failed'});
    const before=snapshot(f.owner);assert.throws(()=>f.tool(reviewer,'obligation_deliver',{obligationId:f.root.id,summary:'已完成修复。'}),/子委托未通过/);assert.deepEqual(snapshot(f.owner),before);
  }finally{f.owner.close();}
});

for(const outcome of ['passed','blocked'])test('explicit '+outcome+' object assessment is retained separately from report acceptance',()=>{
  const f=fixture();try{f.report(f.peer,outcome,outcome==='passed'?'对象符合约定。':'缺少必要原件，当前无法验证对象。');f.finish(f.peer);const reviewer=f.start();
    f.review(reviewer,{reviewedOutcome:outcome});const receipt=f.read(f.child.id).reportReceipts![0]!;
    assert.equal(receipt.report.outcome,outcome);assert.equal(receipt.decision!.kind,'accept');assert.equal(receipt.decision!.reviewedOutcome,outcome);
  }finally{f.owner.close();}
});

test('the exact native loop receives actionable outcome errors while unrelated internal errors remain hidden',()=>{
  const f=fixture();try{f.report();f.finish(f.peer);const reviewer=f.start();
    const scope=f.store.contract(reviewer) as unknown as RuntimeRequest;
    for(const extra of [{},{reviewedOutcome:'passed'},{reviewedOutcome:17}]){
      let error:unknown;try{f.review(reviewer,extra);}catch(e){error=e;}
      assert(error);assert.match(runtimeToolErrorText(scope,'obligation_review_report',error,'generic'),/reviewedOutcome/);
    }
    assert.equal(runtimeToolErrorText(scope,'obligation_review_report',new Error('/private/credential-path'),'generic'),'generic');
  }finally{f.owner.close();}
});

test('old frozen atomic sources inherit their old schema through delegation and return; no new mandatory value',()=>{
  const f=fixture({legacy:true});try{
    assert.equal(f.store.contract(f.author).followupPolicy,'atomic-followup-v1');
    assert.equal(f.store.contract(f.author).reportOutcomeReviewPolicy,undefined);assert.equal(f.root.reportOutcomeReviewPolicy,undefined);assert.equal(f.child.reportOutcomeReviewPolicy,undefined);
    assert.equal(f.store.contract(f.peer).reportOutcomeReviewPolicy,undefined);
    f.report();f.finish(f.peer);const reviewer=f.start();assert.equal(f.store.contract(reviewer).reportOutcomeReviewPolicy,undefined);
    f.review(reviewer);assert.equal(f.read(f.child.id).state,'delivered');assert.equal(f.read(f.child.id).reportReceipts![0]!.decision!.reviewedOutcome,undefined);
    assert(f.store.detail(f.cid).sources.every(s=>s.reportOutcomeReviewPolicy===undefined));
  }finally{f.owner.close();}
});

test('new tool schema stays an object, adds conditional accept guidance, and leaves old tool schema unchanged',()=>{
  const old={obligationPolicy:true,continuationPolicy:'durable-v1' as const,reportAcceptancePolicy:'owner-review-v1' as const,followupPolicy:'atomic-followup-v1' as const,toolPolicyVersion:'cross-action-v1'},current={...old,reportOutcomeReviewPolicy:'explicit-v1' as const};
  const get=(scope:typeof old)=>obligationTools(scope).find(t=>t.name==='obligation_review_report')!;
  const before=JSON.stringify(get(old)),schema=get(current).inputSchema;
  assert.equal(schema.type,'object');assert.equal('anyOf' in schema,false);assert.equal(schema.additionalProperties,false);
  assert.match(JSON.stringify(schema.properties.reviewedOutcome),/Required when decision=accept/);
  assert.equal(schema.required.includes('reviewedOutcome'),false,'Supplement/rework do not require claiming an object conclusion');
  assert.equal('reviewedOutcome' in get(old).inputSchema.properties,false);assert.equal(JSON.stringify(get(old)),before);
});

test('actual new input separates execution, report acceptance, object conclusion, and inference; legacy does not change',()=>{
  for(const legacy of [false,true]){const f=fixture({legacy});try{
    const text=f.store.input(f.peer)!.prompt;
    if(legacy)assert.doesNotMatch(text,/分别判断三个维度/);
    else{assert.match(text,/分别判断三个维度/);assert.match(text,/对象 failed、报告可接受、核对任务完成/);assert.match(text,/reviewedOutcome/);assert.match(text,/未经查看或验证的原因须注明推测/);}
  }finally{f.owner.close();}}
});

test('human final acceptance retains the existing request fields without reviewedOutcome',async()=>{
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  try{
    const cid=store.create({requestId:randomUUID(),title:'Human approval',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
    store.send(cid,{requestId:randomUUID(),content:'@Codex 起草说明，最终结果必须由我亲自验收确认。'});const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic'}});
    const opened=(store.obligations.tool(run.id,'obligation_open',{goal:'起草说明并请用户验收',acceptance:'user'},'open') as {obligation:Obligation}).obligation;
    store.obligations.tool(run.id,'obligation_deliver',{obligationId:opened.id,summary:'请确认这份说明。'},'deliver');store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded','请确认这份说明。');
    const current=store.obligations.list(cid).find(o=>o.id===opened.id)!;assert.equal(current.state,'awaiting_acceptance');
    const result=await store.obligations.decide(cid,current.id,{requestId:randomUUID(),expectedRevision:current.revision,decision:'accept'});assert.equal(result.obligation.state,'delivered');
  }finally{owner.close();}
});
