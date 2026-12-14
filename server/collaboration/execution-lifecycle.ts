import {
  executionClosePolicy, executionFenceGraceMs,
  type ExecutionCloseIdentity, type ExecutionCloseObservation, type ExecutionCloseReceipt,
  type ExecutionFenceReason, type ExecutionLifecycle, type ExecutionLifecycleEvent,
  type ExecutionResource, type ExecutionResourceTicket, type ExecutionSealReason,
  type ExecutionStopReason, type ManagedJobTransfer, type ResourceConfirmation,
  type ResourceKind, type ResourceObservation, type ResourceUnknownReason, type TicketTransition,
} from '../../shared/execution-lifecycle.js';
import {isExactResourceAdmissionDenial,resourceAdmissionStopReason} from './execution-resource-admission.js';

export interface LifecycleClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export interface LifecycleOptions {
  policy: typeof executionClosePolicy;
  identity: ExecutionCloseIdentity;
  /** One controller is reserved for one lifecycle forever; do not recycle it for another turn. */
  controller: AbortController;
  /** Synchronous durable write, normally a Store transaction. Async sinks are rejected. */
  persist(event: ExecutionLifecycleEvent): void;
  clock?: LifecycleClock;
}
const clocks: LifecycleClock = {
  now: () => Date.now(),
  setTimeout(callback, ms) { const timer=setTimeout(callback,ms);timer.unref();return timer; },
  clearTimeout(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};
const usedControllers = new WeakSet<AbortController>();
const token = (v:unknown):v is string => typeof v==='string' && /^[a-zA-Z0-9._:-]{1,200}$/.test(v);
const count = (v:unknown):v is number => Number.isSafeInteger(v) && (v as number)>=0;
const unknownReasons: ResourceUnknownReason[]=['control_lost','exit_unconfirmed','callback_unfinished','evidence_unavailable'];
const stopReasons: ExecutionStopReason[]=['user_cancel','service_stop','execution_deadline','execution_stalled','gateway_grace','external_abort','control_lost','persistence_failed','resource_conflict'];
const fenceReasons: ExecutionFenceReason[]=['upstream_http','unexpected_content_type','response_unavailable','incomplete_stream','invalid_response','transport_exception','request_aborted','sensitive_response','prior_delivery_unresolved'];
const sealReasons: ExecutionSealReason[]=['native_terminal','adapter_finished','stop_requested','not_started'];
const proofs:Record<ResourceKind,ResourceConfirmation['proof'][]>={
  native:['not_started','native_tree_exit'],host:['not_started','host_tree_exit','host_request_settled'],tool:['not_started','tool_callback_settled'],job:['not_started','managed_job_exit'],
};
function freeze<T>(value:T):T {
  if(value && typeof value==='object') { for(const child of Object.values(value)) freeze(child);Object.freeze(value); }
  return value;
}
const clone=<T>(v:T):T=>structuredClone(v);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
type EventBody = ExecutionLifecycleEvent extends infer E ? E extends ExecutionLifecycleEvent ? Omit<E,'policy'|'identity'|'sequence'|'at'> : never : never;

/** No subprocesses, retries or leases here. Integrations supply validated domain evidence. */
export function createExecutionLifecycle(options:LifecycleOptions):ExecutionLifecycle {
  const raw=options.identity;
  if(options.policy!==executionClosePolicy || !raw || !token(raw.invocationId) || !token(raw.contractId) ||
      !token(raw.lifecycleId) || !count(raw.sourceRevision) || !count(raw.cancelRevision))
    throw new Error('Invalid execution lifecycle identity or policy.');
  if(!(options.controller instanceof AbortController) || usedControllers.has(options.controller))
    throw new Error('Execution controller is already owned or invalid.');
  usedControllers.add(options.controller);
  const identity=freeze({invocationId:raw.invocationId,contractId:raw.contractId,lifecycleId:raw.lifecycleId,
    sourceRevision:raw.sourceRevision,cancelRevision:raw.cancelRevision});
  const controller=options.controller,signal=controller.signal,clock=options.clock??clocks;
  const resources=new Map<string,ResourceObservation>();
  let sequence=0, fencedAt:number|undefined, fenceReason:ExecutionFenceReason|undefined;
  let stoppedAt:number|undefined, stopReason:ExecutionStopReason|undefined;
  let sealedAt:number|undefined,sealReason:ExecutionSealReason|undefined;
  let nativeTerminalAt:number|undefined;
  let persistenceFailed=false, forcedUnknown=false, noExecutionStartedEvidenceId:string|undefined;
  let timer:unknown, timerArmed=false, finalized:ExecutionCloseReceipt|undefined;
  let closing:Promise<ExecutionCloseReceipt>|undefined,resolveClose:((r:ExecutionCloseReceipt)=>void)|undefined;
  let finishing=false;
  function clearGrace() { if(timerArmed){timerArmed=false;clock.clearTimeout(timer);timer=undefined;} }
  function abort(reason:ExecutionStopReason) {
    if(!signal.aborted) {const error=new Error('Execution lifecycle requested stop.');error.name=reason;controller.abort(error);}
  }
  function storageFailed() {
    persistenceFailed=true;forcedUnknown=true;clearGrace();
    if(stoppedAt===undefined){stoppedAt=clock.now();stopReason='persistence_failed';}
    if(sealedAt===undefined){sealedAt=clock.now();sealReason='stop_requested';}
    abort('persistence_failed');
  }
  // State and durable event share one observation; crossing a millisecond cannot change the fact.
  function write(event:EventBody,at=clock.now()):boolean {
    if(persistenceFailed)return false;
    const observation=freeze({policy:executionClosePolicy,identity,sequence:++sequence,at,...event}) as ExecutionLifecycleEvent;
    try {
      const value=options.persist(observation) as unknown;
      if(value && (typeof value==='object'||typeof value==='function') && typeof (value as {then?:unknown}).then==='function') {
        void Promise.resolve(value).catch(()=>{});
        throw new Error('Lifecycle persistence must be synchronous.');
      }
      return true;
    }catch(error) {
      // Only the exact synchronous Store refusal proves this sequence was never
      // inserted. No other error, replay mismatch or reentrant event may rewind.
      if(isExactResourceAdmissionDenial(error,observation)&&sequence===observation.sequence){sequence--;throw error;}
      storageFailed();return false;
    }
  }
  function snapshot():ExecutionCloseObservation {
    if(finalized)return clone(finalized);
    return {policy:executionClosePolicy,identity:clone(identity),phase:persistenceFailed||forcedUnknown?'quarantined':
      stopReason?'stopping':sealedAt!==undefined?'draining':fencedAt!==undefined?'fenced':'active',
      ...(fencedAt===undefined?{}:{fencedAt,fenceReason}),...(stoppedAt===undefined?{}:{stoppedAt,stopReason}),
      ...(sealedAt===undefined?{}:{sealedAt,sealReason}),persistenceFailed,
      ...(nativeTerminalAt===undefined?{}:{nativeTerminalAt}),
      ...(noExecutionStartedEvidenceId?{noExecutionStartedEvidenceId}:{}),resources:[...resources.values()].map(clone)};
  }
  function maybeFinish() {
    if(!closing || finalized || finishing)return;
    const rows=[...resources.values()];
    if(!forcedUnknown && !persistenceFailed && rows.some(r=>r.local==='active'))return;
    finishing=true;
    try {
      const protectedResourceIds=rows.filter(r=>!['settled','transferred'].includes(r.local)).map(r=>r.id);
      const protectedBusinessIds=rows.filter(r=>r.local!=='transferred' && ['pending','unknown'].includes(r.businessState)).map(r=>r.id);
      const localSettled=protectedResourceIds.length===0 && (rows.length>0 || !!noExecutionStartedEvidenceId);
      const closedAt=clock.now();
      const closePersisted=write({type:'close_recorded',localSettled,protectedResourceIds,protectedBusinessIds},closedAt);
      const releaseEligible=closePersisted && !persistenceFailed && !forcedUnknown && localSettled && !protectedBusinessIds.length;
      const quarantineReason=!releaseEligible ? persistenceFailed?'persistence_failed':forcedUnknown?'forced_unknown':
        !rows.length&&!noExecutionStartedEvidenceId?'missing_start_proof':!localSettled?'resource_unknown':'business_unknown' : undefined;
      finalized=freeze({...snapshot(),phase:releaseEligible?'closed':'quarantined',closedAt,localSettled,
        protectedResourceIds,protectedBusinessIds,closePersisted,releaseEligible,...(quarantineReason?{quarantineReason}:{})});
      clearGrace();signal.removeEventListener('abort',onAbort);resolveClose!(finalized);
    }finally{finishing=false;}
  }
  function requestStop(reason:ExecutionStopReason):boolean {
    if(!stopReasons.includes(reason))throw new Error('Invalid lifecycle stop reason.');
    if(finalized || stoppedAt!==undefined)return false;
    stoppedAt=clock.now();stopReason=reason;clearGrace();
    write({type:'stop_requested',reason},stoppedAt);
    seal('stop_requested');abort(reason);maybeFinish();return true;
  }
  function onAbort(){requestStop('external_abort');}
  function seal(reason:ExecutionSealReason):boolean {
    if(!sealReasons.includes(reason))throw new Error('Invalid lifecycle seal reason.');
    if(finalized)return false;
    if(reason==='native_terminal' && nativeTerminalAt===undefined) {
      nativeTerminalAt=clock.now();clearGrace();write({type:'native_terminal_observed'},nativeTerminalAt);
    }
    if(reason==='stop_requested' || reason==='not_started')clearGrace();
    if(sealedAt!==undefined)return false;
    sealedAt=clock.now();sealReason=reason;
    write({type:'sealed',reason},sealedAt);maybeFinish();return true;
  }
  function conflict():never {
    forcedUnknown=true;requestStop('resource_conflict');maybeFinish();
    throw new Error('Resource already has a different completion record.');
  }
  function begin(meta:ExecutionResource):ExecutionResourceTicket {
    if(finalized || sealedAt!==undefined || fencedAt!==undefined || signal.aborted || persistenceFailed)
      throw new Error('Execution no longer admits work.');
    if(!meta || !token(meta.id) || !Object.hasOwn(proofs,meta.kind) || !['tracked','not_tracked'].includes(meta.business))
      throw new Error('Invalid lifecycle resource.');
    if(resources.has(meta.id))throw new Error('Resource is already registered.');
    if(resources.size>=4096)throw new Error('Lifecycle resource limit reached.');
    const entry:ResourceObservation={id:meta.id,kind:meta.kind,business:meta.business,local:'active',businessState:meta.business==='tracked'?'pending':'not_tracked'};
    // The caller cannot start work until the synchronous registration returns.
    resources.set(entry.id,entry);
    try {
      if(!write({type:'resource_started',resource:{id:entry.id,kind:entry.kind,business:entry.business}})) {
        maybeFinish();throw new Error('Resource registration could not be confirmed.');
      }
    }catch(error){
      const reason=resourceAdmissionStopReason(error);
      if(reason){
        resources.delete(entry.id); // No ticket escaped and no dispatch occurred.
        requestStop(reason); // Failure to persist stop/seal remains unknown.
      }
      throw error;
    }
    if(signal.aborted || sealedAt!==undefined || fencedAt!==undefined) {
      entry.local='unknown';entry.unknownReason='callback_unfinished';
      if(entry.business==='tracked')entry.businessState='unknown';
      write({type:'resource_unknown',resourceId:entry.id,reason:'callback_unfinished'});maybeFinish();
      throw new Error('Resource admission ended before work could begin.');
    }
    return Object.freeze({id:entry.id,
      started(evidenceId:string):TicketTransition{
        if(finalized)return 'ignored_closed';
        if(!token(evidenceId))throw new Error('Dispatch requires an exact internal witness.');
        if(entry.startedEvidenceId===evidenceId)return 'replayed';
        if(entry.local!=='active'||entry.startedEvidenceId)return conflict();
        const recorded=write({type:'resource_dispatch_started',resourceId:entry.id,evidenceId});
        if(recorded)entry.startedEvidenceId=evidenceId;
        maybeFinish();return recorded?'applied':'unconfirmed';
      },
      confirm(input:ResourceConfirmation):TicketTransition {
        if(finalized)return 'ignored_closed';
        if(!input || !token(input.evidenceId) || !proofs[entry.kind].includes(input.proof) ||
            (entry.business==='tracked' ? !['committed','not_committed','unknown'].includes(input.business as string) : input.business!==undefined))
          throw new Error('Completion requires matching resource evidence and explicit business state.');
        if(input.proof==='not_started'&&(entry.startedEvidenceId||entry.business==='tracked'&&input.business!=='not_committed'))
          throw new Error('Dispatched work cannot use a not-started proof.');
        const proof:ResourceConfirmation={evidenceId:input.evidenceId,proof:input.proof,...(input.business?{business:input.business}:{})};
        if(entry.local==='settled' && same(entry.confirmation,proof))return 'replayed';
        if(entry.local!=='active')return conflict();
        const recorded=write({type:'resource_settled',resourceId:entry.id,confirmation:proof});
        if(recorded) {
          entry.local='settled';entry.confirmation=proof;entry.businessState=proof.business??'not_tracked';
        }
        maybeFinish();return recorded?'applied':'unconfirmed';
      },
      markUnknown(reason:ResourceUnknownReason):TicketTransition {
        if(finalized)return 'ignored_closed';
        if(!unknownReasons.includes(reason))throw new Error('Invalid resource uncertainty reason.');
        if(entry.local==='unknown' && entry.unknownReason===reason)return 'replayed';
        if(entry.local!=='active')return conflict();
        const recorded=write({type:'resource_unknown',resourceId:entry.id,reason});
        if(recorded) {
          entry.local='unknown';entry.unknownReason=reason;
          if(entry.business==='tracked')entry.businessState='unknown';
        }
        maybeFinish();return recorded?'applied':'unconfirmed';
      },
      transfer(input:ManagedJobTransfer):TicketTransition {
        if(finalized)return 'ignored_closed';
        if(entry.kind!=='job' || !input || !token(input.evidenceId)||!token(input.managedJobId)||!token(input.ownerId))
          throw new Error('Only a managed job can transfer to an evidenced owner.');
        const proof:ManagedJobTransfer={evidenceId:input.evidenceId,managedJobId:input.managedJobId,ownerId:input.ownerId};
        if(entry.local==='transferred' && same(entry.transfer,proof))return 'replayed';
        if(entry.local!=='active')return conflict();
        if(fencedAt!==undefined || stoppedAt!==undefined || signal.aborted || persistenceFailed)
          throw new Error('Stopped or fenced work cannot transfer ownership.');
        const recorded=write({type:'resource_transferred',resourceId:entry.id,transfer:proof});
        if(recorded) {entry.local='transferred';entry.transfer=proof;}
        maybeFinish();return recorded?'applied':'unconfirmed';
      },
    });
  }
  const api:ExecutionLifecycle={identity,controller,signal,begin,requestStop,seal,
    fence(reason) {
      if(!fenceReasons.includes(reason))throw new Error('Invalid gateway fence reason.');
      if(finalized || fencedAt!==undefined || sealedAt!==undefined)return false;
      fencedAt=clock.now();fenceReason=reason;
      if(write({type:'fenced',reason,graceMs:executionFenceGraceMs},fencedAt) && stoppedAt===undefined && sealedAt===undefined && !signal.aborted) {
        timerArmed=true;timer=clock.setTimeout(()=>{
          if(!timerArmed || finalized || stoppedAt!==undefined || nativeTerminalAt!==undefined)return;
          timerArmed=false;timer=undefined;requestStop('gateway_grace');
        },executionFenceGraceMs);
      }
      maybeFinish();return true;
    },
    confirmNoExecutionStarted(evidenceId) {
      if(finalized)throw new Error('Lifecycle is already closed.');
      if(!token(evidenceId) || resources.size || fencedAt!==undefined)throw new Error('No-start proof conflicts with registered execution.');
      if(noExecutionStartedEvidenceId===evidenceId)return;
      if(noExecutionStartedEvidenceId)throw new Error('No-start proof is already recorded.');
      if(write({type:'not_started',evidenceId}))noExecutionStartedEvidenceId=evidenceId;
      seal('not_started');maybeFinish();
    },
    quarantine(reason) {
      if(!unknownReasons.includes(reason))throw new Error('Invalid lifecycle uncertainty reason.');
      if(finalized || forcedUnknown)return;
      forcedUnknown=true;write({type:'quarantined',reason});requestStop('control_lost');maybeFinish();
    },
    close() {
      if(closing)return closing;
      closing=new Promise(resolve=>{resolveClose=resolve;});
      seal('adapter_finished');maybeFinish();return closing;
    },snapshot,
  };
  signal.addEventListener('abort',onAbort,{once:true});
  write({type:'opened'});
  if(signal.aborted)onAbort();
  return Object.freeze(api);
}
