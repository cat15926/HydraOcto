/** Opt-in semantic verification; never required for ordinary questions or creation. */
export type VerificationOutcome = 'passed' | 'failed' | 'blocked';
export type VerificationVerdict = 'met' | 'not_met' | 'unknown';
export interface VerificationProposal {
  subject: string;
  criteria: readonly { description: string }[];
}
/** Explicit selection of platform-listed, fully delivered public text materials. */
export interface VerificationDelegation extends VerificationProposal { materials?: readonly string[] }
export interface VerificationMaterial {
  kind: 'source' | 'message';
  id: string;
  revision: number;
  digest: string;
  content: string;
}
export interface VerificationMaterialSet {
  policy: 'public-text-v1';
  conversationId: string;
  capturedInvocationId: string;
  manifestId: string;
  items: readonly VerificationMaterial[];
  digest: string;
}
export interface VerificationInputSnapshot {
  contract: VerificationContract;
  materials: VerificationMaterialSet;
}
/** Structurally compatible with ObligationVersionBasis; resolved by the platform. */
export type VerificationSourceBasis =
  | { kind: 'request'; sourceId: string; revision: number; digest: string }
  | { kind: 'member' }
  | { kind: 'project_snapshot'; snapshotSha256: string };
export interface VerificationFreezeContext {
  policy?: 'verification-v1';
  childId: string;
  sourceVersion: string;
  sourceBasis: VerificationSourceBasis;
  /** Hash of the frozen material/visible references, resolved by the platform, not the report invocation's new prompt. */
  materialDigest: string;
}
export interface VerificationCriterion { readonly id: string; readonly description: string }
export interface VerificationContract {
  readonly policy: 'verification-v1';
  readonly childId: string;
  /** Platform-owned monotonic revision, changed only when the frozen meaning/source changes. */
  readonly revision: number;
  readonly subject: string;
  readonly sourceVersion: string;
  readonly sourceBasis: Readonly<VerificationSourceBasis>;
  readonly materialDigest: string;
  readonly criteria: readonly VerificationCriterion[];
  /** A short platform-generated handle the member copies from the received contract. */
  readonly key: string;
  /** Integrity and version binding, not proof of factual truth or authenticity. */
  readonly digest: string;
}
export interface VerificationEvidenceRef {
  kind: 'message' | 'factor' | 'artifact' | 'tool' | 'source';
  id: string;
  locator?: string;
}
export interface VerificationAssessmentItem {
  criterionId: string;
  verdict: VerificationVerdict;
  rationale: string;
  /** The caller must resolve existence, visibility, provenance and version before saving. */
  evidenceRefs?: readonly VerificationEvidenceRef[];
}
export interface VerificationAssessmentInput {
  contractKey: string;
  items: readonly VerificationAssessmentItem[];
  /** Optional redundancy; if supplied it must exactly match the AND aggregation. */
  outcome?: VerificationOutcome;
}
export interface VerificationAssessment {
  readonly items: readonly Readonly<VerificationAssessmentItem>[];
  readonly outcome: VerificationOutcome;
  /** Retained even when another failed criterion makes the overall result failed. */
  readonly unknownCriterionIds: readonly string[];
}
export interface VerificationActor { memberId: string; invocationId: string }
export interface VerificationReportContext extends VerificationActor { childId: string; reportRevision: number }
export interface VerificationReportRecord {
  readonly childId: string;
  readonly reportRevision: number;
  readonly contractKey: string;
  readonly contractDigest: string;
  readonly author: Readonly<VerificationActor>;
  readonly assessment: VerificationAssessment;
  readonly digest: string;
}
export interface VerificationReviewInput extends VerificationAssessmentInput {
  decision: 'accept' | 'supplement' | 'rework';
  reason: string;
}
export interface VerificationDisagreement {
  readonly criterionId: string;
  readonly authorVerdict: VerificationVerdict;
  readonly reviewerVerdict: VerificationVerdict;
}
export interface VerificationReviewRecord {
  readonly childId: string;
  readonly reportRevision: number;
  readonly contractKey: string;
  readonly contractDigest: string;
  readonly reportDigest: string;
  readonly reviewer: Readonly<VerificationActor>;
  readonly assessment: VerificationAssessment;
  readonly decision: VerificationReviewInput['decision'];
  readonly reason: string;
  readonly disagreements: readonly VerificationDisagreement[];
  readonly digest: string;
}
/** Internal platform facts, NOT tool input and NOT member self-assessment. */
export interface VerificationMachineGate {
  state: 'passed' | 'failed' | 'unknown';
  evidenceIds: readonly string[];
}
export type VerificationProjectGates =
  | { mapping: 'unmapped' }
  | { mapping: 'mapped-v1'; test: VerificationMachineGate; processExit: VerificationMachineGate;
      snapshot: VerificationMachineGate; requiredReads: VerificationMachineGate };
export type VerificationGateContext =
  | { mode: 'ordinary'; requiredOutcome?: 'passed' }
  | { mode: 'project'; requiredOutcome?: 'passed'; project: VerificationProjectGates };
export interface VerificationGateResult {
  readonly scope: 'verification_only';
  readonly status: 'not_applicable' | 'pass' | 'blocked';
  readonly blockers: readonly string[];
}
export type VerificationErrorCode =
  | 'invalid_input' | 'unsupported_policy' | 'contract_required' | 'contract_removal'
  | 'contract_mismatch' | 'contract_corrupt' | 'criteria_mismatch' | 'outcome_mismatch'
  | 'report_mismatch' | 'reviewer_mismatch' | 'review_disagreement' | 'idempotency_conflict';
