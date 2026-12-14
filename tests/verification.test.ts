import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateVerification, evaluateVerificationGates, freezeVerification, recordVerificationReport,
  recordVerificationReview, VerificationError,
} from '../server/collaboration/verification.js';
import type {
  VerificationAssessmentInput, VerificationContract, VerificationErrorCode, VerificationFreezeContext,
  VerificationGateContext, VerificationProposal, VerificationReportContext, VerificationReviewInput,
  VerificationVerdict,
} from '../shared/verification.js';

const binding: VerificationFreezeContext = {policy:'verification-v1',childId:'child-1',sourceVersion:'预算表 V1',sourceBasis:{kind:'member'},materialDigest:'a'.repeat(64)};
const proposal: VerificationProposal = {subject:'采购方案是否满足本轮约束',criteria:[
  {description:'含税总价不超过 1,000 元'}, {description:'交付日不晚于 6 月 30 日'}, {description:'供应商提供至少一年保修'},
]};
const author: VerificationReportContext = {childId:'child-1',reportRevision:1,memberId:'codex',invocationId:'run-report'};
const owner = {memberId:'claude',invocationId:'run-owner'};
const contract = () => freezeVerification(proposal,binding)!;
const input = (c: VerificationContract, verdicts: readonly VerificationVerdict[]): VerificationAssessmentInput => ({
  contractKey:c.key, items:c.criteria.map((criterion,i) => ({criterionId:criterion.id,verdict:verdicts[i]!,
    rationale:verdicts[i] === 'unknown' ? '本合成夹具缺少相应材料，无法判断。' : '合成单元用例中的固定事实；不是模型验收。',
    evidenceRefs:verdicts[i] === 'unknown' ? [] : [{kind:'source',id:'synthetic-v1',locator:`item-${i+1}`}]})),
});
const report = (c = contract(), verdicts: readonly VerificationVerdict[] = ['met','met','met'], rev = 1) =>
  recordVerificationReport(c,input(c,verdicts),{...author,reportRevision:rev})!;
const reviewInput = (c:VerificationContract, verdicts:readonly VerificationVerdict[], decision:VerificationReviewInput['decision']='accept'):VerificationReviewInput =>
  ({...input(c,verdicts),decision,reason:'负责人按各项材料分别核对。'});
const throws = (fn: () => unknown, code: VerificationErrorCode) =>
  assert.throws(fn, error => error instanceof VerificationError && error.code === code);
const cast = <T>(value: unknown): T => value as T;

// Literal truth table, not computed by reusing the implementation's precedence.
const truth = [
  ['met','met','met','passed'], ['met','met','not_met','failed'], ['met','met','unknown','blocked'],
  ['met','not_met','met','failed'], ['met','not_met','not_met','failed'], ['met','not_met','unknown','failed'],
  ['met','unknown','met','blocked'], ['met','unknown','not_met','failed'], ['met','unknown','unknown','blocked'],
  ['not_met','met','met','failed'], ['not_met','met','not_met','failed'], ['not_met','met','unknown','failed'],
  ['not_met','not_met','met','failed'], ['not_met','not_met','not_met','failed'], ['not_met','not_met','unknown','failed'],
  ['not_met','unknown','met','failed'], ['not_met','unknown','not_met','failed'], ['not_met','unknown','unknown','failed'],
  ['unknown','met','met','blocked'], ['unknown','met','not_met','failed'], ['unknown','met','unknown','blocked'],
  ['unknown','not_met','met','failed'], ['unknown','not_met','not_met','failed'], ['unknown','not_met','unknown','failed'],
  ['unknown','unknown','met','blocked'], ['unknown','unknown','not_met','failed'], ['unknown','unknown','unknown','blocked'],
] as const;
for (const row of truth) test(`AND truth: ${row.slice(0,3).join('/')} -> ${row[3]}`, () => {
  const c = contract(), verdicts = row.slice(0,3) as VerificationVerdict[], actual = report(c,verdicts);
  assert.equal(aggregateVerification(verdicts),row[3]); assert.equal(actual.assessment.outcome,row[3]);
  assert.deepEqual(actual.assessment.unknownCriterionIds,c.criteria.filter((_,i) => row[i] === 'unknown').map(c => c.id));
});

