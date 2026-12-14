import { createHash } from 'node:crypto';
import type {
  VerificationActor, VerificationAssessment, VerificationAssessmentItem, VerificationContract,
  VerificationErrorCode, VerificationEvidenceRef, VerificationFreezeContext, VerificationGateContext,
  VerificationGateResult, VerificationOutcome, VerificationReportContext, VerificationReportRecord,
  VerificationReviewInput, VerificationReviewRecord, VerificationSourceBasis,
} from '../../shared/verification.js';

export class VerificationError extends Error {
  constructor(readonly code: VerificationErrorCode, message: string) { super(message); this.name = 'VerificationError'; }
}
const fail = (code: VerificationErrorCode, message: string): never => { throw new VerificationError(code, message); };
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,item]) => [key,canonical(item)]));
  return value;
};
const same = (left: unknown, right: unknown): boolean => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
};
const object = (input: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Object.keys(input).some(key => !keys.includes(key))) fail('invalid_input', 'Unexpected verification fields.');
  return input as Record<string, unknown>;
};
const text = (value: unknown, limit = 4000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /\u0000/.test(value))
    fail('invalid_input', 'A non-empty bounded string is required.');
  return (value as string).trim();
};
const integer = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail('invalid_input', 'A positive integer is required.');
  return value as number;
};
const sha = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('invalid_input', 'A platform SHA-256 is required.');
  return value as string;
};
function source(input: unknown, version: string): VerificationSourceBasis {
  const raw = object(input, ['kind','sourceId','revision','digest','snapshotSha256']);
  if (raw.kind === 'member') { object(raw, ['kind']); return {kind:'member'}; }
  if (raw.kind === 'request') {
    object(raw, ['kind','sourceId','revision','digest']);
    const result = {kind:'request' as const, sourceId:text(raw.sourceId,200), revision:integer(raw.revision), digest:sha(raw.digest)};
    if (version !== `request:${result.sourceId}@${result.revision}:${result.digest}`)
      fail('contract_mismatch', 'Request version must match the resolved source.');
    return result;
  }
  if (raw.kind === 'project_snapshot') {
    object(raw, ['kind','snapshotSha256']); const digest = sha(raw.snapshotSha256);
    if (version !== digest) fail('contract_mismatch', 'Project version must match its snapshot.');
    return {kind:'project_snapshot',snapshotSha256:digest};
  }
  return fail('invalid_input', 'Unknown source basis.');
}
const criterionId = (childId: string, description: string) => `c_${hash([childId,description]).slice(0,16)}`;
function makeContract(base: Omit<VerificationContract,'key'|'digest'>): VerificationContract {
  const digest = hash(base); return freeze({...base, key:`v${base.revision}_${digest.slice(0,24)}`, digest});
}
function assertContract(input: VerificationContract): void {
  try {
    const raw = object(input, ['policy','childId','revision','subject','sourceVersion','sourceBasis','materialDigest','criteria','key','digest']);
    const childId = text(raw.childId,200), revision = integer(raw.revision), subject = text(raw.subject);
    const sourceVersion = text(raw.sourceVersion,512), sourceBasis = source(raw.sourceBasis,sourceVersion), materialDigest = sha(raw.materialDigest);
    if (raw.policy !== 'verification-v1' || !Array.isArray(raw.criteria) || raw.criteria.length < 1 || raw.criteria.length > 32)
      fail('contract_corrupt','Invalid frozen verification contract.');
    const seen = new Set<string>();
    const criteria = Array.from(raw.criteria as unknown[]).map(item => {
      const c = object(item, ['id','description']), description = text(c.description);
      const id = criterionId(childId,description);
      if (c.id !== id || seen.has(id)) fail('contract_corrupt','Invalid frozen criterion identity.');
      seen.add(id); return {id,description};
    });
    const expected = makeContract({policy:'verification-v1',childId,revision,subject,sourceVersion,sourceBasis,materialDigest,criteria});
    if (raw.key !== expected.key || raw.digest !== expected.digest || !same(input,expected))
      fail('contract_corrupt','Frozen contract changed after registration.');
  } catch (error) {
    if (error instanceof VerificationError) fail('contract_corrupt','Frozen verification contract failed integrity validation.');
    throw error;
  }
}
/** No proposal means no opt-in; old/ordinary work is not silently upgraded. */
export function freezeVerification(input: unknown, context: VerificationFreezeContext,
  previous?: VerificationContract): VerificationContract | undefined {
  if (input === undefined) {
    if (previous) fail('contract_removal','An existing verification contract cannot be cleared.');
    return undefined;
  }
  const ctx = object(context, ['policy','childId','sourceVersion','sourceBasis','materialDigest']);
  if (ctx.policy !== 'verification-v1') fail('unsupported_policy','This source has not opted into verification.');
  const raw = object(input, ['subject','criteria']), childId = text(ctx.childId,200), subject = text(raw.subject);
  const sourceVersion = text(ctx.sourceVersion,512), sourceBasis = source(ctx.sourceBasis,sourceVersion), materialDigest = sha(ctx.materialDigest);
  if (!Array.isArray(raw.criteria) || raw.criteria.length < 1 || raw.criteria.length > 32)
    fail('invalid_input','Verification needs 1–32 required criteria.');
  const seen = new Set<string>();
  const criteria = Array.from(raw.criteria as unknown[]).map(item => {
    const description = text(object(item, ['description']).description), id = criterionId(childId,description);
    if (seen.has(id)) fail('criteria_mismatch','Criteria must not be duplicated.');
    seen.add(id); return {id,description};
  });
  if (previous) {
    assertContract(previous);
    if (previous.childId !== childId) fail('contract_mismatch','Verification belongs to another child obligation.');
  }
  const candidate = makeContract({policy:'verification-v1',childId,revision:previous?.revision ?? 1,
    subject,sourceVersion,sourceBasis,materialDigest,criteria});
  if (!previous || previous.digest === candidate.digest) return candidate;
  return makeContract({policy:'verification-v1',childId,revision:integer(previous.revision + 1),
    subject,sourceVersion,sourceBasis,materialDigest,criteria});
}

