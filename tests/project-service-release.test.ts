import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync,statSync,existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireProjectVm,ProjectVmBusyBeforeAcquire} from '../server/collaboration/project-vm-mount.js';
import {runProjectService} from '../server/collaboration/project-dev-service.js';
import {ProjectPreviews} from '../server/collaboration/project-preview.js';
import {createCollaborationRuntime} from '../server/collaboration/runtime.js';
import type {ProjectVm} from '../server/collaboration/project-vm.js';
import type {Conversation,WorkspaceGrant} from '../shared/collaboration.js';
import type {ProjectServiceRequest} from '../shared/project-preview.js';

function fixture(t:TestContext,mode:string) {
 const root=mkdtempSync(join(realpathSync(tmpdir()),'service-release-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const project=join(root,'project'),limaHome=join(root,'lima'),instanceDir=join(limaHome,'fixture'),bin=join(root,'runtime','bin');
 for(const dir of [project,instanceDir,bin])mkdirSync(dir,{recursive:true,mode:0o700});
 const lima=join(bin,'limactl'),events=join(instanceDir,'events'),boot='00000000-0000-4000-b000-000000000001';
 const config={vmType:'vz',mountType:'virtiofs',mounts:[{location:project,mountPoint:'/mnt/project',writable:true}],ssh:{forwardAgent:false,loadDotSSHPubKeys:false,forwardX11:false},containerd:{system:false,user:false},portForwards:[{guestIP:'0.0.0.0',guestIPMustBeZero:false,proto:'any',ignore:true}],propagateProxyEnv:false};
 writeFileSync(lima,`#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2), mode=${JSON.stringify(mode)}, events=${JSON.stringify(events)};
const out=value=>process.stdout.write(JSON.stringify(value)+'\\n');
if(args[0]==='list')out({name:'fixture',dir:${JSON.stringify(instanceDir)},LimaHome:${JSON.stringify(limaHome)},status:'Running',config:${JSON.stringify(config)}});
else if(args[0]==='shell'&&args.includes('sudo')){
 fs.appendFileSync(events,'inspect\\n');
 if(mode==='spawn-failure')fs.unlinkSync(__filename);
 out({boot:${JSON.stringify(boot)},device:'30',inode:'1',runner:'a'.repeat(64),binaries:['b'.repeat(64)]});
}else if(args[0]==='shell'){
 fs.appendFileSync(events,'service-spawned\\n');
 if(mode==='disconnect')process.exit(255);
 if(mode==='unconfirmed-zero')process.exit(0);
 if(mode==='false-exit'){out({state:'exited'});process.exitCode=255;}
 if(mode==='confirmed')out({state:'exited'});
 if(mode==='foreign-lock'){fs.writeFileSync(${JSON.stringify(join(limaHome,'.multi-agent-fixture.lock'))},'another-lease');out({state:'exited'});}
 if(mode==='ready-confirmed'){
  out({state:'ready',snapshotSha256:'c'.repeat(64)});process.stdin.once('data',()=>{fs.appendFileSync(events,'command-received\\n');out({state:'exited'});process.stdin.destroy();});
 }
}else process.exit(9);
`,{mode:0o700});
 const info=statSync(project),grant:WorkspaceGrant={mode:'project-work',conversationId:'service-room',memberIds:['codex'],revision:1,authorizedAt:'synthetic',path:project,device:info.dev,inode:info.ino};
 const vm:ProjectVm={lima,limaHome,instance:'fixture',hostRoot:project,device:info.dev,inode:info.ino,guestDevice:'30',guestInode:'1',bootId:boot,runnerSha256:'a'.repeat(64),carriers:{'codex-app-server':'b'.repeat(64)}};
 const controller=new AbortController(),receipts:boolean[]=[],snapshots:string[]=[];
 const request:ProjectServiceRequest={grant,signal:controller.signal,verify(){},teardown:confirmed=>receipts.push(confirmed),log(){},allowDownload:async()=>false,listening(){},snapshot:value=>snapshots.push(value)};
 return {root,project,vm,grant,request,receipts,snapshots,controller,events,lock:join(limaHome,'.multi-agent-fixture.lock')};
}
for(const mode of ['disconnect','unconfirmed-zero','false-exit'])test('service started without accurate exit retains exact lease: '+mode,async t=>{
 const f=fixture(t,mode);await runProjectService(f.vm,[],()=>false,f.request).catch(()=>{});
 const facts={mode,receipts:f.receipts,lockRetained:existsSync(f.lock),events:readFileSync(f.events,'utf8').trim().split('\n')};t.diagnostic(JSON.stringify(facts));
 assert(facts.events.includes('service-spawned'));assert.deepEqual(f.receipts,[false]);assert.equal(facts.lockRetained,true);
});
for(const mode of ['spawn-failure','confirmed','ready-confirmed'])test('proven no-start or accurate exit releases its exact lease: '+mode,async t=>{
 const f=fixture(t,mode);await runProjectService(f.vm,[],()=>false,f.request).catch(error=>{if(mode!=='spawn-failure')throw error;});
 const events=readFileSync(f.events,'utf8');t.diagnostic(JSON.stringify({mode,receipts:f.receipts,lockRetained:existsSync(f.lock),events:events.trim().split('\n')}));
 assert.deepEqual(f.receipts,[true]);assert.equal(existsSync(f.lock),false);
 assert.equal(events.includes('service-spawned'),mode!=='spawn-failure');
 if(mode==='ready-confirmed'){assert(events.includes('command-received'));assert.equal(f.snapshots.length,1);}
});
test('cancelled before any acquisition proves no-start and creates no lease',async t=>{
 const f=fixture(t,'disconnect');f.controller.abort();await assert.rejects(runProjectService(f.vm,[],()=>false,f.request));assert.deepEqual(f.receipts,[true]);assert.equal(existsSync(f.lock),false);assert.equal(existsSync(f.events),false);
});
test('real runtime with unavailable VM reports no-start, so manager journal allows correction',async t=>{
 const f=fixture(t,'disconnect'),old=process.env.COLLAB_PROJECT_VM_CONFIG;
 let runtime;
 try{process.env.COLLAB_PROJECT_VM_CONFIG=join(f.root,'not-registered.json');runtime=createCollaborationRuntime({codexPath:join(f.root,'no-codex'),claudePath:join(f.root,'no-claude'),hermesPython:join(f.root,'no-hermes')});}
 finally{if(old===undefined)delete process.env.COLLAB_PROJECT_VM_CONFIG;else process.env.COLLAB_PROJECT_VM_CONFIG=old;}
 const conversation={id:'service-room',workspaceGrant:f.grant} as Conversation,journal=join(f.root,'journal');
 const manager=new ProjectPreviews(()=>conversation,runtime.runProjectService!.bind(runtime),journal);t.after(()=>manager.close());
 const state=manager.start(conversation.id,null,1,'service');await manager.endAndWait(conversation.id,state.id);
 const saved=JSON.parse(readFileSync(join(journal,conversation.id+'.json'),'utf8'));
 t.diagnostic(JSON.stringify({teardown:state.teardown,block:manager.workspaceChangeBlock(conversation.id)?.state,settled:saved.settled,lease:existsSync(f.lock),serviceStarted:existsSync(f.events)}));
 assert.equal(state.teardown,'confirmed');assert.equal(saved.settled,true);assert.equal(manager.workspaceChangeBlock(conversation.id),undefined);assert.equal(existsSync(f.lock),false);assert.equal(existsSync(f.events),false);
});

test('accurate process exit cannot confirm release of a replaced lease token',async t=>{
 const f=fixture(t,'foreign-lock');await runProjectService(f.vm,[],()=>false,f.request);assert.deepEqual(f.receipts,[false]);assert.equal(readFileSync(f.lock,'utf8'),'another-lease');
});
test('ready-before disconnect is durable manager protection and cannot start another lease',async t=>{
 const f=fixture(t,'disconnect'),conversation={id:'service-room',workspaceGrant:f.grant} as Conversation,journal=join(f.root,'journal');
 const manager=new ProjectPreviews(()=>conversation,request=>runProjectService(f.vm,[],()=>false,request),journal);t.after(()=>manager.close());
 const state=manager.start(conversation.id,null,1,'service');
 for(let count=0;count<400&&state.teardown==='pending';count++)await delay(10);
 assert.equal(state.teardown,'unknown');assert.equal(manager.workspaceChangeBlock(conversation.id)?.state,'unknown');
 const saved=JSON.parse(readFileSync(join(journal,conversation.id+'.json'),'utf8'));assert.equal(saved.settled,false);assert.equal(saved.id,state.id);
 const token=readFileSync(f.lock,'utf8');await assert.rejects(acquireProjectVm(f.vm,f.grant,new AbortController().signal),ProjectVmBusyBeforeAcquire);assert.equal(readFileSync(f.lock,'utf8'),token);
 assert.throws(()=>manager.start(conversation.id,state.id,1,'service'),/核查/);assert.equal(JSON.parse(readFileSync(join(journal,conversation.id+'.json'),'utf8')).id,state.id);
});