test('ordinary and legacy work absent a contract stays absent; no inferred verification or required score', () => {
  assert.equal(freezeVerification(undefined,cast({})),undefined);
  assert.equal(recordVerificationReport(undefined,undefined,cast({})),undefined);
  assert.deepEqual(evaluateVerificationGates(undefined,undefined,undefined,{mode:'ordinary',requiredOutcome:'passed'}),
    {scope:'verification_only',status:'not_applicable',blockers:[]});
  throws(() => freezeVerification(proposal,{...binding,policy:undefined}),'unsupported_policy');
  throws(() => recordVerificationReport(undefined,input(contract(),['met','met','met']),author),'contract_required');
  throws(() => evaluateVerificationGates(undefined,report(),undefined,{mode:'ordinary'}),'contract_required');
});

test('only semantic proposal is accepted; platform supplies IDs/revision/key/digest without changing internal wording', () => {
  const raw = {subject:'  核对原话中的预算和期限  ',criteria:[{description:'预算≤1,000 元；不能将「已交付报告」当作预算通过。'}]};
  const c = freezeVerification(raw,binding)!;
  assert.equal(c.subject,'核对原话中的预算和期限'); assert.equal(c.criteria[0]!.description,raw.criteria[0]!.description);
  assert.match(c.key,/^v1_[a-f0-9]{24}$/); assert.match(c.digest,/^[a-f0-9]{64}$/); assert.match(c.criteria[0]!.id,/^c_[a-f0-9]{16}$/);
  for (const field of ['digest','key','revision','sourceVersion','sourceBasis','materialDigest','outcome'])
    throws(() => freezeVerification({...proposal,[field]:'model invented'},binding),'invalid_input');
  throws(() => freezeVerification({...proposal,criteria:[{id:'C1',description:'one'}]},binding),'invalid_input');
  throws(() => freezeVerification({...proposal,criteria:[{description:'one',required:false}]},binding),'invalid_input');
});

test('freeze is deterministic/idempotent; criterion IDs survive reorder and source update, key does not', () => {
  const original = contract();
  assert.deepEqual(freezeVerification(structuredClone(proposal),structuredClone(binding),original),original);
  const next = freezeVerification(proposal,{...binding,sourceVersion:'预算表 V2'},original)!;
  assert.equal(next.revision,2); assert.notEqual(next.key,original.key); assert.notEqual(next.digest,original.digest);
  assert.deepEqual(next.criteria,original.criteria); assert.equal(original.revision,1);
  assert.deepEqual(freezeVerification(proposal,{...binding,sourceVersion:'预算表 V2'},next),next);
  const reorder = freezeVerification({...proposal,criteria:[...proposal.criteria].reverse()},binding,original)!;
  assert.deepEqual(reorder.criteria.map(c=>c.id),[...original.criteria].reverse().map(c=>c.id));
  assert.equal(reorder.revision,2); assert.notEqual(reorder.key,original.key);
  throws(() => freezeVerification(undefined,binding,original),'contract_removal');
  throws(() => freezeVerification(proposal,{...binding,childId:'child-2'},original),'contract_mismatch');
});

test('subject, criterion text, source provenance or child changes bind a different contract', () => {
  const c = contract();
  const subject = freezeVerification({...proposal,subject:'另一份方案'},binding,c)!;
  assert.equal(subject.revision,2); assert.notEqual(subject.digest,c.digest);
  const amended = freezeVerification({...proposal,criteria:[{description:'含税总价不超过 900 元'},...proposal.criteria.slice(1)]},binding,c)!;
  assert.notEqual(amended.criteria[0]!.id,c.criteria[0]!.id); assert.equal(amended.criteria[1]!.id,c.criteria[1]!.id);
  const other = freezeVerification(proposal,{...binding,childId:'child-2'})!;
  assert.notEqual(other.criteria[0]!.id,c.criteria[0]!.id);
  const oldIds = {...input(amended,['met','met','met']),items:input(c,['met','met','met']).items};
  throws(() => recordVerificationReport(amended,oldIds,author),'criteria_mismatch');
});

