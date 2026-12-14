import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {tsImport} from 'tsx/esm/api';
import {validateFailedProjectDisposition,validateRelay} from './verify-atomic-followup-project-final.mjs';

const [{Store},{CollaborationStore}]=await Promise.all([
  tsImport('../server/store.ts',import.meta.url),tsImport('../server/collaboration/store.ts',import.meta.url),
]);

// Actual domain transitions with explicitly synthetic native receipts. No model,
// CLI, VM, service, real account or existing database is accessed.
async function fixture(disposition='waiting',waitPolicy='explicit-v2') {
  const workspace=await mkdtemp(join(tmpdir(),'hydra-failed-disposition-'));
  const content='export const orders = [1, 2, 10];\n';await writeFile(join(workspace,'orders.mjs'),content);
  const hash=createHash('sha256').update(content).digest('hex');
  const version=createHash('sha256').update(Buffer.from('Forders.mjs\0')).update(Buffer.from(hash,'hex')).digest('hex');
  const db=new Store(':memory:'),store=new CollaborationStore(db,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  const calls=[];
  try {
    const cid=store.create({requestId:randomUUID(),title:'Synthetic failed repair disposition',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation.id;
    const preview=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work',reviewMode:'project'});
    store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
    const start=()=>{
      const run=store.admitNext().invocations[0];store.prepareInput(run.id);store.startInvocation(run.id);
      store.recordEvidence(run.id,{kind:'session',detail:{nativeSessionId:store.invocation(run.id).sessionPlan?.nativeSessionId??'synthetic-'+randomUUID(),source:'offline_domain_fixture'}});
      store.recordEvidence(run.id,{kind:'accepted',detail:{source:'offline_domain_fixture'}});return run.id;
    };
    const finish=id=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0,source:'offline_domain_fixture'}});store.finish(id,'succeeded','排序检查有依据，但审批缺失，原目标未完成；等待实际签发后重新验证。');};
    const tool=(id,name,args)=>{
      const call={invocationId:id,name,args:structuredClone(args),callId:randomUUID(),at:new Date().toISOString()};calls.push(call);
      call.result=structuredClone(store.obligations.tool(id,name,args,call.callId));return call.result;
    };
    store.projects.submit(cid,{requestId:randomUUID(),content:'@Claude Code 修复排序并请 Codex 独立验证，审批缺失时不能声称通过。'});
    if(waitPolicy==='explicit-v1') {
      const source=store.detail(cid).sources.at(-1);source.waitPresentationPolicy=waitPolicy;
      db.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),source.id);
    }
    const author=start();store.recordEvidence(author,{kind:'tool',detail:{origin:'project_author_test',name:'project_npm_test',state:'tested',treeExited:true,snapshotSha256:version,argv:['npm','test'],exitCode:1,source:'offline_domain_fixture'}});
    store.requestCollaboration(author,'offline-delegate',{targets:['codex'],content:'先初查，随后补充审批依据。',projectReview:{paths:['orders.mjs']},delivery:{goal:'修复排序并验证通过',version,acceptance:'独立读取和测试同一快照'}});
    const [root,child]=store.obligations.list(cid);finish(author);
    const report=async()=>{
      const id=start();await store.projectReviews.read(id,{path:'orders.mjs'},randomUUID(),new AbortController().signal);
      store.recordEvidence(id,{kind:'tool',detail:{origin:'project_review',name:'project_review_test',state:'tested',treeExited:true,snapshotSha256:version,argv:['npm','test'],exitCode:1,source:'offline_domain_fixture'}});
      tool(id,'obligation_report',{obligationId:child.id,version,outcome:'failed',summary:'实际审批依据未满足，原测试失败。'});finish(id);
    };
    await report();let returned=start();tool(returned,'obligation_review_report',{childId:child.id,reportRevision:1,decision:'supplement',reason:'补充实际签发依据。'});finish(returned);
    await report();returned=start();tool(returned,'obligation_review_report',{childId:child.id,reportRevision:2,decision:'accept',reviewedOutcome:'failed',reason:'报告完整，原目标仍未满足。'});
    if(disposition==='waiting')tool(returned,'obligation_wait',{kind:'event',condition:'独立业务签发已取得',deadline:new Date(Date.now()+60_000).toISOString(),
      ...(['explicit-v1','explicit-v2'].includes(store.contract(returned).waitPresentationPolicy)&&{plan:{currentStatus:'排序已修复，审批未签发，原测试仍失败。',
        resumeAction:'读取最新签发材料，重新运行原测试，并向用户如实汇报。',deadlineBasis:'member_checkpoint',deadlineReason:'合成验收一分钟检查点，不是用户业务期限。'}})});
    finish(returned);
    if(disposition==='blocked')finish(start()); // Existing one reminder, then a recorded blocked reason.
    const detail=store.detail(cid),options={rootId:root.id,childId:child.id,actualTools:calls,observedAt:new Date().toISOString()};
    return {detail,options,hash,close:async()=>{db.close();await rm(workspace,{recursive:true,force:true});}};
  } catch(e) {db.close();await rm(workspace,{recursive:true,force:true});throw e;}
}

