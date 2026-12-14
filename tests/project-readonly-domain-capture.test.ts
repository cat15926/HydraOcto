import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,realpath,stat,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {prepareProjectCli,type ProjectVm} from '../server/collaboration/project-vm.js';
import type {RuntimeEvent,RuntimeRequest,WorkspaceGrant} from '../shared/collaboration.js';
import {verifyReadOnlyProjectRegistration} from '../server/collaboration/project-readonly-registration.js';

// The manager is a local protocol fixture. No real VM, CLI or kernel namespace
// is used; the test proves request ordering and capture binding, not OS exit.
for(const [carrier,probeOnly] of [['codex-app-server',false],['claude-cli',false],['codex-app-server',true]] as const)test(probeOnly?'R5 fixed registration probe keeps its EOF gate without requesting a native session observation':'R5 '+carrier+' RO captures its original domain before native input without an export grant',{timeout:15000},async t=>{
 const dir=await realpath(await mkdtemp(join(tmpdir(),'r5-ro-capture-'))),project=join(dir,'project');await mkdir(project);t.after(()=>rm(dir,{recursive:true,force:true}));
 const info=await stat(project),boot=randomUUID(),digest='a'.repeat(64),capture=join(dir,'capture.json'),manager=join(dir,'manager.mjs');
 await writeFile(manager,`#!${process.execPath}
import{writeFileSync,existsSync}from'node:fs';import{createInterface}from'node:readline';
const args=process.argv;
if(args.includes('capture')){const nonce=args.at(-1);writeFileSync(${JSON.stringify(capture)},JSON.stringify({nonce,boot:args.at(-2)}));console.log(JSON.stringify({pid:'777',ticks:'901',namespace:'303'}));}
else if(!args.includes('sudo')){console.log(${JSON.stringify(boot)});console.log('${digest} runner');console.log('${digest} cli');}
else{let registration=false;const rl=createInterface({input:process.stdin});rl.on('line',line=>{const frame=JSON.parse(line);if(frame.type==='start'){registration=frame.executor==='project-readonly-probe-v1';console.log(JSON.stringify({type:'ready',gatewayOrigin:'http://127.0.0.1:1234',device:'71',inode:'2',readOnly:true,projectAccess:frame.projectAccess}));}
else if(frame.type==='input'){if(registration)throw Error('Registration cannot send input');if(!existsSync(${JSON.stringify(capture)}))throw Error('Input before original domain capture');console.log(JSON.stringify({type:'output',data:'gated-input-after-capture'}));console.log(JSON.stringify({type:'exit',code:0,treeExited:true}));rl.close();process.stdin.destroy();}
else if(frame.type==='eof'){if(!registration||existsSync(${JSON.stringify(capture)}))throw Error('Registration captured domain or unexpected EOF');console.log(JSON.stringify({type:'output',data:JSON.stringify({readOnly:true,project:'/mnt/project',scratch:true})}));console.log(JSON.stringify({type:'exit',code:0,treeExited:true}));rl.close();process.stdin.destroy();}
else if(frame.type==='stop'){rl.close();process.stdin.destroy();}});}
`,{mode:0o700});
 const grant:WorkspaceGrant={mode:'project-read-only',path:project,device:info.dev,inode:info.ino,revision:1,authorizedAt:new Date().toISOString(),conversationId:'room',memberIds:['member']};
 const vm:ProjectVm={lima:manager,limaHome:dir,instance:'protocol-fixture',hostRoot:project,device:info.dev,inode:info.ino,guestDevice:'71',guestInode:'2',bootId:boot,runnerSha256:digest,readOnlyProtocol:'project-fs-ro-v1',officialExecutors:[carrier],carriers:{[carrier]:digest}};
 if(probeOnly){const result=await verifyReadOnlyProjectRegistration(vm,grant,AbortSignal.timeout(10000));assert.equal(result.readOnlyProtocol,'project-fs-ro-v1');await assert.rejects(readFile(capture),(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT');return;}
 const events:RuntimeEvent[]=[],id=randomUUID();const request:RuntimeRequest={invocationId:id,conversationId:'room',projectWork:true,projectAccessMode:'project-read-only',workspaceGrant:grant,cwd:project,prompt:'synthetic input',signal:AbortSignal.timeout(10000),member:{id:'member',name:'fixture',enabled:true,instructions:'',carrier,accountId:'account'},account:{id:'account',name:'metadata only',auth:'cli',provider:carrier==='claude-cli'?'claude':'codex'},onEvent:e=>events.push(e),onToolCall:async()=>{throw Error('No model tool allowed');}};
 assert.equal(request.mayExportProjectFile,undefined);
 const cli=await prepareProjectCli(vm,request);let channel:ReturnType<typeof cli.launch>|undefined;
 try{channel=cli.launch(carrier==='codex-app-server'?['exec-server','--listen','stdio://']:[],{});let output='';const closed=new Promise<{code:number|null;confirmed:boolean}>((resolve,reject)=>channel!.connect(chunk=>output+=chunk,(code,_signal,confirmed)=>resolve({code,confirmed}),reject));
  channel.write(request.prompt);await cli.ready;assert.deepEqual(await closed,{code:0,confirmed:true});assert.equal(output,'gated-input-after-capture');
  const facts=events.filter(e=>e.kind==='diagnostic'&&e.detail.observation==='project_pid_namespace_v1');assert.equal(facts.length,1);assert.equal(facts[0]!.detail.invocationId,id);assert.equal(facts[0]!.detail.bootId,boot);assert.equal(facts[0]!.detail.pid,'777');
  const captured=JSON.parse(await readFile(capture,'utf8'));assert.equal(captured.boot,boot);assert.match(captured.nonce,/^[a-f0-9]{64}$/);await cli.close();
 }finally{channel?.kill('SIGTERM');await cli.close();}
});
