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
}
export interface ObligationReport {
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
  deliveredAt?: string;
  decision?: {kind:'accept'|'supplement'|'rework'; reason:string; invocationId:string; decidedAt:string};
}
export interface ObligationWait {
  kind?: 'event' | 'timer';
  /** The member who must receive the result, even after a restart. */
  returnTo?: ObligationEndpoint;
  ownerRevision?: number;
  firedAt?: string;
  id: string;
  condition: string;
  deadline: string;
  signal?: { requestId: string; summary: string; receivedAt: string };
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
  projectReview?: true;
  testArgv?: string[];
  report?: ObligationReport;
  reportAcceptancePolicy?: 'owner-review-v1';
  reportReceipts?: ObligationReportReceipt[];
  /** Source of the current report edition, including the exact project review grant on rework. */
  reportSourceId?: string;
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
  recovery?: {
    retryUnavailable?: string;
    handoffTargets: ObligationEndpoint[];
    taskRevision?: number;
  };
}
