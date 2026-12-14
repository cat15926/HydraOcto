import type {VerificationContract, VerificationDelegation, VerificationMaterialSet, VerificationReportRecord, VerificationReviewRecord} from './verification.js';
export type ObligationState = 'open' | 'delegated' | 'waiting' | 'delivery_pending' | 'awaiting_acceptance' | 'delivered' | 'blocked' | 'cancelled';
export interface ObligationEndpoint {
  memberId: string;
  instanceId: string;
  generation: number;
}
export interface ObligationDelegation {
  obligationId: string;
  version: string;
  acceptance: string;
  requiredOutcome?: 'passed';
  verification?: VerificationDelegation;
}
/** Input for the opt-in atomic follow-up contract; resolved identities are persisted separately. */
export interface ObligationDelegationInput {
  obligationId?: string;
  goal?: string;
  version?: string;
  acceptance: string;
  requiredOutcome?: 'passed';
  verification?: VerificationDelegation;
}
export type ObligationVersionBasis =
  | { kind: 'request'; sourceId: string; revision: number; digest: string }
  | { kind: 'member' }
  | { kind: 'project_snapshot'; snapshotSha256: string };
export interface ReportDraft {
  operationId: string;
  invocationId: string;
  version: string;
  savedAt: string;
  summary: string;
  content?: string;
  findings?: string[];
}
export interface ObligationReport {
  /** Full text and correction list belong to this exact edition. */
  content?: string;
  findings?: string[];
  verification?: VerificationReportRecord;
  /** Present only for the explicit same-child continuation contract. */
  round?: number;
  /** Monotonic submission edition; corrections before return retain prior payloads. */
  submissionRevision?: number;
  /** Conclusion about the checked object, distinct from report completion or the owner's acceptance. */
  outcome: 'passed' | 'failed' | 'blocked';
  version: string;
  summary: string;
  invocationId: string;
  evidenceIds: string[];
  authority: 'member' | 'project_test';
  submittedAt?: string;
}
export interface ObligationReportReceipt {
  reportRevision: number;
  report: ObligationReport;
  submittedAt: string;
  returnSourceId: string;
  /** Frozen return identity, only used to restore a missing, never-consumed delivery. */
  returnDeliveryId?: string;
  returnSourceRevision?: number;
  returnSourceDigest?: string;
  deliveredAt?: string;
  decision?: {verification?: VerificationReviewRecord; kind:'accept'|'supplement'|'rework'; reason:string; reviewedOutcome?:ObligationReport['outcome']; invocationId:string; decidedAt:string};
}
export interface ObligationWaitPlan {
  currentStatus: string;
  resumeAction: string;
  deadlineBasis: 'user_deadline' | 'member_checkpoint';
  deadlineReason: string;
}
export interface ObligationWait {
  plan?: ObligationWaitPlan;
  followupPolicy?: 'atomic-followup-v1';
  /** Accurate source which registered this wait, retained across subsequent wakes. */
  sourceId?: string;
  kind?: 'event' | 'timer';
  /** The member who must receive the result, even after a restart. */
  returnTo?: ObligationEndpoint;
  ownerRevision?: number;
  firedAt?: string;
  /** What actually ended this wait. A deadline is not evidence that the event succeeded. */
  resolution?: { kind: 'event' | 'timer' | 'timeout'; at: string; sourceId: string };
  id: string;
  condition: string;
  deadline: string;
  signal?: { requestId: string; summary: string; receivedAt: string; origin?: 'user_observation' | 'platform_ci' };
}
export interface ExternalTarget { id:string; title:string }
export interface ExternalScope { conversationId:string; memberId:string; instanceId:string; targets:ExternalTarget[] }
export interface ExternalOperation {
  id:string;
  target:ExternalTarget;
  sourceRevision:number;
  instanceId:string;
  stage:'approval'|'approved'|'unknown'|'recorded';
  approvedAt?:string;
  issuedBy?:string;
  checkedBy?:string;
  receipt?:string;
}
export interface Obligation {
  verificationPolicy?: 'verification-v1';
  verification?: VerificationContract;
  verificationMaterials?: VerificationMaterialSet;
  /** Platform registration for an explicit user request; never model acceptance evidence. */
  guardOrigin?: { kind: 'user_request'; messageId: string; sourceRevision: number; sourceDigest: string };
  followupPolicy?: 'atomic-followup-v1';
  /** New sources explicitly require the owner to assess the checked object when accepting a report. */
  reportOutcomeReviewPolicy?: 'explicit-v1';
  toolGuidancePolicy?: 'capability-v1';
  reportContinuationPolicy?: 'same-child-v1';
  actionCustodyPolicy?: 'exact-action-v1';
  actionAttentionIds?: string[];
  /** Explicit post-accept continuation count across all children of this root. */
  reportContinuationCount?: number;
  /** Initial report round is 1; accepting a report never rewrites its round. */
  reportRound?: number;
  reportContinuations?: {
    round: number;
    fromReportRevision: number;
    sourceId: string;
    previousSourceId: string;
    requesterInvocationId: string;
    reason: string;
    startedAt: string;
  }[];
  responsibilityReferencePolicy?: 'bound-v1';
  waitPresentationPolicy?: 'explicit-v1' | 'explicit-v2';
  externalOperation?:ExternalOperation;
  id: string;
  conversationId: string;
  parentId?: string;
  taskId?: string;
  ownerRevision?: number;
  owner: ObligationEndpoint;
  returnTo?: ObligationEndpoint;
  goal: string;
  acceptance: string;
  acceptBy: 'delivery' | 'user' | 'report';
  userAcceptance?: {sourceRevision: number; quote: string} & (
    {messageId: string; taskId?: never} | {taskId: string; messageId?: never}
  );
  state: ObligationState;
  originSourceId: string;
  originInvocationId: string;
  currentSourceId: string;
  /** Each committed wake owns a separate source and never reuses the original authority. */
  wakeSourceId?: string;
  version?: string;
  versionBasis?: ObligationVersionBasis;
  projectReview?: true;
  testArgv?: string[];
  report?: ObligationReport;
  /** Append-only submitted payloads for atomic follow-up reports. */
  reportSubmissions?: ObligationReport[];
  reportAcceptancePolicy?: 'owner-review-v1';
  reportReceipts?: ObligationReportReceipt[];
  /** Source of the current report edition, including the exact project review grant on rework. */
  reportSourceId?: string;
  /** Exact public assignment, including when the member supplied a version label. */
  reviewOrigin?: {sourceRevision:number; sourceDigest:string};
  /** Explicit re-attempts of an undelivered review retain the original assignment and version. */
  reportRetries?: {previousSourceId:string;sourceId:string;requesterInvocationId:string;reason:string;startedAt:string}[];
  requiredOutcome?: 'passed';
  wait?: ObligationWait;
  waitCount?: number;
  activeGroupId?: string;
  decisionRoundId?: string;
  groupCount?: number;
  delivery?: { invocationId: string; summary: string; publication?: 'exact'; messageId?: string; packageEdition?: string; finalReplyMarker?: string };
  /** A failed report may still have one intentional return to the owner. */
  blockedReturnSourceId?: string;
  itemEvidenceSupplements?: {sourceId:string;revision:number;digest:string;content:string}[];
  reminderCount: number;
  reason?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Included only in the operator's live conversation view. Commands recheck every condition. */
export interface OperatorObligation extends Obligation {
  /** Never a submitted report or proof of delivery. */
  reportDraft?: ReportDraft;
  recovery?: {
    retryUnavailable?: string;
    handoffTargets: ObligationEndpoint[];
    taskRevision?: number;
  };
}
