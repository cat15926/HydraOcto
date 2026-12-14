import type { ObligationEndpoint } from './obligations.js';

export type ResponsibilityActionName = 'collaboration_request' | 'obligation_report' | 'obligation_review_report' |
  'obligation_continue_report' | 'obligation_retry_report' | 'obligation_wait' | 'obligation_deliver' | 'obligation_handoff';
export type ResponsibilityActionState = 'started' | 'committed' | 'rejected' | 'unknown';
export interface ResponsibilityActionAttempt {
  id: string;
  invocationId: string;
  callId: string;
  commandKey: string;
  /** A recovered committed call can point to the original command receipt. */
  receiptCommandKey?: string;
  sourceId: string;
  sourceRevision: number;
  state: ResponsibilityActionState;
  startedAt: string;
  settledAt?: string;
  /** Durable cc_events order; timestamps are display-only and may tie or regress. */
  startedSequence?: number;
  settledSequence?: number;
  /** Fixed diagnostic identifier, never the underlying exception text. */
  errorCode?: string;
  /** A reviewed, non-reflective correction message. */
  errorDetail?: string;
}
export interface ResponsibilityAction {
  id: string;
  policy: 'exact-action-v1';
  conversationId: string;
  sourceId: string;
  sourceRevision: number;
  sourceDigest: string;
  responsibilityId?: string;
  rootId?: string;
  issuer: ObligationEndpoint;
  name: ResponsibilityActionName;
  /** Hash of the exact arguments. Argument text is not duplicated in this ledger. */
  parametersDigest: string;
  /** Exact target compatibility without storing private request text. */
  targetDigest: string;
  targetChildId?: string;
  targetMemberIds: string[];
  version?: string;
  reportRevision?: number;
  state: ResponsibilityActionState;
  attempts: ResponsibilityActionAttempt[];
  committedCommandKey?: string;
  disposition?: {
    kind: 'cancelled' | 'superseded' | 'blocked';
    invocationId: string;
    decidedAt: string;
    reason: string;
    replacementOperationId?: string;
  };
  dispositionHistory?: NonNullable<ResponsibilityAction['disposition']>[];
  createdAt: string;
  updatedAt: string;
}

/** Public projection omits internal command keys and parameter/source digests. */
export type ResponsibilityActionView = Omit<ResponsibilityAction,
  'sourceDigest' | 'parametersDigest' | 'targetDigest' | 'committedCommandKey' | 'attempts'> & {
  attempts: Omit<ResponsibilityActionAttempt, 'commandKey' | 'receiptCommandKey' | 'startedSequence' | 'settledSequence'>[];
};

export const responsibilityActionLabels: Record<ResponsibilityActionName, string> = {
  collaboration_request: '安排成员协作', obligation_report: '提交协作报告',
  obligation_review_report: '验收协作报告', obligation_continue_report: '继续补充原报告', obligation_retry_report: '沿原稿重试评审',
  obligation_wait: '登记后续等待', obligation_deliver: '提交最终结果', obligation_handoff: '交接任务责任',
};

export function unresolvedResponsibilityAction(action: Pick<ResponsibilityAction, 'state' | 'disposition'>): boolean {
  return action.state !== 'committed' && action.disposition?.kind !== 'cancelled' && action.disposition?.kind !== 'superseded';
}
