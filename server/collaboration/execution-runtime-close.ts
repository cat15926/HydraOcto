import type {RuntimeRequest} from '../../shared/collaboration.js';

/** A policy marker without the exact Engine-owned signal is not executable. */
export function runtimeLifecycle(request:RuntimeRequest){
  if(request.executionClosePolicy!=='drain-v1')return;
  const lifecycle=request.executionLifecycle;
  if(!lifecycle||lifecycle.identity.invocationId!==request.invocationId||lifecycle.signal!==request.signal)
    throw new Error('The exact execution lifecycle is unavailable.');
  return lifecycle;
}

/** New policy stops the original Engine controller. Legacy keeps its private deadline. */
export function runtimeDeadline(request:RuntimeRequest,timeoutMs:number|undefined){
  const lifecycle=runtimeLifecycle(request);
  if(timeoutMs===undefined) {
    if(!lifecycle||request.progressPolicy!=='adaptive-v1')throw new Error('Missing runtime deadline.');
    return {signal:lifecycle.signal,expired:()=>false,dispose:()=>{}};
  }
  if(!lifecycle){
    const timeout=AbortSignal.timeout(timeoutMs),signal=AbortSignal.any([request.signal,timeout]);
    return {signal,expired:()=>timeout.aborted&&timeout.reason===signal.reason,dispose:()=>{}};
  }
  let expired=false;
  const timer=setTimeout(()=>{expired=true;lifecycle.requestStop('execution_deadline');},timeoutMs);timer.unref();
  return {signal:lifecycle.signal,expired:()=>expired,dispose:()=>clearTimeout(timer)};
}
