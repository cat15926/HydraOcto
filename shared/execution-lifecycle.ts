/** R4 is opt-in; capability-v1 diagnostics alone never enable this policy. */
export const executionClosePolicy = 'drain-v1' as const;
export const executionFenceGraceMs = 15_000;
export type ExecutionClosePolicy = typeof executionClosePolicy;
export type ExecutionStopReason = 'user_cancel' | 'service_stop' | 'execution_deadline' | 'execution_stalled' | 'gateway_grace' |
  'external_abort' | 'control_lost' | 'persistence_failed' | 'resource_conflict';
export type ExecutionFenceReason = 'upstream_http' | 'unexpected_content_type' | 'response_unavailable' |
  'incomplete_stream' | 'invalid_response' | 'transport_exception' | 'request_aborted' |
  'sensitive_response' | 'prior_delivery_unresolved';
export type ExecutionSealReason = 'native_terminal' | 'adapter_finished' | 'stop_requested' | 'not_started';
export type ResourceKind = 'native' | 'host' | 'tool' | 'job';
export type BusinessState = 'not_tracked' | 'pending' | 'committed' | 'not_committed' | 'unknown';
export type LocalResourceState = 'active' | 'settled' | 'unknown' | 'transferred';
export type ResourceUnknownReason = 'control_lost' | 'exit_unconfirmed' | 'callback_unfinished' | 'evidence_unavailable';
export interface ExecutionCloseIdentity {
  invocationId: string; contractId: string; lifecycleId: string;
  sourceRevision: number; cancelRevision: number;
}
/** Opaque platform-generated IDs only. No command, path, request body or provider error text. */
export interface ExecutionResource {
  id: string; kind: ResourceKind;
  /** not_tracked does NOT mean this resource has no side effects. */
  business: 'tracked' | 'not_tracked';
}
export type ResourceConfirmation = {
  evidenceId: string;
  proof: 'not_started' | 'native_tree_exit' | 'host_tree_exit' | 'host_request_settled' | 'tool_callback_settled' | 'managed_job_exit';
  business?: 'committed' | 'not_committed' | 'unknown';
};
/** Trusted integration must verify a durable owner acceptance before transferring. */
export interface ManagedJobOwnerReceipt {
  id:string;policy:'drain-v1';identity:ExecutionCloseIdentity;managedJobId:string;ownerId:'project-preview-manager';
  grantRevision:number;grantDigest:string;createdAt:string;
}
export interface ManagedJobTransfer { evidenceId: string; managedJobId: string; ownerId: string }
export interface ResourceObservation extends ExecutionResource {
  local: LocalResourceState; businessState: BusinessState;
  /** An admitted lane may be skipped only while this dispatch proof is absent. */
  startedEvidenceId?:string;
  confirmation?: ResourceConfirmation; transfer?: ManagedJobTransfer;
  unknownReason?: ResourceUnknownReason;
}
export interface ExecutionCloseObservation {
  policy: ExecutionClosePolicy; identity: ExecutionCloseIdentity;
  phase: 'active' | 'fenced' | 'stopping' | 'draining' | 'closed' | 'quarantined';
  fencedAt?: number; fenceReason?: ExecutionFenceReason;
  stoppedAt?: number; stopReason?: ExecutionStopReason;
  sealedAt?: number; sealReason?: ExecutionSealReason;
  nativeTerminalAt?: number;
  persistenceFailed: boolean;
  noExecutionStartedEvidenceId?: string;
  resources: ResourceObservation[];
}
export interface ExecutionCloseReceipt extends ExecutionCloseObservation {
  phase: 'closed' | 'quarantined'; closedAt: number;
  /** Local execution completion, not a claim about business correctness or no writes. */
  localSettled: boolean;
  protectedResourceIds: string[];
  protectedBusinessIds: string[];
  /** Necessary integration gate only. This object does not release a VM lease. */
  releaseEligible: boolean;
  closePersisted: boolean;
  quarantineReason?: 'forced_unknown' | 'resource_unknown' | 'business_unknown' | 'missing_start_proof' | 'persistence_failed';
}
export type ExecutionLifecycleEvent = {
  policy: ExecutionClosePolicy; identity: ExecutionCloseIdentity; sequence: number; at: number;
} & (
  {type:'opened'} |
  {type:'resource_started'; resource:ExecutionResource} |
  {type:'resource_dispatch_started';resourceId:string;evidenceId:string} |
  {type:'resource_settled'; resourceId:string; confirmation:ResourceConfirmation} |
  {type:'resource_unknown'; resourceId:string; reason:ResourceUnknownReason} |
  {type:'resource_transferred'; resourceId:string; transfer:ManagedJobTransfer} |
  {type:'fenced'; reason:ExecutionFenceReason; graceMs:typeof executionFenceGraceMs} |
  {type:'stop_requested'; reason:ExecutionStopReason} |
  {type:'sealed'; reason:ExecutionSealReason} |
  {type:'native_terminal_observed'} |
  {type:'not_started'; evidenceId:string} |
  {type:'quarantined'; reason:ResourceUnknownReason} |
  // Facts prepared for a close. A stored event alone must not bypass the integration gate.
  {type:'close_recorded'; localSettled:boolean; protectedResourceIds:string[]; protectedBusinessIds:string[]}
);
export type TicketTransition = 'applied' | 'replayed' | 'ignored_closed' | 'unconfirmed';
export interface ExecutionResourceTicket {
  readonly id: string;
  /** Records a real dispatch attempt; it is not permission to begin new work. */
  started(evidenceId:string):TicketTransition;
  confirm(proof: ResourceConfirmation): TicketTransition;
  markUnknown(reason: ResourceUnknownReason): TicketTransition;
  transfer(proof: ManagedJobTransfer): TicketTransition;
}
export interface ExecutionLifecycle {
  readonly identity: Readonly<ExecutionCloseIdentity>;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  begin(resource: ExecutionResource): ExecutionResourceTicket;
  fence(reason: ExecutionFenceReason): boolean;
  requestStop(reason: ExecutionStopReason): boolean;
  seal(reason: ExecutionSealReason): boolean;
  confirmNoExecutionStarted(evidenceId: string): void;
  /** Bound caller has lost its control/exit channel; never manufactures resource exits. */
  quarantine(reason: ResourceUnknownReason): void;
  /** Seals admission, then waits for tickets. It never turns a timeout into an exit proof. */
  close(): Promise<ExecutionCloseReceipt>;
  snapshot(): ExecutionCloseObservation;
}
