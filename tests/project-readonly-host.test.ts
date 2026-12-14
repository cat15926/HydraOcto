import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,stat,writeFile,readFile,rm,rename,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openReadOnlyProject} from '../server/collaboration/project-readonly-host.js';
import type {WorkspaceGrant} from '../shared/collaboration.js';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

async function fixture(){
  const base=await mkdtemp(join(await realpath(tmpdir()),'hydra-ro-host-'));
  const path=join(base,'project');await mkdir(path);await writeFile(join(path,'data.txt'),'first\n');
  const info=await stat(path);
  const grant:WorkspaceGrant={mode:'project-read-only',path,device:info.dev,inode:info.ino,revision:1,
    conversationId:'synthetic-room',memberIds:['claude'],authorizedAt:new Date().toISOString()};
  return {base,path,grant,cleanup:()=>rm(base,{recursive:true,force:true})};
}
test('native RO bridge reads the actual file, rejects writes, confirms helper tree exit',async()=>{
  const f=await fixture(),controller=new AbortController();let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    const before=await stat(f.path);service=await openReadOnlyProject(f.grant,controller.signal);
    const opened=await service.request({id:'open',op:'open',path:'data.txt'});
    const handle=(opened.result as {handle:string}).handle;
    const first=await service.request({id:'read1',op:'read',handle,size:64,offset:0});
    assert.equal(Buffer.from((first.result as {dataBase64:string}).dataBase64,'base64').toString(),'first\n');
    await assert.rejects(service.request({id:'write',op:'write',path:'data.txt',data:'forbidden'}));
    await service.request({id:'close',op:'close',handle});
    assert.equal(await service.close(),true);assert.equal(await service.settled,true);
    assert.equal(await readFile(join(f.path,'data.txt'),'utf8'),'first\n');
    const after=await stat(f.path);assert.equal(after.mtimeMs,before.mtimeMs);assert.equal(after.ctimeMs,before.ctimeMs);
  }finally{await service?.close();await f.cleanup();}
});
test('native RO bridge refuses replacement directory instead of following an identical copy',async()=>{
  const f=await fixture();let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    service=await openReadOnlyProject(f.grant,new AbortController().signal);
    await rename(f.path,join(f.base,'original'));await mkdir(f.path);await writeFile(join(f.path,'data.txt'),'first\n');
    await assert.rejects(service.request({id:'after-replace',op:'open',path:'data.txt'}));
    assert.equal(await service.close(),true);
  }finally{await service?.close();await f.cleanup();}
});
test('native RO bridge abort closes its private service; late requests stay rejected',async()=>{
  const f=await fixture(),controller=new AbortController();let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    service=await openReadOnlyProject(f.grant,controller.signal);controller.abort();
    await assert.rejects(service.request({id:'late',op:'stat',path:''}));
    assert.equal(await service.close(),true);assert.equal(await service.settled,true);
  }finally{await service?.close();await f.cleanup();}
});

test('native RO host is an exact drain resource; guest completion cannot release it',async()=>{
  const f=await fixture(),controller=new AbortController();
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'ro-host',contractId:'contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist:()=>{}});
  let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    service=await openReadOnlyProject(f.grant,controller.signal,lifecycle);
    const before=lifecycle.snapshot();assert.equal(before.resources.length,1);
    assert.equal(before.resources[0]?.kind,'host');assert.equal(before.resources[0]?.local,'active');
    assert.ok(before.resources[0]?.startedEvidenceId);
    lifecycle.seal('native_terminal');let closed=false;
    const drain=lifecycle.close().then(receipt=>{closed=true;return receipt;});
    await new Promise(resolve=>setTimeout(resolve,20));assert.equal(closed,false);
    assert.equal(await service.close(),true);
    const receipt=await drain;assert.equal(receipt.releaseEligible,true);
    assert.equal(receipt.resources[0]?.confirmation?.proof,'host_tree_exit');
  }finally{await service?.close();await f.cleanup();}
});

test('native RO cancellation drains helper before exact lifecycle close; mismatched signal cannot start',async()=>{
  const f=await fixture(),controller=new AbortController();
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'ro-cancel',contractId:'contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist:()=>{}});
  let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    await assert.rejects(openReadOnlyProject(f.grant,new AbortController().signal,lifecycle));
    assert.equal(lifecycle.snapshot().resources.length,0);
    service=await openReadOnlyProject(f.grant,controller.signal,lifecycle);
    lifecycle.requestStop('user_cancel');
    await assert.rejects(service.request({id:'late',op:'stat',path:''}));
    assert.equal(await service.close(),true);
    const receipt=await lifecycle.close();assert.equal(receipt.releaseEligible,true);
    assert.equal(receipt.resources[0]?.confirmation?.proof,'host_tree_exit');
  }finally{await service?.close();await f.cleanup();}
});

test('native RO helper killed without its child-exit proof leaves the lifecycle protected',async()=>{
  const f=await fixture(),controller=new AbortController();
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'ro-unknown',contractId:'contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist:()=>{}});
  let service:Awaited<ReturnType<typeof openReadOnlyProject>>|undefined;
  try{
    service=await openReadOnlyProject(f.grant,controller.signal,lifecycle);
    const {stdout}=await promisify(execFile)('/bin/ps',['-axo','pid=,ppid=,command='],{maxBuffer:1024*1024});
    const children=stdout.split('\n').map(line=>/^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter(row=>row&&Number(row[2])===process.pid&&row[3]?.includes('project-readonly-host.py '+f.path+' '));
    assert.equal(children.length,1);const pid=Number(children[0]![1]);
    process.kill(pid,'SIGKILL'); // This fixture never opens SQLite or spawns a keeper.
    assert.equal(await service.settled,false);
    assert.equal(await service.close(),false);
    const receipt=await lifecycle.close();assert.equal(receipt.releaseEligible,false);
    assert.equal(receipt.resources[0]?.local,'unknown');
    assert.equal(receipt.resources[0]?.confirmation,undefined);
  }finally{await service?.close();await f.cleanup();}
});