/** This aggregator is structural only; it does not decide whether an assertion is true. */
export function aggregateVerification(verdicts: readonly unknown[]): VerificationOutcome {
  if (!Array.isArray(verdicts) || verdicts.length < 1 || verdicts.length > 32 ||
      Array.from(verdicts).some(v => v !== 'met' && v !== 'not_met' && v !== 'unknown'))
    fail('invalid_input','Each required criterion needs one valid verdict.');
  return verdicts.includes('not_met') ? 'failed' : verdicts.includes('unknown') ? 'blocked' : 'passed';
}
function refs(input: unknown): VerificationEvidenceRef[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 16) fail('invalid_input','Evidence references must be a bounded list.');
  const seen = new Set<string>();
  return Array.from(input as unknown[]).map(item => {
    const raw = object(item,['kind','id','locator']);
    if (!['message','factor','artifact','tool','source'].includes(String(raw.kind))) fail('invalid_input','Unknown evidence reference kind.');
    const ref = {kind:raw.kind as VerificationEvidenceRef['kind'],id:text(raw.id,200),
      ...(raw.locator !== undefined && {locator:text(raw.locator,1000)})};
    const key = hash(ref); if (seen.has(key)) fail('invalid_input','Evidence reference duplicated.');
    seen.add(key); return ref;
  });
}
function assessment(contract: VerificationContract, input: unknown): VerificationAssessment {
  const raw = object(input,['contractKey','items','outcome']);
  if (raw.contractKey !== contract.key) fail('contract_mismatch','Use the current platform-generated verification key.');
  if (!Array.isArray(raw.items) || raw.items.length !== contract.criteria.length)
    fail('criteria_mismatch','Submit every criterion exactly once.');
  const items = new Map<string,VerificationAssessmentItem>();
  for (const item of raw.items as unknown[]) {
    const row = object(item,['criterionId','verdict','rationale','evidenceRefs']), id = text(row.criterionId,200);
    if (!contract.criteria.some(c => c.id === id) || items.has(id)) fail('criteria_mismatch','Unknown, old or repeated criterion.');
    aggregateVerification([row.verdict]);
    const evidenceRefs = refs(row.evidenceRefs);
    items.set(id,{criterionId:id,verdict:row.verdict as VerificationAssessmentItem['verdict'],rationale:text(row.rationale),
      ...(evidenceRefs !== undefined && {evidenceRefs})});
  }
  const ordered = contract.criteria.map(c => items.get(c.id)!);
  const outcome = aggregateVerification(ordered.map(item => item.verdict));
  if (raw.outcome !== undefined && raw.outcome !== outcome) fail('outcome_mismatch','Overall outcome must equal the required-criteria aggregation.');
  return freeze({items:ordered,outcome,unknownCriterionIds:ordered.filter(item => item.verdict === 'unknown').map(item => item.criterionId)});
}
function actor(input: unknown): VerificationActor {
  const raw = object(input,['memberId','invocationId']);
  return {memberId:text(raw.memberId,200),invocationId:text(raw.invocationId,200)};
}
function replay<T extends {digest:string}>(candidate: T, previous?: T): T {
  if (previous && !same(candidate,previous))
    fail('idempotency_conflict','This exact record identity already has a different payload.');
  return freeze(candidate);
}
/** The caller selects the exact current report revision and persists append-only in its transaction. */
export function recordVerificationReport(contract: VerificationContract | undefined, input: unknown,
  context: VerificationReportContext, previous?: VerificationReportRecord): VerificationReportRecord | undefined {
  if (!contract) {
    if (input !== undefined || previous) fail('contract_required','Assessment has no frozen verification contract.');
    return undefined;
  }
  assertContract(contract);
  const ctx = object(context,['childId','reportRevision','memberId','invocationId']);
  if (ctx.childId !== contract.childId) fail('contract_mismatch','Report belongs to another child obligation.');
  const author = actor({memberId:ctx.memberId,invocationId:ctx.invocationId});
  const base = {childId:contract.childId,reportRevision:integer(ctx.reportRevision),contractKey:contract.key,
    contractDigest:contract.digest,author,assessment:assessment(contract,input)};
  return replay({...base,digest:hash(base)},previous);
}
function assertReport(contract: VerificationContract, report: VerificationReportRecord): void {
  const raw = object(report,['childId','reportRevision','contractKey','contractDigest','author','assessment','digest']);
  const checked = object(raw.assessment,['items','outcome','unknownCriterionIds']), author = actor(raw.author);
  const rebuilt = recordVerificationReport(contract,{contractKey:raw.contractKey,items:checked.items,outcome:checked.outcome},
    {childId:raw.childId as string,reportRevision:raw.reportRevision as number,...author});
  if (!same(rebuilt,report)) fail('report_mismatch','The exact author report failed integrity validation.');
}
/** Independent records preserve both assessments. Structural separation does not prove cognitive independence. */
export function recordVerificationReview(contract: VerificationContract, report: VerificationReportRecord,
  input: unknown, context: VerificationActor, previous?: VerificationReviewRecord): VerificationReviewRecord {
  assertContract(contract); assertReport(contract,report);
  const raw = object(input,['contractKey','items','outcome','decision','reason']), reviewer = actor(context);
  if (reviewer.memberId === report.author.memberId || reviewer.invocationId === report.author.invocationId)
    fail('reviewer_mismatch','The report author cannot supply the owner’s independent assessment.');
  if (!['accept','supplement','rework'].includes(String(raw.decision))) fail('invalid_input','A report decision is required.');
  const checked = assessment(contract,{contractKey:raw.contractKey,items:raw.items,...(raw.outcome !== undefined && {outcome:raw.outcome})});
  const disagreements = checked.items.flatMap((item,index) => item.verdict === report.assessment.items[index]!.verdict ? [] :
    [{criterionId:item.criterionId,authorVerdict:report.assessment.items[index]!.verdict,reviewerVerdict:item.verdict}]);
  if (raw.decision === 'accept' && disagreements.length) fail('review_disagreement','Resolve each disagreement along this child before accepting; preserve the author report.');
  const base = {childId:report.childId,reportRevision:report.reportRevision,contractKey:contract.key,contractDigest:contract.digest,
    reportDigest:report.digest,reviewer,assessment:checked,decision:raw.decision as VerificationReviewInput['decision'],
    reason:text(raw.reason),disagreements};
  return replay({...base,digest:hash(base)},previous);
}

