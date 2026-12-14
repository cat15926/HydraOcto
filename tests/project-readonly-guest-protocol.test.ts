import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,stat,realpath,readFile,readdir,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {openReadOnlyProject} from '../server/collaboration/project-readonly-host.js';
import {prepareProjectCli,type ProjectVm} from '../server/collaboration/project-vm.js';
import type {RuntimeRequest,WorkspaceGrant} from '../shared/collaboration.js';

/** Real runner callback code and host service, with FUSE/VM replaced by explicit protocol peers.
 * This test is not evidence for Linux mount enforcement, kernel isolation, VM teardown or a real CLI. */
const kernel = String.raw`
import base64,errno,json,os,runpy,stat,sys,types
wire=sys.stdin
requests=[]
namespace=runpy.run_path(sys.argv[1],run_name="project_readonly_callback_test")
original_emit=namespace["emit"]
class FuseError(OSError):
 def __init__(self,number): super().__init__(number,os.strerror(number))
class Input:
 @property
 def buffer(self): return self
 def readline(self,limit):
  line=wire.buffer.readline(limit)
  if not line:return b""
  response=json.loads(line)
  if wrapped:
   assert response.get("type")=="project_fs_response", "native input escaped the preparation gate"
   response=response["response"]
  if corrupt:response["id"]="wrong-reply-identity"
  return json.dumps(response,separators=(",",":")).encode()+b"\n"
def emit_request(message):
 requests.append(message)
 original_emit({"type":"project_fs","request":message} if wrapped else message)
def expected_error(fn,number):
 try:fn()
 except FuseError as error: assert error.errno==number,(error.errno,number)
 else:raise AssertionError("operation unexpectedly succeeded")
def callbacks(ops,mountpoint,**options):
 assert mountpoint=="/run/project-readonly-view"
 assert all(options.get(name) is True for name in ("ro","direct_io","nodev","nosuid","noexec","nothreads"))
 assert all(options.get(name)==0 for name in ("attr_timeout","entry_timeout","negative_timeout"))
 if corrupt:
  expected_error(lambda:ops.getattr("/"),errno.EIO)
  return
 # These callbacks execute inside FUSE initialization, before any guest ready frame.
 root=ops.getattr("/");assert stat.S_ISDIR(root["st_mode"]);assert root["st_mode"]&0o222==0
 names=ops.readdir("/",0);assert names==[".","..","binary.dat","data-shm","data-wal","escape","nested"]
 assert ops.access("/binary.dat",os.R_OK)==0
 before=len(requests)
 for flags in (os.O_WRONLY,os.O_RDWR,os.O_CREAT,os.O_TRUNC,os.O_APPEND,os.O_RDONLY|os.O_TRUNC):
  expected_error(lambda flags=flags:ops.open("/binary.dat",flags),errno.EROFS)
 expected_error(lambda:ops.access("/binary.dat",os.W_OK),errno.EROFS)
 assert len(requests)==before,"write-like operations must never be sent to the host"
 expected_error(lambda:ops.open("/missing",os.O_RDONLY),errno.ENOENT)
 for suffix in ("-wal","-shm","-journal"):
  expected_error(lambda suffix=suffix:ops.getattr("/absent"+suffix),errno.ENOENT)
 for name in ("data-wal","data-shm"):
  expected_error(lambda name=name:ops.open("/"+name,os.O_RDONLY),errno.EOPNOTSUPP)
 expected_error(lambda:ops.open("/../outside",os.O_RDONLY),errno.EINVAL)
 expected_error(lambda:ops.open("/escape",os.O_RDONLY),errno.EACCES)
 handle=ops.open("/binary.dat",os.O_RDONLY)
 attrs=ops.getattr("/binary.dat",handle);assert stat.S_ISREG(attrs["st_mode"]);assert attrs["st_mode"]&0o222==0
 expected=base64.b64decode(sys.argv[2]);assert attrs["st_size"]==len(expected)
 # Verify binary/Unicode bytes and the service's 64KiB cap; never decode the file as text.
 first=ops.read("/binary.dat",200000,0,handle);assert first==expected[:65536]
 second=ops.read("/binary.dat",200000,len(first),handle);assert second==expected[len(first):len(first)+65536]
 assert ops.read("/binary.dat",64,len(expected),handle)==b""
 before=len(requests);assert ops.read("/binary.dat",0,0,handle)==b"";assert len(requests)==before
 assert ops.release("/binary.dat",handle)==0
 expected_error(lambda:ops.read("/binary.dat",1,0,handle),errno.EBADF)
 expected_error(lambda:ops.release("/binary.dat",handle),errno.EBADF)
 assert ops.statfs("/")["f_flag"]==1
 assert all(row["size"]<=65536 for row in requests if row["op"]=="read")
wrapped=sys.argv[3]=="wrapped";corrupt=sys.argv[4]=="corrupt"
start=json.loads(wire.readline()) if wrapped else None
if wrapped:assert start["type"]=="start" and start["projectAccess"]["protocol"]=="project-fs-ro-v1"
fuse=types.ModuleType("fusepy");fuse.FUSE=callbacks;fuse.FuseOSError=FuseError;fuse.Operations=object;sys.modules["fusepy"]=fuse
namespace["serve_project_readonly_fs"].__globals__["emit"]=emit_request
sys.stdin=Input()
namespace["serve_project_readonly_fs"]()
sys.stdin=wire
report={"callbackMode":"fake-fuse-kernel","requests":requests,"readonlyFlagsRejected":not corrupt,"corruptReplyRejected":corrupt}
if wrapped:
 original_emit({"type":"ready","gatewayOrigin":"http://127.0.0.1:1234","device":"77","inode":"2","projectAccess":start["projectAccess"],"readOnly":True})
 incoming=json.loads(wire.readline());assert incoming=={"type":"input","data":"buffered-native-input"},incoming
 report["nativeInputAfterFileCallbacks"]=True
 original_emit({"type":"output","data":json.dumps(report)})
 original_emit({"type":"exit","code":0,"treeExited":True})
else:original_emit({"testResult":report})
`;