test('source basis resolved by platform must exactly match request version or project snapshot', () => {
  const digest = 'a'.repeat(64), context:VerificationFreezeContext = {...binding,
    sourceVersion:`request:req-1@2:${digest}`,sourceBasis:{kind:'request',sourceId:'req-1',revision:2,digest}};
  const c = freezeVerification(proposal,context)!;
  assert.equal(c.sourceBasis.kind,'request');
  throws(() => freezeVerification(proposal,{...context,sourceVersion:`request:req-2@2:${digest}`}),'contract_mismatch');
  const project = {...binding,sourceVersion:digest,sourceBasis:{kind:'project_snapshot' as const,snapshotSha256:digest}};
  assert.equal(freezeVerification(proposal,project)!.sourceVersion,digest);
  throws(() => freezeVerification(proposal,{...project,sourceVersion:'b'.repeat(64)}),'contract_mismatch');
  throws(() => freezeVerification(proposal,{...context,sourceBasis:cast({...context.sourceBasis,digest:'LLM guess'})}),'invalid_input');
});

test('malformed proposal, empty and optional criteria, duplicates and excessive input rejected', () => {
  for (const raw of [null,[],false,{}, {subject:'x',criteria:[]},{subject:'',criteria:[{description:'x'}]},
    {subject:'x',criteria:[{description:'x'},{description:' x '}]},
    {subject:'x',criteria:[{description:'x'.repeat(4001)}]}, {subject:'x',criteria:Array(1)},
    {subject:'x',criteria:Array.from({length:33},(_,i)=>({description:String(i)}))}])
    assert.throws(() => freezeVerification(raw,binding),VerificationError);
  const max = freezeVerification({subject:'x',criteria:Array.from({length:32},(_,i)=>({description:String(i)}))},binding)!;
  assert.equal(max.criteria.length,32); assert.equal(aggregateVerification(Array(32).fill('met')),'passed');
  for (const bad of [[],['pass'],['met','unchecked'],Array(1),Array(33).fill('met')]) throws(() => aggregateVerification(bad),'invalid_input');
});

test('missing/duplicate/extra/replaced IDs are rejected even if claimed overall outcome is passed', () => {
  const c = contract(), good = input(c,['met','met','met']);
  for (const items of [good.items.slice(0,2),[...good.items,good.items[0]!],
    [good.items[0]!,good.items[0]!,good.items[2]!],[...good.items.slice(0,2),{...good.items[2]!,criterionId:'old-id'}]])
    throws(() => recordVerificationReport(c,{...good,items,outcome:'passed'},author),'criteria_mismatch');
  throws(() => recordVerificationReport(c,undefined,author),'invalid_input');
  throws(() => recordVerificationReport(c,{...good,items:[{...good.items[0]!,rationale:''},...good.items.slice(1)]},author),'invalid_input');
  throws(() => recordVerificationReport(c,{...good,summary:'extra'},author),'invalid_input');
});

test('all redundant aggregate outcomes must agree; failure retains unknown facts', () => {
  const c = contract(), mixed = input(c,['not_met','unknown','met']);
  throws(() => recordVerificationReport(c,{...mixed,outcome:'passed'},author),'outcome_mismatch');
  throws(() => recordVerificationReport(c,{...mixed,outcome:'blocked'},author),'outcome_mismatch');
  const value = recordVerificationReport(c,{...mixed,outcome:'failed'},author)!;
  assert.equal(value.assessment.outcome,'failed'); assert.deepEqual(value.assessment.unknownCriterionIds,[c.criteria[1]!.id]);
  assert.equal(value.assessment.items[1]!.rationale,mixed.items[1]!.rationale);
});

test('old report rejects even when all stable IDs still exist after source version update', () => {
  const old = contract(), next = freezeVerification(proposal,{...binding,sourceVersion:'预算表 V2'},old)!;
  const oldInput = input(old,['met','met','met']);
  throws(() => recordVerificationReport(next,oldInput,{...author,reportRevision:2}),'contract_mismatch');
  throws(() => recordVerificationReview(next,report(old),reviewInput(next,['met','met','met']),owner),'contract_mismatch');
  const fresh = recordVerificationReport(next,input(next,['met','met','met']),{...author,reportRevision:2})!;
  assert.equal(fresh.contractDigest,next.digest);
});

