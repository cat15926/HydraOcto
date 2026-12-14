import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { Obligation } from '../shared/obligations.js';

// Synthetic domain lifecycle evidence only; no CLI, model, or external writes.
function fixture(atomic=true) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:atomic});
  const cid=store.create({requestId:randomUUID(),title:'Report correction',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_report_correction'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮已结束。');};
  const tool=(id:string,name:string,args:Record<string,unknown>,callId=randomUUID())=>(store.obligations.tool(id,name,args,callId) as {obligation:Obligation}).obligation;
  const read=(id:string)=>store.obligations.list(cid).find(o=>o.id===id)!;
  store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 核对材料，向我如实报告。'});
  const author=start(),rootId=atomic?undefined:tool(author,'obligation_open',{goal:'核对并报告'}).id;
  store.requestCollaboration(author,'delegate',{targets:['claude'],content:'核对材料。',delivery:{...(rootId?{obligationId:rootId}:{goal:'核对并报告'}),version:'V1',acceptance:'有依据的核对结论'}});
  const root=store.obligations.list(cid).find(o=>!o.parentId)!,child=store.obligations.list(cid).find(o=>o.parentId===root.id)!;
  finish(author);const peer=start();
  const args=(outcome='passed',summary='存在一处不符，需更正结论。')=>({obligationId:child.id,version:'V1',outcome,summary});
  const report=(outcome='passed',callId=randomUUID())=>tool(peer,'obligation_report',args(outcome),callId);
  const review=(id:string,revision:number,decision='accept',reviewedOutcome?:NonNullable<Obligation['report']>['outcome'])=>tool(id,'obligation_review_report',{
    obligationId:root.id,childId:child.id,reportRevision:revision,decision,reason:'核对结构化结论与依据。',
    ...(atomic && reviewedOutcome !== undefined ? {reviewedOutcome} : {})});
  return {owner,store,cid,start,finish,tool,read,author,peer,root,child,args,report,review};
}

function snapshot(owner:Store) {
  return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(row=>{
    const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);
    return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
  }));
}

test('25-B same-execution correction preserves the first payload and returns only the latest edition for exact owner review',()=>{
  const f=fixture();
  try {
    const first=structuredClone(f.report().report!);
    assert.equal(first.submissionRevision,1);
    const corrected=f.report('failed');assert.equal(corrected.report!.submissionRevision,2);
    assert.deepEqual(corrected.reportSubmissions,[first,corrected.report]);
    assert.deepEqual(corrected.reportSubmissions![0],first);
    assert.equal(corrected.reportReceipts,undefined);
    assert.equal(f.store.detail(f.cid).sources.filter(s=>s.kind==='job_result').length,0);
    f.finish(f.peer);f.store.obligations.reconcile();f.store.obligations.reconcile();
    const returned=f.read(f.child.id);
    assert.equal(returned.reportReceipts!.length,1);
    assert.equal(returned.reportReceipts![0]!.reportRevision,2);
    assert.equal(returned.reportReceipts![0]!.report.outcome,'failed');
    assert.deepEqual(returned.reportSubmissions![0],first);
    assert.equal(f.store.detail(f.cid).sources.filter(s=>s.kind==='job_result').length,1);
    const resumed=f.start();assert.throws(()=>f.review(resumed,1,'accept','failed'));
    f.review(resumed,2,'accept','failed');assert.equal(f.read(f.child.id).state,'delivered');
    assert.equal(f.read(f.child.id).reportReceipts![0]!.decision!.kind,'accept');
  } finally {f.owner.close();}
});

test('25-B correction call IDs remain idempotent and different payload replay cannot overwrite history',()=>{
  const f=fixture();
  try {
    f.report('passed','first');const corrected=f.report('failed','correct');
    const before=snapshot(f.owner);
    assert.deepEqual(f.report('failed','correct'),corrected);
    assert.throws(()=>f.report('blocked','correct'));
    assert.deepEqual(snapshot(f.owner),before);
    assert.equal(f.read(f.child.id).reportSubmissions!.length,2);
  } finally {f.owner.close();}
});

test('25-B returned reports cannot be corrected in place; owner supplement starts the next globally numbered submission',()=>{
  const f=fixture();
  try {
    f.report();f.report('failed');f.finish(f.peer);
    const returned=structuredClone(f.read(f.child.id));
    assert.throws(()=>f.report('blocked'));assert.deepEqual(f.read(f.child.id),returned);
    const resumed=f.start();f.review(resumed,2,'supplement');f.finish(resumed);
    const peer=f.start();
    assert.notEqual(peer,f.peer);
    const next=f.tool(peer,'obligation_report',f.args('failed','补充后的完整依据。'));
    assert.equal(next.report!.submissionRevision,3);
    assert.deepEqual(next.reportSubmissions!.slice(0,2),returned.reportSubmissions);
    f.finish(peer);
    assert.deepEqual(f.read(f.child.id).reportReceipts!.map(r=>r.reportRevision),[2,3]);
    const finalOwner=f.start();assert.throws(()=>f.review(finalOwner,2,'accept','failed'));f.review(finalOwner,3,'accept','failed');
    assert.equal(f.read(f.child.id).state,'delivered');
  } finally {f.owner.close();}
});

test('25-B legacy report contracts still reject same-execution correction without adding new history fields',()=>{
  const f=fixture(false);
  try {
    f.report();const before=snapshot(f.owner);
    assert.throws(()=>f.report('failed'));assert.deepEqual(snapshot(f.owner),before);
    assert.equal(f.read(f.child.id).report!.submissionRevision,undefined);
    assert.equal(f.read(f.child.id).reportSubmissions,undefined);
    f.finish(f.peer);assert.equal(f.read(f.child.id).reportReceipts![0]!.reportRevision,1);
  } finally {f.owner.close();}
});

for(const invalid of ['version','evidence','source','member','wrong_actor'] as const) test('25-B invalid '+invalid+' correction preserves every stored table',()=>{
  const f=fixture();
  try {
    f.report();let actor=f.peer;const args:Record<string,unknown>=f.args('failed');
    if(invalid==='version')args.version='V2';
    if(invalid==='evidence')args.evidenceId='not-this-execution';
    if(invalid==='source'){
      const source=f.store.detail(f.cid).sources.find(s=>s.id===f.child.currentSourceId)!;
      f.store.cooperation.withdraw(source.id,{requestId:randomUUID(),expectedRevision:source.revision});
    }
    if(invalid==='member'){f.store.roomMembers.sync(f.cid,['codex']);f.store.roomMembers.sync(f.cid,['codex','claude']);}
    if(invalid==='wrong_actor')actor=f.author;
    const before=snapshot(f.owner);
    assert.throws(()=>f.tool(actor,'obligation_report',args));
    assert.deepEqual(snapshot(f.owner),before);
    assert.equal(f.read(f.child.id).reportSubmissions!.length,1);
  } finally {f.owner.close();}
});

test('25-B an execution can submit at most eight report editions and exhausting that limit preserves the last valid report',()=>{
  const f=fixture();
  try {
    for(let revision=1;revision<=8;revision++)assert.equal(f.report(revision===1?'passed':'failed','edition-'+revision).report!.submissionRevision,revision);
    const before=snapshot(f.owner);
    assert.throws(()=>f.report('blocked','edition-9'),/8/);
    f.report('failed','edition-8');assert.deepEqual(snapshot(f.owner),before);
    f.finish(f.peer);const returned=f.read(f.child.id);
    assert.equal(returned.reportSubmissions!.length,8);assert.equal(returned.reportReceipts![0]!.reportRevision,8);
  } finally {f.owner.close();}
});