test('actual domain five-turn failed report can retain a bound event wait without completing the repair',async()=>{
  const f=await fixture();try {
    const disposition=validateFailedProjectDisposition(f.detail,f.options);
    assert.equal(disposition.type,'waiting-external-result');assert.equal(disposition.responsibilityCompleted,false);
    assert.equal(disposition.businessReviewRequired,true);assert.match(disposition.semanticReviewRequired,/deadline basis/);
    assert.match(disposition.observation,/no automatic file watcher/);assert.equal(f.detail.invocations.length,5);
    const relay=validateRelay(f.detail,{...f.options,expectedOutcome:'failed',requiredReturnEditions:2,expectedOrdersSha256:f.hash});
    assert.equal(relay.disposition.type,'waiting-external-result');assert.equal(relay.rootState,'waiting');
  } finally {await f.close();}
});

for(const policy of ['explicit-v1','explicit-v2'])test(policy+' future verifier requires the real persisted wait plan',async t=>{
  const f=await fixture('waiting',policy);try {
    assert.equal(f.detail.obligations[0].waitPresentationPolicy,policy);
    assert.equal(validateFailedProjectDisposition(f.detail,f.options).type,'waiting-external-result');
    for(const [name,alter,pattern]of [
      ['missing plan',()=>undefined,/persisted follow-up plan/],
      ['empty next action',p=>({...p,resumeAction:' '}),/Missing wait plan resumeAction/],
      ['array deadline basis',p=>({...p,deadlineBasis:['user_deadline']}),/Unknown deadline basis/],
    ])await t.test(name,()=>{
      const x=structuredClone({detail:f.detail,options:f.options});
      const root=x.detail.obligations[0],call=x.options.actualTools.at(-1),plan=alter(root.wait.plan);
      // Keep receipt/input/persistence mutually equal, so only plan validation
      // can reject this otherwise consistent synthetic evidence.
      root.wait.plan=plan;call.args.plan=plan;call.result.obligation.wait.plan=plan;
      assert.throws(()=>validateFailedProjectDisposition(x.detail,x.options),pattern);
    });
  } finally {await f.close();}
});

test('actual domain single-reminder exhaustion retains a reasoned blocked repair',async()=>{
  const f=await fixture('blocked');try {
    const disposition=validateFailedProjectDisposition(f.detail,f.options);
    assert.equal(disposition.type,'blocked');assert.equal(disposition.responsibilityCompleted,false);
    assert.match(disposition.reason,/一次补交机会已用尽/);assert.equal(f.detail.invocations.length,6);
    validateRelay(f.detail,{...f.options,expectedOutcome:'failed',requiredReturnEditions:2,expectedOrdersSha256:f.hash});
    const bad=structuredClone({detail:f.detail,options:f.options});delete bad.detail.obligations[0].reason;
    assert.throws(()=>validateFailedProjectDisposition(bad.detail,bad.options));
  } finally {await f.close();}
});