async function fixture(t:import('node:test').TestContext) {
 const base=await realpath(await mkdtemp(join(tmpdir(),'r5-guest-protocol-'))),path=join(base,'project');await mkdir(path);await mkdir(join(path,'nested'));
 const bytes=Buffer.concat([Buffer.from('原始字节\u0000\n'),Buffer.from(Array.from({length:70000},(_,i)=>i%256))]);
 await writeFile(join(path,'binary.dat'),bytes);await writeFile(join(path,'data-wal'),'synthetic unsupported sidecar');await writeFile(join(path,'data-shm'),'synthetic unsupported sidecar');await writeFile(join(base,'outside'),'synthetic outside');await symlink('../outside',join(path,'escape'));
 const info=await stat(path),grant:WorkspaceGrant={mode:'project-read-only',path,device:info.dev,inode:info.ino,revision:1,authorizedAt:new Date().toISOString(),conversationId:'c',memberIds:['m']};
 const before={root:{mtime:info.mtimeMs,ctime:info.ctimeMs},names:await readdir(path)};
 t.after(()=>rm(base,{recursive:true,force:true}));
 return {base,path,bytes,grant,before,async unchanged(){assert.deepEqual(await readFile(join(path,'binary.dat')),bytes);assert.deepEqual(await readdir(path),before.names);const after=await stat(path);assert.equal(after.mtimeMs,before.root.mtime);assert.equal(after.ctimeMs,before.root.ctime);}};
}

for(const corrupt of [false,true])test('R5 real guest FUSE callbacks and real host bridge: '+(corrupt?'wrong response identity fails closed':'raw bytes, errors, flags and handles'),{timeout:15000},async t=>{
 const f=await fixture(t),controller=new AbortController(),service=await openReadOnlyProject(f.grant,controller.signal);
 const child=spawn('/usr/bin/python3',['-I','-u','-c',kernel,resolve('scripts/runtime/project-vm-runner.py'),f.bytes.toString('base64'),'direct',corrupt?'corrupt':'valid'],{stdio:'pipe',cwd:'/',env:{PATH:'/usr/bin:/bin'}});
 let stderr='',buffer='',report:Record<string,any>|undefined,error:unknown;child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>stderr+=chunk);
 const timer=setTimeout(()=>{controller.abort();child.kill('SIGTERM');},12000);timer.unref();
 const work=new Set<Promise<void>>();child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk:string)=>{
  buffer+=chunk;let at:number;while((at=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);
   if(row.testResult){report=row.testResult;continue;}
   const reply=service.request(row).then(value=>{child.stdin.write(JSON.stringify(value)+'\n');}).catch(cause=>{error=cause;child.kill('SIGTERM');}).finally(()=>work.delete(reply));work.add(reply);
  }
 });
 try{const [code,signal]=await once(child,'close');await Promise.all(work);assert.equal(error,undefined);assert.equal(code,0,stderr);assert.equal(signal,null);assert.equal(report?.callbackMode,'fake-fuse-kernel');assert.equal(report?.corruptReplyRejected,corrupt);assert.equal(report?.requests[0]?.op,'stat');
  assert.equal(await service.close(),true);assert.equal(await service.settled,true);await assert.rejects(service.request({id:'after-close',op:'stat',path:''}));await f.unchanged();
 }finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');await service.close();}
});

