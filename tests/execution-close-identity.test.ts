import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';
import { createCollaborationRuntime } from '../server/collaboration/runtime.js';

test('cancelling while an exact native identity subprocess is live must not confirm execution teardown', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'r4-isolated-identity-cancel-'));
  const fake=join(dir,'fake-claude'),entered=join(dir,'probe-pid'),release=join(dir,'release');
  const key='HYDRA_R4_IDENTITY_SYNTHETIC_KEY';
  process.env[key]='synthetic-local-only';
  delete process.env.COLLAB_PROJECT_VM_CONFIG;
  const script=`#!/bin/sh
trap '' TERM
case "$1" in
  --version)
    printf '%s' "$$" > "${entered}"
    while [ ! -f "${release}" ]; do sleep 0.03; done
    printf '2.0.0 (synthetic identity only)\\n'
    ;;
  *) printf 'Unexpected non-identity subprocess\\n' >&2; exit 77 ;;
esac
`;
  await writeFile(fake,script,{mode:0o700});
  const built=createCollaborationRuntime({claudePath:fake});
  let probeSettled=false,invokeCalls=0;
  const runtime={executionClosePolicy:'drain-v1' as const,probe:async()=>[],
    sessionIdentity:async (request:Parameters<NonNullable<typeof built.sessionIdentity>>[0])=>{
      try{return await built.sessionIdentity!(request);}finally{probeSettled=true;}
    },
    invoke:async()=>{invokeCalls++;throw Error('fixture never runs a model');},
  };
  const workspace=join(dir,'workspace');await mkdir(workspace);
  const app=await createApplication({dataDir:join(dir,'data'),workspace,port:0,collaborationRuntime:runtime});
  try{
    const store=app.collaborationStore;
    store.saveAccount({id:'synthetic',name:'Synthetic',provider:'claude',auth:'api',apiKeyEnv:key,baseUrl:'http://127.0.0.1:9'});
    store.saveMember({id:'synthetic',name:'Synthetic',carrier:'claude-cli',accountId:'synthetic',model:'synthetic',instructions:'Only local fixture',enabled:true,accountBinding:'override',modelBinding:'override'});
    const cid=store.create({requestId:randomUUID(),title:'R4 cancel local identity',memberIds:['synthetic'],defaultMemberId:'synthetic'}).conversation.id;
    const {url}=await app.start();
    const post=(path:string,body:unknown)=>fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify(body)});
    const sent=await post('/api/conversations/'+cid+'/messages',{requestId:randomUUID(),content:'请核对合成材料。'});
    assert.equal(sent.status,201);
    let pid=0;
    for(let i=0;i<130&&!pid;i++){pid=Number(await readFile(entered,'utf8').catch(()=>''));if(!pid)await sleep(20);}
    assert(pid>0);
    process.kill(pid,0);
    assert.equal(probeSettled,false);
    const original=store.detail(cid).invocations[0]!;
    assert.equal(store.contract(original.id).executionClosePolicy,'drain-v1');
    assert.equal(original.status,'prepared');
    assert.equal(original.dispatchStarted,false);
    assert.equal(original.executionClose?.phase,'open');
    assert.equal(original.teardown,'unknown');
    const response=await post('/api/invocations/'+original.id+'/cancel',{});
    assert.equal(response.status,200);
    process.kill(pid,0);
    const current=store.invocation(original.id);
    const evidence=store.detail(cid).evidence.filter(e=>e.invocationId===original.id);
    const during={pid,probeAlive:true,probeSettled,dispatchStarted:current.dispatchStarted,teardown:current.teardown,status:current.status,
      closePhase:current.executionClose?.phase??null,acceptance:current.acceptance,invokeCalls,evidence:evidence.map(e=>e.kind),supplierCalls:0};
    await writeFile(release,'continue');
    for(let i=0;i<150&&!probeSettled;i++)await sleep(20);
    assert.equal(probeSettled,true);
    let processExited=false;
    try{process.kill(pid,0);}catch(error){processExited=(error as NodeJS.ErrnoException).code==='ESRCH';}
    assert(processExited);
    await sleep(40);
    const finished=store.invocation(original.id);
    console.log(JSON.stringify({during,after:{probeSettled,processExited,teardown:finished.teardown,status:finished.status,invokeCalls}}));
    assert.equal(during.invokeCalls,0);
    assert.equal(during.status,'cancel_requested');
    assert.equal(finished.status,'cancelled');
    assert.notEqual(during.closePhase,null);
    assert.equal(during.teardown,'unknown','do not confirm teardown while the exact identity subprocess is still alive');
    assert.equal(finished.teardown,'confirmed','confirm teardown once the exact probe has settled without model dispatch');
  }finally{
    await writeFile(release,'continue');
    await app.close();
    await rm(dir,{recursive:true,force:true});
    delete process.env[key];
  }
});
