import {randomUUID} from 'node:crypto';
import type {RuntimeRequest,WorkspaceGrant} from '../../shared/collaboration.js';
import {prepareProjectCli,type ProjectCli,type ProjectVm} from './project-vm.js';
import {projectReadOnlyProtocol} from './project-readonly-host.js';
import {RuntimeOutcomeUnknown,type CliTransport} from './runtime-common.js';

export class ReadOnlyRegistrationFailure extends Error {
  constructor(message:string,readonly teardownConfirmed:boolean){super(message);}
}

type Prepare=typeof prepareProjectCli;
const PROBE_LIMIT_MS=45000;
const CLEANUP_LIMIT_MS=8000;
const EXPECTED={readOnly:true,project:'/mnt/project',scratch:true} as const;

/** No account lookup, provider gateway, prompt, tools, history, or model execution.
 * The supplied RO capability is provisional in memory until this fixed probe and
 * both guest + host teardown receipts pass. Callers must not persist it earlier. */
export async function verifyReadOnlyProjectRegistration(
  vm:ProjectVm,grant:WorkspaceGrant,signal:AbortSignal,prepare:Prepare=prepareProjectCli,
):Promise<ProjectVm>{
  const carrier=vm.carriers['codex-app-server']?'codex-app-server':vm.carriers['claude-cli']?'claude-cli':undefined;
  const memberId=grant.memberIds?.[0];
  if(grant.mode!=='project-read-only'||!grant.conversationId||!memberId||!carrier)
    throw new ReadOnlyRegistrationFailure('原生只读登记需要准确的只读目录授权及已核验承载。',true);
  if(signal.aborted)throw new ReadOnlyRegistrationFailure('原生只读登记已取消。',true);
  const timeout=new AbortController();
  const timer=setTimeout(()=>timeout.abort(new Error('只读登记探针超时。')),PROBE_LIMIT_MS);
  const probeSignal=AbortSignal.any([signal,timeout.signal]);
  const provisional:ProjectVm={...vm,readOnlyProtocol:projectReadOnlyProtocol};
  const request:RuntimeRequest={
    invocationId:randomUUID(),conversationId:grant.conversationId,cwd:grant.path,prompt:'',signal:probeSignal,
    member:{id:memberId,name:'只读环境探针',carrier,accountId:'readonly-registration-probe',enabled:true,instructions:''},
    account:{id:'readonly-registration-probe',name:'无凭据环境探针',provider:carrier==='codex-app-server'?'codex':'claude',auth:'cli'},
    workspaceGrant:{...grant,memberIds:[...grant.memberIds!]},projectWork:true,projectAccessMode:'project-read-only',
    onEvent:()=>{},onToolCall:async()=>{throw new Error('环境探针不允许调用成员工具。');},
  };
  let project:ProjectCli|undefined,channel:CliTransport|undefined;
  let output='',eofSent=false,closeObserved=false,stopping=false,protocolFault:Error|undefined;
  let observed:{code:number|null;signal:NodeJS.Signals|null;confirmed:boolean}|undefined;
  let failure:unknown,cleanupFailure:unknown;
  let failProbe!:(error:Error)=>void;
  const fault=new Promise<never>((_,reject)=>{failProbe=reject;});
  void fault.catch(()=>{});
  let markExit!:()=>void;
  const exited=new Promise<void>(resolve=>{markExit=resolve;});
  const stop=()=>{if(stopping)return;stopping=true;try{channel?.kill('SIGTERM');}catch{/* Missing confirmation remains unknown. */}};
  const fail=(error:Error)=>{protocolFault??=error;failProbe(error);stop();};
  const aborted=()=>fail(new Error('原生只读环境探针已取消或超时。'));
  probeSignal.addEventListener('abort',aborted,{once:true});
  try{
    probeSignal.throwIfAborted();
    project=await prepare(provisional,request,{probeOnly:true});
    probeSignal.throwIfAborted();
    channel=project.launch([],{});
    channel.connect(chunk=>{
      if(closeObserved||typeof chunk!=='string'||output.length+chunk.length>4096){fail(new Error('只读环境探针回包不符合限定协议。'));return;}
      output+=chunk;
    },(code,exitSignal,confirmed)=>{
      if(closeObserved){fail(new Error('只读环境探针重复退出回执。'));return;}
      closeObserved=true;observed={code,signal:exitSignal,confirmed};markExit();
      if(!eofSent)fail(new Error('只读环境探针在输入门放行前退出。'));
    },fail);
    await Promise.race([project.ready,fault]);
    probeSignal.throwIfAborted();
    if(closeObserved)throw new Error('只读环境探针未经过准确启动门。');
    eofSent=true;channel.end('');
    await Promise.race([exited,fault]);
    probeSignal.throwIfAborted();
    if(protocolFault)throw protocolFault;
    if(!observed||observed.code!==0||observed.signal!==null||observed.confirmed!==true||!project.treeExited)
      throw new Error('只读环境探针未取得成功且完整的客体退出回执。');
    let value:unknown;
    try{value=JSON.parse(output.trim());}catch{throw new Error('只读环境探针没有返回准确核验结果。');}
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==3||
      (value as typeof EXPECTED).readOnly!==true||(value as typeof EXPECTED).project!==EXPECTED.project||
      (value as typeof EXPECTED).scratch!==true)throw new Error('只读环境探针未证明项目只读与私有临时目录可写。');
  }catch(error){failure=error;stop();}
  finally{
    clearTimeout(timer);probeSignal.removeEventListener('abort',aborted);
    if(project){
      let cleanupTimer:NodeJS.Timeout|undefined;
      try{
        await Promise.race([project.close(),new Promise<never>((_,reject)=>{cleanupTimer=setTimeout(()=>reject(new RuntimeOutcomeUnknown('只读登记收尾未确认。')),CLEANUP_LIMIT_MS);})]);
      }catch(error){cleanupFailure=error;}
      finally{clearTimeout(cleanupTimer);}
    }
  }
  // Ordinary preparation rejection happens before a returned execution object;
  // prepareProjectCli reports a private-host teardown gap as RuntimeOutcomeUnknown.
  const teardownConfirmed=!cleanupFailure && (project
    ? !project.launched || (closeObserved&&observed?.confirmed===true&&project.treeExited)
    : !(failure instanceof RuntimeOutcomeUnknown));
  if(failure||protocolFault||cleanupFailure||signal.aborted||!teardownConfirmed)
    throw new ReadOnlyRegistrationFailure(teardownConfirmed?'原生只读环境核验未通过，未写入登记。':'原生只读环境退出尚未确认，保留保护占用，未写入登记。',teardownConfirmed);
  return provisional;
}