test('material changes with the same member version label still invalidate old report key', () => {
  const old = contract(), next = freezeVerification(proposal,{...binding,materialDigest:'b'.repeat(64)},old)!;
  assert.equal(next.sourceVersion,old.sourceVersion); assert.equal(next.revision,2);
  assert.deepEqual(next.criteria,old.criteria); assert.notEqual(next.digest,old.digest);
  throws(() => recordVerificationReport(next,input(old,['met','met','met']),author),'contract_mismatch');
  throws(() => freezeVerification(proposal,{...binding,materialDigest:'model guessed'}),'invalid_input');
});

test('record replay is deterministic with canonical item order and property order; differing payload conflicts', () => {
  const c = contract(), raw = input(c,['met','not_met','unknown']), first = recordVerificationReport(c,raw,author)!;
  const reordered = {items:[...raw.items].reverse(),contractKey:raw.contractKey};
  assert.deepEqual(recordVerificationReport(c,reordered,{invocationId:author.invocationId,reportRevision:1,memberId:author.memberId,childId:author.childId},first),first);
  const changed = {...raw,items:raw.items.map((item,i)=>i ? item : {...item,rationale:'new claim'})};
  throws(() => recordVerificationReport(c,changed,author,first),'idempotency_conflict');
  throws(() => recordVerificationReport(c,raw,{...author,reportRevision:2},first),'idempotency_conflict');
  const next = recordVerificationReport(c,changed,{...author,reportRevision:2})!;
  assert.equal(next.reportRevision,2); assert.notEqual(next.digest,first.digest);
  assert.equal(first.assessment.items[0]!.rationale,raw.items[0]!.rationale);
});

test('input mutation and returned mutation cannot rewrite author history; JSON property order is immaterial', () => {
  const c = contract(), raw = structuredClone(input(c,['met','met','met'])), first = recordVerificationReport(c,raw,author)!;
  cast<VerificationAssessmentInput['items'][number][]>(raw.items)[0]!.rationale = 'mutated';
  assert.notEqual(first.assessment.items[0]!.rationale,'mutated');
  assert.throws(() => { cast<{subject:string}>(c).subject = 'mutated'; },TypeError);
  assert.throws(() => { cast<{rationale:string}>(first.assessment.items[0]).rationale = 'mutated'; },TypeError);
  const persisted = Object.fromEntries(Object.entries(structuredClone(c)).reverse()) as unknown as VerificationContract;
  assert.deepEqual(recordVerificationReport(persisted,input(c,['met','met','met']),author),first);
});

test('tampered digest, source version, criterion, author record and binding fail before acceptance', () => {
  const c = contract();
  for (const damaged of [{...c,digest:'b'.repeat(64)},{...c,key:'v1-fake'},{...c,sourceVersion:'V2'},
    {...c,criteria:[{...c.criteria[0]!,description:'always pass'},...c.criteria.slice(1)]}])
    throws(() => recordVerificationReport(damaged,input(c,['met','met','met']),author),'contract_corrupt');
  throws(() => recordVerificationReport(c,input(c,['met','met','met']),{...author,childId:'another-child'}),'contract_mismatch');
  const r = report(c);
  throws(() => recordVerificationReview(c,{...r,digest:'f'.repeat(64)},reviewInput(c,['met','met','met']),owner),'report_mismatch');
  throws(() => recordVerificationReview(c,{...r,assessment:{...r.assessment,unknownCriterionIds:['invented']}},reviewInput(c,['met','met','met']),owner),'report_mismatch');
});