test('R5 preparation file requests pass through the actual TS VM bridge before ready; native input remains gated',{timeout:15000},async t=>{
 const f=await fixture(t),boot=randomUUID(),sha='b'.repeat(64),lima=join(f.base,'fake-vm-manager.mjs');
 await writeFile(lima,`#!${process.execPath}\nimport {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';\nif(!process.argv.includes('sudo')){console.log(${JSON.stringify(boot)});console.log('${sha} runner');console.log('${sha} codex');}\nelse{const child=spawn('/usr/bin/python3',['-I','-u','-c',${JSON.stringify(kernel)},${JSON.stringify(resolve('scripts/runtime/project-vm-runner.py'))},${JSON.stringify(f.bytes.toString('base64'))},'wrapped','valid'],{stdio:'inherit',cwd:'/',env:{PATH:'/usr/bin:/bin'}});child.on('exit',code=>process.exitCode=code??1);}\n`,{mode:0o700});
 const vm:ProjectVm={lima,limaHome:f.base,hostRoot:f.path,instance:'protocol-fixture',device:f.grant.device,inode:f.grant.inode,guestDevice:'77',guestInode:'2',bootId:boot,runnerSha256:sha,readOnlyProtocol:'project-fs-ro-v1',carriers:{'codex-app-server':sha},officialExecutors:['codex-app-server']};
 const request:RuntimeRequest={invocationId:'protocol-only',conversationId:'c',cwd:f.path,prompt:'buffered-native-input',signal:AbortSignal.timeout(10000),projectWork:true,projectAccessMode:'project-read-only',workspaceGrant:f.grant,
  member:{id:'m',name:'synthetic',enabled:true,carrier:'codex-app-server',accountId:'a',instructions:''},account:{id:'a',name:'synthetic metadata only',provider:'codex',auth:'cli'},onEvent:()=>{},onToolCall:async()=>{throw Error('No tool invocation allowed');}};
 const cli=await prepareProjectCli(vm,request);let channel:ReturnType<typeof cli.launch>|undefined;
 try{channel=cli.launch(['exec-server','--listen','stdio://'],{});let output='';const closed=new Promise<{code:number|null;confirmed:boolean}>((resolve,reject)=>channel!.connect(chunk=>output+=chunk,(code,_signal,confirmed)=>resolve({code,confirmed}),reject));
  channel.write(request.prompt);await cli.ready;assert.deepEqual(await closed,{code:0,confirmed:true});const result=JSON.parse(output);assert.equal(result.nativeInputAfterFileCallbacks,true);assert.equal(result.requests[0].op,'stat');assert(result.requests.some((row:{op:string})=>row.op==='read'));assert.equal(cli.treeExited,true);await cli.close();await f.unchanged();
 }finally{channel?.kill('SIGTERM');await cli.close();}
});


test('R5 guest uses a fixed errno-name protocol across Mac/Linux differences; numeric and unknown names fail closed',async()=>{
 const code=String.raw`
import errno,io,json,runpy,sys,types
namespace=runpy.run_path(sys.argv[1],run_name="errno_protocol_test")
# Simulate only the consumer errno table, not a Linux kernel or mount.
consumer=types.SimpleNamespace(**{name:getattr(errno,name) for name in dir(errno) if name.startswith("E")})
consumer.ESTALE=116;consumer.ELOOP=40;consumer.EOPNOTSUPP=95;consumer.ENOTSUP=95
namespace["serve_project_readonly_fs"].__globals__["errno"]=consumer
cases=[({"errno":70,"name":"ESTALE","code":"entry_identity_changed"},116),
       ({"errno":62,"name":"ELOOP","code":"source_unavailable"},40),
       ({"errno":102,"name":"EOPNOTSUPP","code":"sqlite_sidecar_unsupported"},95),
       ({"errno":45,"name":"ENOTSUP","code":"sqlite_sidecar_unsupported"},95),
       ({"errno":2,"name":"ENOENT","code":"source_unavailable"},consumer.ENOENT),
       ({"errno":70,"code":"entry_identity_changed"},consumer.EIO),
       ({"errno":2,"name":"not_allowed","code":"source_unavailable"},consumer.EIO),
       ({"errno":2,"name":["ENOENT"],"code":"source_unavailable"},consumer.EIO),
       ({"errno":2,"name":"errorcode","code":"source_unavailable"},consumer.EIO),
       ({"errno":2,"name":"","code":"source_unavailable"},consumer.EIO)]
frames=[]
class FuseError(OSError):
 def __init__(self,number):super().__init__(number,"protocol error")
class Input:
 @property
 def buffer(self):return self
 def readline(self,limit):
  item=frames.pop(0);return json.dumps({"id":item[0],"error":item[1]}).encode()+b"\n"
index=0
pending=[]
def emit(message):
 error,expected=cases[len(pending)];pending.append(expected);frames.append((message["id"],error))
def callbacks(ops,*args,**kwargs):
 for error,expected in cases:
  try:ops.getattr("/")
  except FuseError as failure:assert failure.errno==expected,(error,failure.errno,expected)
  else:raise AssertionError("error unexpectedly accepted")
fuse=types.ModuleType("fusepy");fuse.Operations=object;fuse.FuseOSError=FuseError;fuse.FUSE=callbacks;sys.modules["fusepy"]=fuse
namespace["serve_project_readonly_fs"].__globals__["emit"]=emit
sys.stdin=Input();namespace["serve_project_readonly_fs"]();assert len(pending)==len(cases)
print(json.dumps({"cases":len(cases),"consumer":"simulated Linux errno only","passed":True}))
`;
 const result=await promisify(execFile)('/usr/bin/python3',['-I','-u','-c',code,resolve('scripts/runtime/project-vm-runner.py')],{timeout:5000});assert.deepEqual(JSON.parse(result.stdout),{cases:10,consumer:'simulated Linux errno only',passed:true});
});
