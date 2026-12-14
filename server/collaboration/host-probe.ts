import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import type {ExecutionLifecycle} from '../../shared/execution-lifecycle.js';
import {drainDetachedProcess} from './host-process-close.js';
import {RuntimeOutcomeUnknown} from './runtime-common.js';

export interface HostProbeScope {signal?:AbortSignal; executionLifecycle?:ExecutionLifecycle}
interface Options {cwd?:string;env?:NodeJS.ProcessEnv;timeout?:number;maxBuffer?:number;signal?:AbortSignal;remote?:boolean}
interface Observer {started():void;settled(started:boolean):void;unknown():void}
export class HostProbeError extends Error {
  constructor(readonly code:number|string|null,readonly stdout:string,readonly stderr:string){super('Host preparation command did not complete successfully.');}
}

/** Capture output only after the exact detached child closed AND its process group drained.
 * Abort/error callbacks alone are never process exit evidence. Remote control failures remain
 * unknown even when the local transport exits: they do not prove the remote command exited. */
function execute(command:string,args:string[],options:Options,observer:Observer):Promise<{stdout:string;stderr:string}> {
  return new Promise((resolve,reject)=>{
    let child:ReturnType<typeof spawn>,started=false,finished=false,stopping=false;
    let stdout='',stderr='',bytes=0,error:Error|undefined;
    let timeout:ReturnType<typeof setTimeout>|undefined,force:ReturnType<typeof setTimeout>|undefined,limit:ReturnType<typeof setTimeout>|undefined;
    const finish=(unknown:boolean,code:number|string|null)=>{
      if(finished)return;finished=true;
      clearTimeout(timeout);clearTimeout(force);clearTimeout(limit);options.signal?.removeEventListener('abort',abort);
      if(unknown){try{observer.unknown();}catch{/* persistence loss never grants release */}reject(new RuntimeOutcomeUnknown('宿主准备进程或远端命令退出尚未确认，保留原执行保护。'));return;}
      try{observer.settled(started);}catch{reject(new RuntimeOutcomeUnknown('宿主准备退出记录未能保存，保留原执行保护。'));return;}
      if(error)reject(error);else if(code!==0)reject(new HostProbeError(code,stdout,stderr));else resolve({stdout,stderr});
    };
    const kill=(signal:NodeJS.Signals)=>{try{if(child.pid&&process.platform!=='win32')process.kill(-child.pid,signal);else child.kill(signal);}catch{/* close/group evidence still required */}};
    const stop=(reason:Error)=>{
      error??=reason;if(stopping||finished)return;stopping=true;kill('SIGTERM');
      force=setTimeout(()=>kill('SIGKILL'),750);
      // This bounds the wait, not the proof. An unobserved close remains unknown.
      limit=setTimeout(()=>finish(true,null),3500);
    };
    const abort=()=>stop(new HostProbeError('ABORT_ERR','',''));
    if(options.signal?.aborted){observer.settled(false);reject(new HostProbeError('ABORT_ERR','',''));return;}
    try{child=spawn(command,args,{cwd:options.cwd,env:options.env,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});}
    catch(cause){observer.settled(false);reject(cause);return;}
    child.once('spawn',()=>{started=true;try{observer.started();}catch{stop(new RuntimeOutcomeUnknown('宿主准备启动记录未能保存。'));}});
    child.once('error',cause=>{error=new HostProbeError((cause as NodeJS.ErrnoException).code??'EIO','','');if(child.pid)stop(error);});
    const receive=(stream:'stdout'|'stderr',data:string)=>{
      bytes+=Buffer.byteLength(data);if(bytes>(options.maxBuffer??1024*1024)){stop(new HostProbeError('MAX_BUFFER','',''));return;}
      if(stream==='stdout')stdout+=data;else stderr+=data;
    };
    child.stdout!.setEncoding('utf8');child.stderr!.setEncoding('utf8');
    child.stdout!.on('data',data=>receive('stdout',data));child.stderr!.on('data',data=>receive('stderr',data));
    child.once('close',(code,signal)=>{void (async()=>{
      const gone=!started&&!child.pid?true:await drainDetachedProcess(child.pid);
      finish(!gone||(!!options.remote&&started&&(!!error||code!==0||signal!==null)),code);
    })().catch(()=>finish(true,null));});
    options.signal?.addEventListener('abort',abort,{once:true});if(options.signal?.aborted)abort();
    timeout=setTimeout(()=>stop(new HostProbeError('ETIMEDOUT','','')),options.timeout??6000);
  });
}

export async function runHostProbe(command:string,args:string[],options:Options,scope:HostProbeScope={}):Promise<{stdout:string;stderr:string}> {
  const lifecycle=scope.executionLifecycle;
  const ticket=lifecycle?.begin({id:'host-probe:'+randomUUID(),kind:'host',business:'not_tracked'});
  return execute(command,args,{...options,signal:options.signal??scope.signal??lifecycle?.signal},{
    started:()=>{ticket?.started('host-probe-dispatch:'+randomUUID());},
    settled:started=>{ticket?.confirm({proof:started?'host_tree_exit':'not_started',evidenceId:'host-probe-exit:'+randomUUID()});},
    unknown:()=>{ticket?.markUnknown('exit_unconfirmed');},
  });
}

/** A preparation/cleanup lane is admitted before any child starts. It can finish its already
 * registered cleanup after sealing, but cannot accept new work after close. Each child has
 * bounded actual exit observation; one unknown child makes the entire lane unknown. */
export function createHostProbeGroup(scope:HostProbeScope){
  const ticket=scope.executionLifecycle?.begin({id:'host-preparation:'+randomUUID(),kind:'host',business:'not_tracked'});
  const pending=new Set<Promise<unknown>>();let started=false,unknown=false,closing:Promise<void>|undefined;
  return {
    exec(command:string,args:string[],options:Options){
      if(closing)throw new Error('Host preparation lane is already closing.');
      const promise=execute(command,args,{...options,signal:options.signal??scope.signal??scope.executionLifecycle?.signal},{
        started(){if(!started){started=true;ticket?.started('host-preparation-dispatch:'+randomUUID());}},
        settled(){},unknown(){unknown=true;},
      });
      pending.add(promise);void promise.finally(()=>pending.delete(promise)).catch(()=>{});return promise;
    },
    close(){return closing??=(async()=>{
      await Promise.allSettled([...pending]);
      if(unknown){ticket?.markUnknown('exit_unconfirmed');throw new RuntimeOutcomeUnknown('宿主准备子进程退出待核查。');}
      ticket?.confirm({proof:started?'host_tree_exit':'not_started',evidenceId:'host-preparation-exit:'+randomUUID()});
    })();},
  };
}
