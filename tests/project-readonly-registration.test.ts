import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import type {RuntimeRequest,WorkspaceGrant} from '../shared/collaboration.js';
import {ReadOnlyRegistrationFailure,verifyReadOnlyProjectRegistration} from '../server/collaboration/project-readonly-registration.js';
import type {ProjectCli,ProjectVm,prepareProjectCli} from '../server/collaboration/project-vm.js';
import {RuntimeOutcomeUnknown,type CliTransport} from '../server/collaboration/runtime-common.js';
import {registerProjectVm,type ProjectVmRegistrationDependencies} from '../scripts/register-project-vm.js';

const expected=JSON.stringify({readOnly:true,project:'/mnt/project',scratch:true})+'\n';
async function fixture(t:TestContext){
  const base=await realpath(await mkdtemp(join(tmpdir(),'hydra-r5-register-')));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const project=join(base,'project'),privateDir=join(base,'private'),limaHome=join(base,'lima');
  await mkdir(project);await mkdir(privateDir,{mode:0o700});await mkdir(limaHome,{mode:0o700});
  await writeFile(join(project,'data'),'unchanged');
  const lima=join(base,'manager');
  await writeFile(lima,`#!${process.execPath}\nimport fs from 'node:fs';import path from 'node:path';const name=path.basename(process.argv.at(-1));process.stdout.write(fs.readFileSync(path.join(${JSON.stringify(project)},name)));\n`,{mode:0o700});
  // Force ESM for the synthetic manager; it never boots or contacts a VM.
  await writeFile(join(base,'package.json'),' {"type":"module"}\n');
  const host=await stat(project),sha='a'.repeat(64);
  const grant:WorkspaceGrant={mode:'project-read-only',path:project,device:host.dev,inode:host.ino,conversationId:'registration',memberIds:['operator'],revision:1,authorizedAt:new Date().toISOString()};
  const vm:ProjectVm={lima,limaHome,instance:'synthetic',hostRoot:project,device:host.dev,inode:host.ino,guestDevice:'51',guestInode:'1',bootId:randomUUID(),runnerSha256:sha,carriers:{'codex-app-server':sha}};
  const output=join(privateDir,'vm.json');
  const args=['--lima',lima,'--lima-home',limaHome,'--instance','synthetic','--project',project,'--carrier',`codex:${sha}`,'--output',output];
  return {base,project,grant,vm,output,args};
}
function fakePrepare(options:{output?:string;code?:number;confirmed?:boolean;closeError?:Error;earlyExit?:boolean;duplicateExit?:boolean;prepareError?:Error;abort?:AbortController}={}){
  const calls:{request?:RuntimeRequest;options?:unknown;launch?:unknown;ended?:string;closed:number;kills:number}={closed:0,kills:0};
  const prepare:typeof prepareProjectCli=async(vm,request,settings)=>{
    calls.request=request;calls.options=settings;
    assert.equal(vm.readOnlyProtocol,'project-fs-ro-v1');
    if(options.prepareError)throw options.prepareError;
    let launched=false,treeExited=false,receive:(chunk:string)=>void=()=>{},closed:(code:number|null,signal:NodeJS.Signals|null,confirmed:boolean)=>void=()=>{};
    const finish=()=>{treeExited=options.confirmed!==false;closed(options.code??0,null,options.confirmed!==false);};
    const transport:CliTransport={
      connect(onData,onClose){receive=onData;closed=onClose;if(options.earlyExit)finish();if(options.abort)options.abort.abort();},
      write(){throw new Error('Probe cannot send a prompt');},
      end(data){calls.ended=data;receive(options.output??expected);finish();if(options.duplicateExit)finish();},
      kill(){calls.kills++;if(!treeExited)finish();},
    };
    const project:ProjectCli={origin:'http://127.0.0.1:1',ready:Promise.resolve(),settled:Promise.resolve(),
      get launched(){return launched;},get treeExited(){return treeExited;},
      launch(args,env){calls.launch={args,env};launched=true;return transport;},
      async close(){calls.closed++;if(options.closeError)throw options.closeError;},
    };
    return project;
  };
  return {prepare,calls};
}