const negatives=[
  ['missing returnTo',f=>{delete f.detail.obligations[0].wait.returnTo;}],
  ['wrong return generation',f=>{f.detail.obligations[0].wait.returnTo.generation++;}],
  ['wrong owner revision',f=>{f.detail.obligations[0].wait.ownerRevision++;}],
  ['wrong wait source',f=>{f.detail.obligations[0].wait.sourceId='unrelated';}],
  ['missing actual wait call',f=>{f.options.actualTools=f.options.actualTools.filter(t=>t.name!=='obligation_wait');}],
  ['duplicate wait call',f=>{f.options.actualTools.push(structuredClone(f.options.actualTools.at(-1)));}],
  ['changed duplicate parameters',f=>{const c=structuredClone(f.options.actualTools.at(-1));c.args.condition='different';f.options.actualTools.push(c);}],
  ['wait result error',f=>{f.options.actualTools.at(-1).error='refused';}],
  ['wrong wait receipt id',f=>{f.options.actualTools.at(-1).result.waitId='different';}],
  ['wrong wait input condition',f=>{f.options.actualTools.at(-1).args.condition='different';}],
  ['expired wait',f=>{f.options.observedAt=f.detail.obligations[0].wait.deadline;}],
  ['missing observation time',f=>{delete f.options.observedAt;}],
  ['signal already consumed',f=>{f.detail.obligations[0].wait.signal={requestId:'x',summary:'done',receivedAt:f.options.observedAt};}],
  ['wake already fired',f=>{f.detail.obligations[0].wait.firedAt=f.options.observedAt;}],
  ['resolution already recorded',f=>{f.detail.obligations[0].wait.resolution={kind:'event',at:f.options.observedAt,sourceId:'later'};}],
  ['timer cannot disguise external evidence',f=>{f.detail.obligations[0].wait.kind='timer';}],
  ['delivery masquerades as completion',f=>{f.detail.obligations[0].delivery={messageId:'fake'};}],
  ['delivered state',f=>{f.detail.obligations[0].state='delivered';}],
  ['unconfirmed native release',f=>{f.detail.invocations.at(-1).teardown='unknown';}],
  ['cancelled execution',f=>{f.detail.invocations.at(-1).cancelRevision=1;}],
  ['held delivery still in flight',f=>{f.detail.deliveries[0].status='held';}],
  ['wrong owner instance',f=>{f.detail.invocations.at(-1).roomMember.id='other';}],
  ['wrong peer report instance',f=>{f.detail.obligations[1].owner.generation++;}],
  ['old frozen contract',f=>{delete f.detail.contracts.at(-1).responsibilityReferencePolicy;}],
  ['source revoked',f=>{f.detail.sources.at(-1).withdrawnAt=f.options.observedAt;}],
  ['wrong exact response',f=>{f.detail.responses.at(-1).inputSourceIds=[];}],
  ['wrong consumption revision',f=>{f.detail.consumptions.at(-1).sourceRevision++;}],
  ['latest report has false passed',f=>{f.detail.obligations[1].report.outcome='passed';}],
  ['reviewed outcome wrongly passed',f=>{f.detail.obligations[1].reportReceipts.at(-1).decision.reviewedOutcome='passed';}],
  ['wait before accepting current report',f=>{f.options.actualTools.at(-1).at='2000-01-01T00:00:00.000Z';}],
  ['task owner version drift',f=>{f.detail.tasks[0].ownerRevision++;}],
  ['project grant changed',f=>{f.detail.conversation.workspaceGrant.revision++;}],
  ['persisted root goal differs from wait receipt',f=>{f.detail.obligations[0].goal='A substituted objective';}],
  ['persisted acceptance differs from wait receipt',f=>{f.detail.obligations[0].acceptance='A weaker criterion';}],
  ['wait call after owner finished but before observation',f=>{
    const end=Date.parse(f.detail.invocations.at(-1).finishedAt);
    f.options.actualTools.at(-1).at=new Date(end+1).toISOString();f.options.observedAt=new Date(end+2).toISOString();
  }],
  ['owner raw process exit missing despite confirmed derived teardown',f=>{
    f.detail.evidence=f.detail.evidence.filter(e=>e.invocationId!==f.detail.invocations.at(-1).id||e.kind!=='process_exit');
  }],
  ['peer raw exit missing despite confirmed derived teardown',f=>{
    f.detail.evidence=f.detail.evidence.filter(e=>e.invocationId!==f.detail.invocations[1].id||e.kind!=='process_exit');
  }],
  ['raw acceptance missing despite accepted derived status',f=>{
    f.detail.evidence=f.detail.evidence.filter(e=>e.invocationId!==f.detail.invocations.at(-1).id||e.kind!=='accepted');
  }],
  ['wait call before owner started',f=>{f.options.actualTools.at(-1).at=new Date(Date.parse(f.detail.invocations.at(-1).startedAt)-1).toISOString();}],
  ['decision after owner finished',f=>{f.detail.obligations[1].reportReceipts.at(-1).decision.decidedAt=new Date(Date.parse(f.detail.invocations.at(-1).finishedAt)+1).toISOString();}],
];
test('failed waiting disposition rejects incomplete, stale, cancelled or counterfeit receipts',async t=>{
  const f=await fixture();try {
    for(const [name,mutate]of negatives)await t.test(name,()=>{
      const changed=structuredClone({detail:f.detail,options:f.options});mutate(changed);
      assert.throws(()=>validateFailedProjectDisposition(changed.detail,changed.options),name);
    });
  } finally {await f.close();}
});

