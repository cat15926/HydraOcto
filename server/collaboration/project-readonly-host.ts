import {RuntimeOutcomeUnknown} from './runtime-common.js';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import type {WorkspaceGrant} from '../../shared/collaboration.js';
import type {ExecutionLifecycle} from '../../shared/execution-lifecycle.js';
import {verifyWorkspace} from './workbench.js';

export const projectReadOnlyProtocol = 'project-fs-ro-v1';
export interface ProjectReadOnlyFrame {id:string;op:string;[key:string]:unknown}
export interface ProjectReadOnlyReply {id:string;result?:unknown;error?:{errno:number;code:string;name?:string}}
const helper = ['../../scripts/runtime/project-readonly-host.py','../../../scripts/runtime/project-readonly-host.py']
  .map(path=>fileURLToPath(new URL(path,import.meta.url))).find(existsSync);

/** Private per-invocation service; no model or project command receives its stdio. */
export async function openReadOnlyProject(grant:WorkspaceGrant,signal:AbortSignal,lifecycle?:ExecutionLifecycle) {
  signal.throwIfAborted(); verifyWorkspace(grant);
  if(grant.mode!=='project-read-only'||!helper)throw new Error('原生只读文件服务未就绪。');
  if(lifecycle&&lifecycle.signal!==signal)throw new Error('只读文件服务缺少准确执行域。');
  const ticket=lifecycle?.begin({id:'project-fs-host:'+randomUUID(),kind:'host',business:'not_tracked'});
  let proc:ReturnType<typeof spawn> & {stdin:NonNullable<ReturnType<typeof spawn>['stdin']>;stdout:NonNullable<ReturnType<typeof spawn>['stdout']>;stderr:NonNullable<ReturnType<typeof spawn>['stderr']>};
  try {proc=spawn('/usr/bin/python3',['-I','-u',helper,grant.path,String(grant.device),String(grant.inode)],
    {cwd:'/',env:{PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','pipe']});}
  catch(error){ticket?.confirm({proof:'not_started',evidenceId:'project-fs-no-spawn:'+randomUUID()});throw error;}
  let spawned=false,ticketFinished=false;
  proc.once('spawn',()=>{spawned=true;ticket?.started('project-fs-spawn:'+randomUUID());});
  const pending=new Map<string,{resolve:(v:ProjectReadOnlyReply)=>void;reject:(e:Error)=>void;timer:NodeJS.Timeout}>();
  const seen=new Set<string>();
  let stopped=false,exited=false,ready=false,closedProof=false,confirmed=false,buffer='';
  let resolveReady!:(v:{protocol:typeof projectReadOnlyProtocol;device:string;inode:string;sqlite:string})=>void;
  let rejectReady!:(error:Error)=>void;
  const readyPromise=new Promise<{protocol:typeof projectReadOnlyProtocol;device:string;inode:string;sqlite:string}>((a,b)=>{resolveReady=a;rejectReady=b;});
  let resolveExit!:(confirmed:boolean)=>void;
  const settled=new Promise<boolean>(a=>{resolveExit=a;});
  const safeError=()=>new Error('原生只读文件服务已停止或身份无法核验。');
  function fail() {
    stopped=true;rejectReady(safeError());
    for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(safeError());}
    pending.clear();proc.stdin.end();
  }
  const aborted=()=>fail();signal.addEventListener('abort',aborted,{once:true});
  const startup=setTimeout(()=>{fail();proc.kill('SIGTERM');},5000);startup.unref();
  proc.stderr.resume();proc.stdout.setEncoding('utf8');
  proc.stdin.on('error',fail);proc.on('error',fail);
  proc.on('close',(code,closeSignal)=>{
    exited=true;clearTimeout(startup);signal.removeEventListener('abort',aborted);fail();confirmed=(!spawned&&!proc.pid)||(closedProof&&code===0&&closeSignal===null);
    if(!ticketFinished){
      ticketFinished=true;
      if(!spawned&&!proc.pid)ticket?.confirm({proof:'not_started',evidenceId:'project-fs-no-spawn:'+randomUUID()});
      else if(confirmed)ticket?.confirm({proof:'host_tree_exit',evidenceId:'project-fs-closed:'+randomUUID()});
      else ticket?.markUnknown('exit_unconfirmed');
    }
    resolveExit(confirmed);
  });
  proc.stdout.on('data',(chunk:string)=>{
    try {
      buffer+=chunk;if(Buffer.byteLength(buffer)>2*1024*1024)throw safeError();
      let end:number;
      while((end=buffer.indexOf('\n'))>=0){
        const row=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
        if(!ready){
          if(row.type!=='ready'||row.protocol!==projectReadOnlyProtocol||row.device!==String(grant.device)||row.inode!==String(grant.inode)||
            row.limits?.readBytes!==65536||row.limits?.handles!==256||row.limits?.entries!==4096||
            !['unsupported','locked-delete-v1'].includes(row.sqlite))throw safeError();
          ready=true;clearTimeout(startup);verifyWorkspace(grant);signal.throwIfAborted();resolveReady(row);continue;
        }
        if(row.type==='closed'&&row.childrenExited===true&&!closedProof){closedProof=true;continue;}
        if(stopped&&seen.has(row.id))continue; // late read receipt after EOF; still wait for closed + real exit
        const entry=pending.get(row.id);
        if(!entry||typeof row!=='object'||(row.error!==undefined&&(!Number.isInteger(row.error?.errno)||typeof row.error?.code!=='string'||(row.error.name!==undefined&&!/^[A-Z][A-Z0-9_]{1,24}$/.test(row.error.name))))||
          (row.error===undefined&&!Object.hasOwn(row,'result')))throw safeError();
        pending.delete(row.id);clearTimeout(entry.timer);entry.resolve(row);
      }
    }catch{fail();proc.kill('SIGTERM');}
  });
  let closePromise:Promise<boolean>|undefined;
  function close():Promise<boolean> {
    return closePromise??=(async()=>{
      fail();if(exited)return confirmed;
      let timer:NodeJS.Timeout|undefined;
      const bounded=async(ms:number)=>{
        try{return await Promise.race([settled,new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}
        finally{clearTimeout(timer);}
      };
      if(await bounded(2000))return true;
      proc.kill('SIGTERM');if(await bounded(2000))return true;
      // Unknown never means released. The runtime keeps its execution lease protected.
      if(!ticketFinished){ticketFinished=true;ticket?.markUnknown('exit_unconfirmed');}
      return false;
    })();
  }
  try {
    const identity=await readyPromise;
    return {identity,settled,close,get exited(){return exited;},
      async request(frame:ProjectReadOnlyFrame):Promise<ProjectReadOnlyReply>{
        if(stopped||!ready||signal.aborted)throw safeError();verifyWorkspace(grant);
        if(!frame||typeof frame.id!=='string'||!/^[-\w:.]{1,80}$/.test(frame.id)||seen.has(frame.id)||seen.size>=65536||
          !['stat','list','open','read','close'].includes(frame.op)||pending.size>=32)throw safeError();
        const line=JSON.stringify(frame);if(Buffer.byteLength(line)>16384)throw safeError();
        seen.add(frame.id);
        return new Promise<ProjectReadOnlyReply>((resolve,reject)=>{
          const timer=setTimeout(()=>{pending.delete(frame.id);reject(safeError());fail();},15000);timer.unref();
          pending.set(frame.id,{resolve,reject,timer});proc.stdin.write(line+'\n');
        });
      }};
  }catch(error){if(!await close())throw new RuntimeOutcomeUnknown('只读文件服务退出尚未确认。');throw error;}
}