test('RO registration probe has no credentials, model input, history or tool authority and requires both teardown receipts',async t=>{
  const f=await fixture(t),fake=fakePrepare();
  const registered=await verifyReadOnlyProjectRegistration(f.vm,f.grant,new AbortController().signal,fake.prepare);
  assert.equal(f.vm.readOnlyProtocol,undefined);assert.equal(registered.readOnlyProtocol,'project-fs-ro-v1');
  assert.deepEqual(fake.calls.options,{probeOnly:true});assert.deepEqual(fake.calls.launch,{args:[],env:{}});
  assert.equal(fake.calls.ended,'');assert.equal(fake.calls.closed,1);
  const r=fake.calls.request!;assert.equal(r.projectAccessMode,'project-read-only');assert.equal(r.workspaceGrant?.mode,'project-read-only');
  assert.equal(r.prompt,'');assert.equal(r.cwd,f.grant.path);assert.equal(r.projectContinuity,undefined);assert.equal(r.nativeSessionId,undefined);
  assert.deepEqual(r.account,{id:'readonly-registration-probe',name:'无凭据环境探针',provider:'codex',auth:'cli'});
  await assert.rejects(r.onToolCall('write',{},'never'),/不允许/);
});

test('Claude-only registration uses the same fixed probe with a matching synthetic account',async t=>{
  const f=await fixture(t);f.vm.carriers={'claude-cli':'b'.repeat(64)};const fake=fakePrepare();
  await verifyReadOnlyProjectRegistration(f.vm,f.grant,new AbortController().signal,fake.prepare);
  assert.equal(fake.calls.request?.member.carrier,'claude-cli');assert.equal(fake.calls.request?.account.provider,'claude');
});

test('malformed, extra, duplicate and merely truthy probe replies never enable RO',async t=>{
  const f=await fixture(t);
  for(const output of ['', 'not json', expected+expected, JSON.stringify({readOnly:'true',project:'/mnt/project',scratch:true}),JSON.stringify({readOnly:true,project:'/different',scratch:true}),JSON.stringify({readOnly:true,project:'/mnt/project',scratch:false}),JSON.stringify({readOnly:true,project:'/mnt/project',scratch:true,extra:true}), 'x'.repeat(4097)]){
    const fake=fakePrepare({output});
    await assert.rejects(verifyReadOnlyProjectRegistration(f.vm,f.grant,new AbortController().signal,fake.prepare),ReadOnlyRegistrationFailure);
    assert.equal(fake.calls.closed,1);assert.equal(f.vm.readOnlyProtocol,undefined);
  }
});

test('nonzero confirmed exit rejects capability while unknown guest or host exit retains protection',async t=>{
  const f=await fixture(t);
  for(const [options,confirmed] of [[{code:2},true],[{confirmed:false},false],[{closeError:new RuntimeOutcomeUnknown('synthetic close unknown')},false]] as const){
    const fake=fakePrepare(options);
    await assert.rejects(verifyReadOnlyProjectRegistration(f.vm,f.grant,new AbortController().signal,fake.prepare),e=>e instanceof ReadOnlyRegistrationFailure&&e.teardownConfirmed===confirmed);
    assert.ok(fake.calls.kills<=1,'probe stop must be idempotent even with a synchronous failing transport');
  }
});

test('early exit, duplicate exit and cancellation cannot bypass the ready then EOF sequence',async t=>{
  const f=await fixture(t);
  for(const options of [{earlyExit:true},{duplicateExit:true},{abort:new AbortController()}]){
    const fake=fakePrepare(options),signal=options.abort?.signal??new AbortController().signal;
    await assert.rejects(verifyReadOnlyProjectRegistration(f.vm,f.grant,signal,fake.prepare),ReadOnlyRegistrationFailure);
    assert.equal(fake.calls.closed,1);
    if(options.earlyExit||options.abort)assert.equal(fake.calls.ended,undefined);
  }
});