test('native acceptance, platform actions and confirmed exit retain causal order, allowing equal milliseconds',async t=>{
  const f=await fixture();try {
    // Re-time only fields already emitted by the actual domain fixture, inside
    // the existing future deadline. This isolates chronology from identity checks.
    const sample=()=>{
      const x=structuredClone({detail:f.detail,options:f.options}),run=x.detail.invocations.at(-1),start=Date.parse(run.startedAt);
      run.finishedAt=new Date(start+100).toISOString();x.options.observedAt=new Date(start+101).toISOString();
      const accepted=x.detail.evidence.filter(e=>e.invocationId===run.id&&e.kind==='accepted');
      const exits=x.detail.evidence.filter(e=>e.invocationId===run.id&&e.kind==='process_exit');
      for(const e of accepted)e.createdAt=new Date(start+10).toISOString();
      for(const e of exits)e.createdAt=new Date(start+90).toISOString();
      const calls=x.options.actualTools.filter(c=>c.invocationId===run.id);
      calls.forEach((c,i)=>{c.at=new Date(start+20+i*10).toISOString();});
      x.detail.obligations[1].reportReceipts.at(-1).decision.decidedAt=new Date(start+25).toISOString();
      return {x,accepted,exits,calls,start,decision:x.detail.obligations[1].reportReceipts.at(-1).decision};
    };
    await t.test('well ordered original fields',()=>{
      const {x}=sample();assert.equal(validateFailedProjectDisposition(x.detail,x.options).type,'waiting-external-result');
    });
    const reject=(name,change,pattern)=>t.test(name,()=>{
      const s=sample();change(s);assert.throws(()=>validateFailedProjectDisposition(s.x.detail,s.x.options),pattern);
    });
    await reject('exit before native acceptance',s=>{s.exits[0].createdAt=new Date(s.start+5).toISOString();},/acceptance must precede/);
    await reject('exit before wait but after review',s=>{s.exits[0].createdAt=new Date(s.start+26).toISOString();},/tool call.*before confirmed exit/);
    await reject('exit before owner review decision',s=>{
      s.exits[0].createdAt=new Date(s.start+24).toISOString();s.calls.at(-1).at=new Date(s.start+24).toISOString();
    },/Report acceptance decision.*before confirmed exit/);
    await reject('acceptance after platform action',s=>{s.accepted[0].createdAt=new Date(s.start+21).toISOString();},/tool call.*after native acceptance/);
    await t.test('acceptance action decision and exit in the same millisecond',()=>{
      const s=sample(),instant=new Date(s.start+20).toISOString();
      for(const e of [...s.accepted,...s.exits])e.createdAt=instant;
      for(const c of s.calls)c.at=instant;s.decision.decidedAt=instant;
      assert.equal(validateFailedProjectDisposition(s.x.detail,s.x.options).type,'waiting-external-result');
    });
  } finally {await f.close();}
});
