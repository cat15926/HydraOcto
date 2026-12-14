import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,stat,rm,readFile,readdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ProjectPreviews} from '../server/collaboration/project-preview.js';
import type {Conversation} from '../shared/collaboration.js';
import type {ManagedJobOwnerReceipt} from '../shared/execution-lifecycle.js';
async function fixture(journal=true){
  const root=await realpath(await mkdtemp(join(tmpdir(),'r4-job-'))),project=join(root,'project');await mkdir(project);const info=await stat(project);
  const room:Conversation={id:'room',title:'synthetic job',memberIds:['codex'],defaultMemberId:'codex',createdAt:'',updatedAt:'',workspaceGrant:{path:project,device:info.dev,inode:info.ino,mode:'project-work',revision:1,authorizedAt:new Date().toISOString()}};
  let calls=0,accepted=false;
  const previews=new ProjectPreviews(()=>room,async request=>{calls++;if(journal)assert.equal(accepted,true);await new Promise<void>(resolve=>request.signal.addEventListener('abort',()=>resolve(),{once:true}));},journal?join(root,'journal'):undefined);
  const identity={invocationId:'run',contractId:'contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0};
  return {root,room,previews,identity,calls:()=>calls,accept:()=>{accepted=true;},close:async()=>{await previews.close();await rm(root,{recursive:true,force:true});}};
}
test('background manager durable receipt precedes task dispatch; closing execution need not await service lifespan',async()=>{
  const f=await fixture();let receipt:ManagedJobOwnerReceipt|undefined;
  try{
    const state=f.previews.start('room',null,1,'service',undefined,{identity:f.identity,accept:r=>{const state=JSON.parse(readFileSync(join(f.root,'journal','room.json'),'utf8'));assert.equal(state.id,r.managedJobId);assert.equal(state.settled,false);receipt=r;f.accept();}});
    assert.equal(state.status,'starting');assert.equal(f.calls(),1);assert.ok(receipt);assert.equal(receipt.identity.invocationId,'run');assert.equal(receipt.managedJobId,state.id);
    const file=join(f.root,'journal','owner-'+receipt.id+'.json');assert.deepEqual(JSON.parse(await readFile(file,'utf8')),receipt);assert.equal((await stat(file)).mode&0o777,0o600);
    await f.previews.endAndWait('room',state.id);assert.equal(f.previews.state('room').status,'stopped');
  }finally{await f.close();}
});
test('existing background instance is not reassigned or cancelled by a new caller',async()=>{
  const f=await fixture();try{
    const first=f.previews.start('room',null,1,'service',undefined,{identity:f.identity,accept:()=>f.accept()});
    const existing=f.previews.start('room',first.id,1,'service',undefined,{identity:{...f.identity,invocationId:'another'},accept:()=>{throw new Error('must not transfer existing job');}});
    assert.equal(existing.id,first.id);assert.equal(f.calls(),1);assert.equal((await readdir(join(f.root,'journal'))).filter(n=>n.startsWith('owner-')).length,1);
  }finally{await f.close();}
});
test('new-policy background work cannot start without persistent ownership storage',async()=>{
  const f=await fixture(false);try{assert.throws(()=>f.previews.start('room',null,1,'service',undefined,{identity:f.identity,accept:()=>{throw new Error('not reached');}}),/持久归属/);assert.equal(f.calls(),0);}finally{await f.close();}
});
test('a rejected exact owner acceptance preserves its receipt but never launches the job',async()=>{
  const f=await fixture();try{assert.throws(()=>f.previews.start('room',null,1,'service',undefined,{identity:f.identity,accept:()=>{throw new Error('synthetic receipt rejected');}}),/receipt rejected/);assert.equal(f.calls(),0);assert.equal(f.previews.state('room').status,'failed');assert.equal((await readdir(join(f.root,'journal'))).filter(n=>n.startsWith('owner-')).length,1);}finally{await f.close();}
});

test('required manager journal write fails before owner transfer; restart exposes failed pending state',async()=>{
  const f=await fixture();let accepted=false;
  try{
    const original=(f.previews as any).save.bind(f.previews);let saves=0;
    (f.previews as any).save=(...args:unknown[])=>{saves++;if(saves===1)throw new Error('synthetic journal write failed');return original(...args);};
    assert.throws(()=>f.previews.start('room',null,1,'service',undefined,{identity:f.identity,accept:()=>{accepted=true;}}),/journal write failed/);
    assert.equal(accepted,false);assert.equal(f.calls(),0);assert.equal(f.previews.state('room').status,'failed');
    const journal=JSON.parse(await readFile(join(f.root,'journal','room.json'),'utf8'));assert.equal(journal.status,'failed');assert.equal(journal.settled,true);
    const restarted=new ProjectPreviews(()=>f.room,undefined,join(f.root,'journal'));try{assert.equal(restarted.state('room').status,'failed');}finally{await restarted.close();}
  }finally{await f.close();}
});