test('pre-cancelled, RW and missing carrier requests never prepare an execution',async t=>{
  const f=await fixture(t),fake=fakePrepare(),controller=new AbortController();controller.abort();
  for(const [vm,grant,signal] of [[f.vm,f.grant,controller.signal],[f.vm,{...f.grant,mode:'project-work' as const},new AbortController().signal],[{...f.vm,carriers:{}},f.grant,new AbortController().signal]] as const)
    await assert.rejects(verifyReadOnlyProjectRegistration(vm,grant,signal,fake.prepare),e=>e instanceof ReadOnlyRegistrationFailure&&e.teardownConfirmed);
  assert.equal(fake.calls.request,undefined);
});

test('a private host cleanup gap during preparation remains unknown without a returned ProjectCli',async t=>{
  const f=await fixture(t),fake=fakePrepare({prepareError:new RuntimeOutcomeUnknown('synthetic unknown')});
  await assert.rejects(verifyReadOnlyProjectRegistration(f.vm,f.grant,new AbortController().signal,fake.prepare),e=>e instanceof ReadOnlyRegistrationFailure&&!e.teardownConfirmed);
});

test('explicit --read-only writes new private registration only after probe without a project marker',async t=>{
  const f=await fixture(t),before=await stat(f.project),releases:boolean[]=[];let checked=false;
  const dependencies:ProjectVmRegistrationDependencies={
    inspect:async(config,grant)=>{assert.equal(grant.mode,'project-read-only');assert.equal(config.readOnlyProtocol,undefined);return {vm:f.vm,release:async confirmed=>{releases.push(confirmed);}};},
    verifyReadOnly:async(vm,grant)=>{checked=true;assert.equal(grant.path,f.project);assert.deepEqual(await readdir(f.project),['data']);await assert.rejects(readFile(f.output));return {...vm,readOnlyProtocol:'project-fs-ro-v1'};},
  };
  await registerProjectVm([...f.args,'--read-only'],dependencies);
  assert.ok(checked);assert.equal(JSON.parse(await readFile(f.output,'utf8')).readOnlyProtocol,'project-fs-ro-v1');
  assert.deepEqual(releases,[true]);assert.deepEqual(await readdir(f.project),['data']);
  const after=await stat(f.project);assert.equal(after.mtimeMs,before.mtimeMs);assert.equal(after.ctimeMs,before.ctimeMs);
  assert.equal((await stat(f.output)).mode&0o777,0o600);
});

test('failed RO probe does not publish a file; release follows the exact teardown classification',async t=>{
  const f=await fixture(t);
  for(const confirmed of [true,false]){
    const releases:boolean[]=[];
    await assert.rejects(registerProjectVm([...f.args,'--read-only'],{
      inspect:async()=>({vm:f.vm,release:async c=>{releases.push(c);}}),
      verifyReadOnly:async()=>{throw new ReadOnlyRegistrationFailure('synthetic failure',confirmed);},
    }),ReadOnlyRegistrationFailure);
    await assert.rejects(readFile(f.output));assert.deepEqual(releases,[confirmed]);assert.deepEqual(await readdir(f.project),['data']);
  }
});

test('RO registration never overwrites an existing configuration, even after a successful probe',async t=>{
  const f=await fixture(t);await writeFile(f.output,'prior immutable registration',{mode:0o600});const releases:boolean[]=[];
  await assert.rejects(registerProjectVm([...f.args,'--read-only'],{
    inspect:async()=>({vm:f.vm,release:async c=>{releases.push(c);}}),verifyReadOnly:async vm=>({...vm,readOnlyProtocol:'project-fs-ro-v1'}),
  }));
  assert.equal(await readFile(f.output,'utf8'),'prior immutable registration');assert.deepEqual(releases,[true]);
  assert.deepEqual(await readdir(join(f.base,'private')),['vm.json']);
});

test('without --read-only the historical RW marker branch remains explicit and gains no RO flag',async t=>{
  const f=await fixture(t);let mode:unknown;const releases:boolean[]=[];
  await registerProjectVm(f.args,{
    inspect:async(_config,grant)=>{mode=grant.mode;return {vm:f.vm,release:async c=>{releases.push(c);}};},
    verifyReadOnly:async()=>{throw new Error('RW must not run RO probe');},
  });
  assert.equal(mode,'project-work');assert.equal(JSON.parse(await readFile(f.output,'utf8')).readOnlyProtocol,undefined);
  assert.deepEqual(await readdir(f.project),['data']);assert.deepEqual(releases,[true]);
});