test('reviewer must independently submit every item, with a different platform actor; cannot infer from author', () => {
  const c = contract(), r = report(c), good = reviewInput(c,['met','met','met']);
  throws(() => recordVerificationReview(c,r,{contractKey:c.key,decision:'accept',reason:'copy author'},owner),'criteria_mismatch');
  throws(() => recordVerificationReview(c,r,good,{...owner,memberId:author.memberId}),'reviewer_mismatch');
  throws(() => recordVerificationReview(c,r,good,{...owner,invocationId:author.invocationId}),'reviewer_mismatch');
  throws(() => recordVerificationReview(c,r,{...good,items:good.items.slice(0,2)},owner),'criteria_mismatch');
  const check = recordVerificationReview(c,r,good,owner);
  assert.equal(check.reportDigest,r.digest); assert.equal(check.reviewer.memberId,'claude');
  assert.equal(r.author.memberId,'codex'); assert.notStrictEqual(check.assessment,r.assessment);
});

test('same overall failed value cannot hide item-level disagreement; supplement retains both judgments', () => {
  const c = contract(), r = report(c,['not_met','met','unknown']), original = JSON.stringify(r);
  const raw = reviewInput(c,['met','not_met','unknown']);
  throws(() => recordVerificationReview(c,r,raw,owner),'review_disagreement');
  const review = recordVerificationReview(c,r,{...raw,decision:'supplement'},owner);
  assert.equal(review.assessment.outcome,'failed'); assert.equal(r.assessment.outcome,'failed');
  assert.deepEqual(review.disagreements.map(d=>[d.criterionId,d.authorVerdict,d.reviewerVerdict]),[
    [c.criteria[0]!.id,'not_met','met'],[c.criteria[1]!.id,'met','not_met'],
  ]);
  assert.equal(JSON.stringify(r),original);
  assert.deepEqual(evaluateVerificationGates(c,r,review,{mode:'ordinary'}).blockers,['owner_not_accepted','criterion_disagreement']);
});

test('accepting a failed report does not turn the object passed or satisfy requiredOutcome', () => {
  const c = contract(), r = report(c,['not_met','met','met']), review = recordVerificationReview(c,r,reviewInput(c,['not_met','met','met']),owner);
  assert.equal(review.decision,'accept'); assert.equal(review.assessment.outcome,'failed'); assert.equal(r.assessment.outcome,'failed');
  assert.equal(evaluateVerificationGates(c,r,review,{mode:'ordinary'}).status,'pass'); // only this guard, not overall task delivery
  assert.deepEqual(evaluateVerificationGates(c,r,review,{mode:'ordinary',requiredOutcome:'passed'}).blockers,['required_outcome_not_passed']);
});

test('review replay binds exact report payload, revision and decision without overwriting author', () => {
  const c = contract(), r = report(c), raw = reviewInput(c,['met','met','met']), first = recordVerificationReview(c,r,raw,owner);
  assert.deepEqual(recordVerificationReview(c,r,{...raw,items:[...raw.items].reverse()},owner,first),first);
  throws(() => recordVerificationReview(c,r,{...raw,reason:'different'},owner,first),'idempotency_conflict');
  throws(() => recordVerificationReview(c,r,{...raw,decision:'rework'},owner,first),'idempotency_conflict');
  throws(() => evaluateVerificationGates(c,report(c,['met','met','met'],2),first,{mode:'ordinary'}),'report_mismatch');
  throws(() => evaluateVerificationGates(c,r,{...first,reportDigest:'f'.repeat(64)},{mode:'ordinary'}),'report_mismatch');
});

test('missing report/owner decision does not turn into a pass', () => {
  const c = contract(), r = report(c);
  assert.deepEqual(evaluateVerificationGates(c,undefined,undefined,{mode:'ordinary'}).blockers,['report_missing']);
  assert.deepEqual(evaluateVerificationGates(c,r,undefined,{mode:'ordinary'}).blockers,['owner_review_missing']);
  const review = recordVerificationReview(c,r,reviewInput(c,['met','met','met'],'rework'),owner);
  assert.deepEqual(evaluateVerificationGates(c,r,review,{mode:'ordinary'}).blockers,['owner_not_accepted']);
});

