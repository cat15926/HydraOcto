import {randomUUID} from 'node:crypto';
import type {ExecutionCloseReceipt,ExecutionResourceTicket} from '../../shared/execution-lifecycle.js';
import type {ExecutionContractSnapshot} from '../../shared/collaboration.js';
import type {CollaborationStore} from './store.js';
import {createExecutionLifecycle} from './execution-lifecycle.js';
import {RuntimeOutcomeUnknown} from './runtime-common.js';

/** Owns Engine lanes; native exits remain facts supplied by the native adapters. */
export class ExecutionCloseCoordinator {
  readonly lifecycle;
  private post:ExecutionResourceTicket;
  private postStarted=false;
  private preflight:ExecutionResourceTicket;
  private preflightSettled=false;
  private deferred:Array<(receipt:ExecutionCloseReceipt)=>Promise<void>>=[];
  private closing?:Promise<void>;
  constructor(private store:CollaborationStore,readonly id:string,contract:ExecutionContractSnapshot,controller:AbortController){
    const identity={invocationId:id,contractId:contract.id,lifecycleId:randomUUID(),sourceRevision:contract.sourceRevision??1,cancelRevision:store.invocation(id).cancelRevision??0};
    store.openExecutionClose(id,identity);
    this.lifecycle=createExecutionLifecycle({policy:'drain-v1',identity,controller,persist:event=>store.recordExecutionCloseEvent(id,event)});
    this.preflight=this.lifecycle.begin({id:'engine-preflight:'+randomUUID(),kind:'tool',business:'not_tracked'});
    this.preflight.started('preflight-dispatch:'+randomUUID());
    // Native terminal seals admission. This explicit lane must exist before native invocation.
    this.post=this.lifecycle.begin({id:'engine-postprocess:'+randomUUID(),kind:'tool',business:'not_tracked'});
  }
  preflightDone(){if(!this.preflightSettled){this.preflightSettled=true;this.preflight.confirm({proof:'tool_callback_settled',evidenceId:'preflight-settled:'+randomUUID()});}}
  deferRelease=(release:(receipt:ExecutionCloseReceipt)=>Promise<void>)=>{
    if(this.closing)throw new Error('Execution close already started.');
    this.deferred.push(release);
  };
  async work<T>(label:string,perform:()=>Promise<T>):Promise<T>{
    const ticket=this.lifecycle.begin({id:label+':'+randomUUID(),kind:'tool',business:'not_tracked'});
    ticket.started(label+'-dispatch:'+randomUUID());
    try{return await perform();}
    finally{ticket.confirm({proof:'tool_callback_settled',evidenceId:label+'-settled:'+randomUUID()});}
  }
  async postprocess<T>(perform:()=>Promise<T>):Promise<T>{
    this.postStarted=true;this.post.started('postprocess-dispatch:'+randomUUID());
    try{return await perform();}
    finally{this.post.confirm({proof:'tool_callback_settled',evidenceId:'postprocess-settled:'+randomUUID()});}
  }
  /** Any unobserved lane keeps protection; the grace period is never an exit proof. */
  close():Promise<void>{return this.closing??=(async()=>{
    this.preflightDone();
    if(!this.postStarted)this.post.confirm({proof:'not_started',evidenceId:'postprocess-skipped:'+randomUUID()});
    this.lifecycle.seal('adapter_finished');
    let timer:ReturnType<typeof setTimeout>|undefined;
    const closing=this.lifecycle.close();
    timer=setTimeout(()=>this.lifecycle.quarantine('callback_unfinished'),5000);timer.unref();
    let receipt:ExecutionCloseReceipt;
    try{receipt=await closing;}finally{clearTimeout(timer);}
    let permit;try{permit=this.store.commitExecutionClose(this.id,receipt);}catch{throw new RuntimeOutcomeUnknown('完整收尾回执尚不能授权释放，原执行保护继续保留。');}
    if(!receipt.releaseEligible||!permit){
      // Retain the original lock. No callback is allowed to release under an unknown receipt.
      throw new RuntimeOutcomeUnknown('本轮执行收尾未全部确认，原执行保护继续保留。');
    }
    let released=false;
    try{
      for(const release of this.deferred)await release(receipt);
      released=true;
    }catch{throw new RuntimeOutcomeUnknown('原执行释放未全部确认，继续保留保护。');}
    finally{this.store.recordExecutionLeaseReleased(this.id,permit,released);}
    if(!released)throw new RuntimeOutcomeUnknown('原项目执行租约释放尚未确认。');
  })();}
}
