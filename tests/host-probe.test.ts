import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import {runHostProbe,createHostProbeGroup} from '../server/collaboration/host-probe.js';
import {RuntimeOutcomeUnknown} from '../server/collaboration/runtime-common.js';
function scope(){
  const controller=new AbortController();
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:randomUUID(),contractId:randomUUID(),lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller,persist(){}});
  return {controller,executionLifecycle:lifecycle,signal:controller.signal};
}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){assert.equal((error as NodeJS.ErrnoException).code,'ESRCH');return false;}};
async function pidAt(path:string){for(let n=0;n<100;n++){const pid=Number(await readFile(path,'utf8').catch(()=>''));if(pid)return pid;await sleep(10);}throw new Error('Synthetic process did not enter.');}
test('host preparation confirms only actual close plus empty group, with precise host resource',async()=>{
  const s=scope(),result=await runHostProbe(process.execPath,['-e','process.stdout.write("合成内容")'],{},s);
  assert.equal(result.stdout,'合成内容');s.executionLifecycle.seal('adapter_finished');
  const receipt=await s.executionLifecycle.close();assert.equal(receipt.releaseEligible,true);
  assert.equal(receipt.resources[0]!.kind,'host');assert.equal(receipt.resources[0]!.confirmation?.proof,'host_tree_exit');
});
test('missing executable confirms not_started, never fabricates process exit',async()=>{
  const s=scope();await assert.rejects(runHostProbe('/missing-synthetic-host-probe',[],{},s));
  s.executionLifecycle.seal('adapter_finished');const receipt=await s.executionLifecycle.close();
  assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources[0]!.confirmation?.proof,'not_started');assert.equal(receipt.resources[0]!.startedEvidenceId,undefined);
});
test('synchronous spawn rejection settles the pre-registered lane as not_started',async()=>{
  const s=scope();await assert.rejects(runHostProbe('invalid\0command',[],{},s));
  s.executionLifecycle.seal('adapter_finished');const receipt=await s.executionLifecycle.close();
  assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources[0]!.confirmation?.proof,'not_started');
});
test('already cancelled scope starts no new subprocess',async()=>{
  const s=scope();s.controller.abort();await assert.rejects(runHostProbe(process.execPath,['-e','process.exit(99)'],{},s));
  assert.equal(s.executionLifecycle.snapshot().resources.length,0);
});
test('cancel cannot settle while a SIGTERM-resistant exact child is alive; force exit is observed',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'host-probe-cancel-')),file=join(dir,'pid'),s=scope();
  try{
    const pending=runHostProbe(process.execPath,['-e',`require('fs').writeFileSync(process.argv[1],String(process.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)`,file],{},s);
    const rejected=assert.rejects(pending);const pid=await pidAt(file);s.controller.abort();
    assert.equal(alive(pid),true);assert.equal(s.executionLifecycle.snapshot().resources[0]!.local,'active');
    const closed=s.executionLifecycle.close();await rejected;const receipt=await closed;
    assert.equal(alive(pid),false);assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources[0]!.confirmation?.proof,'host_tree_exit');
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('remote command failure is unknown even if local transport exits; no VM is called',async()=>{
  const s=scope();await assert.rejects(runHostProbe(process.execPath,['-e','process.exit(17)'],{remote:true},s),RuntimeOutcomeUnknown);
  s.executionLifecycle.seal('adapter_finished');const receipt=await s.executionLifecycle.close();
  assert.equal(receipt.releaseEligible,false);assert.equal(receipt.resources[0]!.local,'unknown');
});
test('a registered cleanup lane can drain after stop, but never after lane close',async()=>{
  const s=scope(),group=createHostProbeGroup(s);
  await group.exec(process.execPath,['-e','process.stdout.write("initial")'],{});s.controller.abort();
  await group.exec(process.execPath,['-e','process.stdout.write("cleanup")'],{signal:new AbortController().signal});
  await group.close();assert.throws(()=>group.exec(process.execPath,[],{}));
  const receipt=await s.executionLifecycle.close();assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources.length,1);
});
test('one unknown child prevents preparation group close even after another succeeds',async()=>{
  const s=scope(),group=createHostProbeGroup(s);
  await assert.rejects(group.exec(process.execPath,['-e','process.exit(4)'],{remote:true}),RuntimeOutcomeUnknown);
  await group.exec(process.execPath,['-e','process.exit(0)'],{});
  await assert.rejects(group.close(),RuntimeOutcomeUnknown);s.executionLifecycle.seal('adapter_finished');assert.equal((await s.executionLifecycle.close()).releaseEligible,false);
});
test('bounded timeout rejects after observed local exit without claiming a successful command',async()=>{
  const s=scope();await assert.rejects(runHostProbe(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:80},s));
  s.executionLifecycle.seal('adapter_finished');const receipt=await s.executionLifecycle.close();assert.equal(receipt.releaseEligible,true);
});
test('unavailable OS process-group observation stays unknown after exact child close, with bounded wait',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'host-probe-observation-')),file=join(dir,'pid'),release=join(dir,'release'),s=scope();
  const originalKill=process.kill;let pid=0;
  try{
    const pending=runHostProbe(process.execPath,['-e',`const fs=require('fs');fs.writeFileSync(process.argv[1],String(process.pid));const t=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(t);process.exit(0)}},10)`,file,release],{},s);
    const rejected=assert.rejects(pending,RuntimeOutcomeUnknown);pid=await pidAt(file);
    // Only the exact group's observation is made unavailable; real signals still use the OS.
    process.kill=((id:number,signal?:number|NodeJS.Signals)=>{if(id===-pid&&signal===0)throw Object.assign(new Error('synthetic denied observation'),{code:'EPERM'});return originalKill(id,signal);}) as typeof process.kill;
    await import('node:fs/promises').then(fs=>fs.writeFile(release,'done'));
    const started=Date.now();await rejected;assert.ok(Date.now()-started<4500);
    s.executionLifecycle.seal('adapter_finished');const receipt=await s.executionLifecycle.close();
    assert.equal(receipt.releaseEligible,false);assert.equal(receipt.resources[0]!.local,'unknown');
  }finally{process.kill=originalKill;if(pid)assert.equal(alive(pid),false);await rm(dir,{recursive:true,force:true});}
});