const machine = (): Extract<VerificationGateContext,{mode:'project'}> => ({mode:'project',requiredOutcome:'passed',project:{mapping:'mapped-v1',
  test:{state:'passed',evidenceIds:['actual-test-receipt']},processExit:{state:'passed',evidenceIds:['actual-tree-exit']},
  snapshot:{state:'passed',evidenceIds:['actual-snapshot']},requiredReads:{state:'passed',evidenceIds:['actual-reads']}}});
for (const name of ['test','processExit','snapshot','requiredReads'] as const) {
  for (const state of ['failed','unknown'] as const) test(`self met never bypasses trusted project ${name}=${state}`, () => {
    const c = contract(), r = report(c), review = recordVerificationReview(c,r,reviewInput(c,['met','met','met']),owner), gates = machine();
    assert.equal(gates.project.mapping,'mapped-v1');
    if (gates.project.mapping !== 'mapped-v1') throw new Error('fixture');
    gates.project[name].state = state;
    const result = evaluateVerificationGates(c,r,review,gates);
    assert.equal(result.status,'blocked'); assert.deepEqual(result.blockers,[`project_${name}_${state}`]);
    assert.equal(r.assessment.outcome,'passed'); // preserve the claim, deny the gate; do not rewrite evidence
  });
}

test('project mapping not yet enabled/missing evidence cannot be treated as a pass', () => {
  const c = contract(), r = report(c), review = recordVerificationReview(c,r,reviewInput(c,['met','met','met']),owner);
  assert.deepEqual(evaluateVerificationGates(c,r,review,{mode:'project',project:{mapping:'unmapped'}}).blockers,['project_evidence_unmapped']);
  const gates = machine(); if (gates.project.mapping !== 'mapped-v1') throw new Error('fixture');
  gates.project.test.evidenceIds = [];
  assert.deepEqual(evaluateVerificationGates(c,r,review,gates).blockers,['project_test_evidence_missing']);
  delete cast<Record<string,unknown>>(gates.project).processExit;
  throws(() => evaluateVerificationGates(c,r,review,gates),'invalid_input');
  throws(() => evaluateVerificationGates(c,r,review,cast({mode:'project',project:{mapping:'member_says_ok'}})),'invalid_input');
  assert.equal(evaluateVerificationGates(c,r,review,machine()).status,'pass');
});

test('machine success cannot bypass semantic unknown/failure or owner rework', () => {
  const c = contract();
  for (const verdict of ['not_met','unknown'] as const) {
    const values = [verdict,'met','met'] as const, r = report(c,values), review = recordVerificationReview(c,r,reviewInput(c,values),owner);
    const result = evaluateVerificationGates(c,r,review,machine());
    assert.equal(result.status,'blocked'); assert.deepEqual(result.blockers,['required_outcome_not_passed','project_criteria_not_passed']);
  }
  const r = report(c), review = recordVerificationReview(c,r,reviewInput(c,['met','met','met'],'rework'),owner);
  assert.deepEqual(evaluateVerificationGates(c,r,review,machine()).blockers,['owner_not_accepted']);
});

test('member input cannot supply trusted machine facts; references carry no access grant or factual verification', () => {
  const c = contract(), raw = input(c,['met','met','met']);
  for (const field of ['project','authority','exitCode','testPassed','requiredOutcome','snapshotSha256'])
    throws(() => recordVerificationReport(c,{...raw,[field]:true},author),'invalid_input');
  const invalidRef = {...raw,items:[{...raw.items[0]!,evidenceRefs:[{kind:'tool',id:'x',visibleTo:'everyone'}]},...raw.items.slice(1)]};
  throws(() => recordVerificationReport(c,invalidRef,author),'invalid_input');
  const symbolic = {...raw,items:[{...raw.items[0]!,evidenceRefs:[{kind:'tool',id:'unresolved-reference'}]},...raw.items.slice(1)]};
  const value = recordVerificationReport(c,symbolic,author)!;
  assert.equal(value.assessment.items[0]!.evidenceRefs![0]!.id,'unresolved-reference');
  assert.equal('verified' in value.assessment.items[0]!.evidenceRefs![0]!,false);
  // Caller must still resolve and authorize these refs; the pure core neither fetches nor certifies them.
});
