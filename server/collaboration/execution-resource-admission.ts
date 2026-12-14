import type {ExecutionLifecycleEvent} from '../../shared/execution-lifecycle.js';

type AdmissionEvent=Extract<ExecutionLifecycleEvent,{type:'resource_started'}>;
type StopReason='user_cancel'|'external_abort';
const denied=new WeakMap<Error,{event:AdmissionEvent;reason:StopReason}>();

/** Internal, synchronous, write-before-side-effect refusal. The Store may issue
 * this only before inserting the event, after exact identity and replay checks.
 * A transaction/rollback failure replaces it with an ordinary storage error. */
export function rejectExecutionResourceAdmission(event:AdmissionEvent,reason:StopReason):never {
  const error=new Error('Stopped execution cannot admit another resource.');
  denied.set(error,{event,reason});
  throw error;
}

export function isExactResourceAdmissionDenial(error:unknown,event:ExecutionLifecycleEvent):boolean {
  return error instanceof Error&&event.type==='resource_started'&&denied.get(error)?.event===event;
}

export function resourceAdmissionStopReason(error:unknown):StopReason|undefined {
  return error instanceof Error?denied.get(error)?.reason:undefined;
}