/** Only an additional guard: never authorizes public delivery, workspace access, retry or release. */
export function evaluateVerificationGates(contract: VerificationContract | undefined,
  report: VerificationReportRecord | undefined, review: VerificationReviewRecord | undefined,
  context: VerificationGateContext): VerificationGateResult {
  const result = (status: VerificationGateResult['status'], blockers: string[]): VerificationGateResult =>
    freeze({scope:'verification_only',status,blockers});
  if (!contract) {
    if (report || review) fail('contract_required','Verification records have no frozen contract.');
    return result('not_applicable',[]);
  }
  assertContract(contract);
  const ctx = object(context,['mode','requiredOutcome','project']);
  if (!['ordinary','project'].includes(String(ctx.mode)) || ctx.requiredOutcome !== undefined && ctx.requiredOutcome !== 'passed')
    fail('invalid_input','Unknown verification gate policy.');
  if (ctx.mode === 'ordinary' && ctx.project !== undefined) fail('invalid_input','Unexpected project gates.');
  if (!report) return result('blocked',['report_missing']);
  assertReport(contract,report);
  if (!review) return result('blocked',['owner_review_missing']);
  const rawReview = object(review,['childId','reportRevision','contractKey','contractDigest','reportDigest','reviewer',
    'assessment','decision','reason','disagreements','digest']);
  const reviewed = object(rawReview.assessment,['items','outcome','unknownCriterionIds']);
  const rebuilt = recordVerificationReview(contract,report,{contractKey:rawReview.contractKey,items:reviewed.items,
    outcome:reviewed.outcome,decision:rawReview.decision,reason:rawReview.reason},actor(rawReview.reviewer));
  if (!same(rebuilt,review)) fail('report_mismatch','Review does not bind this exact author report.');
  const blockers: string[] = [];
  if (review.decision !== 'accept') blockers.push('owner_not_accepted');
  if (review.disagreements.length) blockers.push('criterion_disagreement');
  if (ctx.requiredOutcome === 'passed' && report.assessment.outcome !== 'passed') blockers.push('required_outcome_not_passed');
  if (ctx.mode === 'project') {
    const gates = object(ctx.project,['mapping','test','processExit','snapshot','requiredReads']);
    if (gates.mapping === 'unmapped') {
      object(gates,['mapping']); blockers.push('project_evidence_unmapped');
    } else if (gates.mapping === 'mapped-v1') {
      for (const name of ['test','processExit','snapshot','requiredReads'] as const) {
        const gate = object(gates[name],['state','evidenceIds']);
        if (!['passed','failed','unknown'].includes(String(gate.state)) || !Array.isArray(gate.evidenceIds) || gate.evidenceIds.length > 64)
          fail('invalid_input','Project evidence gate is malformed.');
        const ids = Array.from(gate.evidenceIds as unknown[]).map(id => text(id,200));
        if (new Set(ids).size !== ids.length) fail('invalid_input','Duplicate project evidence.');
        if (gate.state !== 'passed') blockers.push(`project_${name}_${gate.state}`);
        else if (!ids.length) blockers.push(`project_${name}_evidence_missing`);
      }
    } else fail('invalid_input','Unknown project evidence mapping.');
    if (report.assessment.outcome !== 'passed') blockers.push('project_criteria_not_passed');
  }
  return result(blockers.length ? 'blocked' : 'pass',blockers);
}
