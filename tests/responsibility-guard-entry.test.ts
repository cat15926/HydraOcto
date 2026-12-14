import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createApplication} from '../server/index.js';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {runtimeTools} from '../server/collaboration/runtime-common.js';
import {WAIT_PRESENTATION_V2_GUIDANCE,waitPresentationGuidance} from '../server/collaboration/obligation-tools.js';

// Entry/contract tests use synthetic data and no model/VM execution.
function fixture(available=true) {
  const dir=mkdtempSync(join(tmpdir(),'guard-entry-')),workspace=join(dir,'project');mkdirSync(workspace);
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available})});
  const cid=store.create({requestId:randomUUID(),title:'26 entry',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const input=(content='@Codex 请修复原文件')=>({requestId:randomUUID(),content,responsibilityGuard:true});
  return {dir,workspace,owner,store,cid,input,close(){owner.close();rmSync(dir,{recursive:true,force:true});}};
}

test('RG-11 HTTP rejects unsupported flags without sending and advertises capability explicitly',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'guard-http-'));let calls=0;
  const app=await createApplication({dataDir:dir,port:0,startWorker:false,atomicFollowup:true,
    collaborationRuntime:{probe:async()=>[],invoke:async()=>{calls++;throw Error('Real execution forbidden');}}});
  try {
    const {url}=await app.start(),bootstrap=await(await fetch(url+'/api/collaboration/bootstrap')).json();
    assert.equal(bootstrap.responsibilityGuard,true);
    const post=async(path:string,body:unknown)=>{const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':bootstrap.csrfToken},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
    const created=await post('/api/conversations',{requestId:randomUUID(),title:'guard HTTP',memberIds:['codex','claude'],defaultMemberId:'codex'});
    const cid=created.body.conversation.id,path='/api/conversations/'+cid+'/messages';
    for(const override of [{responsibilityGuard:'true'},{responsibilityGuard:1},{responsibilityGuard:null},{privateTo:['codex']},{deliveryMode:'continue_current'}]) {
      const result=await post(path,{requestId:randomUUID(),content:'@Codex 核对结果',responsibilityGuard:true,...override});
      assert.equal(result.status,400,JSON.stringify(override));
      assert.equal(app.collaborationStore.detail(cid).sources.length,0);
    }
    const payload={requestId:randomUUID(),content:'@Codex 核对结果',responsibilityGuard:true};
    const sent=await post(path,payload);assert.equal(sent.status,201);assert.equal(sent.body.source.responsibilityGuard,'required-v1');
    assert.equal(app.collaborationStore.obligations.list(cid).length,0);
    app.collaborationStore.options.atomicFollowup=false;
    assert.equal((await(await fetch(url+'/api/collaboration/bootstrap')).json()).responsibilityGuard,false);
    const replay=await post(path,payload);assert.equal(replay.status,200);assert.equal(replay.body.source.id,sent.body.source.id);
    assert.equal((await post(path,{...payload,responsibilityGuard:false})).status,409);
    assert.equal((await post(path,{...payload,requestId:randomUUID()})).status,409);
    assert.equal(app.collaborationStore.detail(cid).sources.length,1);assert.equal(calls,0);
  } finally {await app.close();rmSync(dir,{recursive:true,force:true});}
});

test('RG-07 request replay remains strict about omitted versus false and never toggles an existing request',()=>{
  const h=fixture();try {
    const request={requestId:randomUUID(),content:'@Codex 解释排序。'};
    const first=h.store.send(h.cid,request);assert.equal(h.store.send(h.cid,request).source.id,first.source.id);
    assert.throws(()=>h.store.send(h.cid,{...request,responsibilityGuard:false}),/幂等|请求|request|参数/i);
    assert.throws(()=>h.store.send(h.cid,{...request,responsibilityGuard:true}),/幂等|请求|request|参数/i);
    assert.equal(h.store.detail(h.cid).sources.length,1);assert.equal(h.store.obligations.list(h.cid).length,0);
  }finally{h.close();}
});

test('RG-12 pending project requirement survives response loss, rollout disable and conversion to consultation',()=>{
  const h=fixture(false);try {
    const input=h.input(),first=h.store.projects.submit(h.cid,input);assert.ok('intent' in first);
    assert.equal(first.intent.responsibilityGuard,'required-v1');
    assert.deepEqual(h.store.projects.submit(h.cid,input),first);
    assert.equal(h.store.detail(h.cid).sources.length,0);assert.equal(h.store.obligations.list(h.cid).length,0);
    const preview=h.store.workbench.previewWorkspace(h.cid,{path:h.workspace,mode:'project-work',intentId:first.intent.id});
    assert.throws(()=>h.store.workbench.applyPreview({requestId:randomUUID(),previewId:preview.id},h.cid));
    assert.equal(h.store.detail(h.cid).sources.length,0);
    h.store.options.atomicFollowup=false;
    const key=randomUUID(),resolved=h.store.projects.resolve(h.cid,first.intent.id,'consult',first.intent.revision,key);
    assert.ok('source' in resolved.result);assert.equal(resolved.result.source.responsibilityGuard,'required-v1');assert.equal(resolved.result.source.projectWork,undefined);
    assert.equal(h.store.projects.resolve(h.cid,first.intent.id,'consult',first.intent.revision,key).replayed,true);
    assert.throws(()=>h.store.workbench.applyPreview({requestId:randomUUID(),previewId:preview.id},h.cid));
    assert.throws(()=>h.store.projects.resolve(h.cid,first.intent.id,'cancel',1,randomUUID()));
    assert.equal(h.store.detail(h.cid).sources.length,1);
    const admitted=h.store.admitNext();assert.ok(admitted);assert.equal(h.store.obligations.list(h.cid).length,1);
    assert.equal(h.store.contract(admitted.invocations[0]!.id).responsibilityGuard,'required-v1');
  }finally{h.close();}
});

test('RG-12 cancellation wins over a stale confirmation; successful confirmation replays only one guarded source',()=>{
  for(const cancelFirst of [true,false]) {
    const h=fixture();try {
      const pending=h.store.projects.submit(h.cid,h.input());assert.ok('intent' in pending);
      const preview=h.store.workbench.previewWorkspace(h.cid,{path:h.workspace,mode:'project-work',intentId:pending.intent.id});
      const confirm={requestId:randomUUID(),previewId:preview.id};
      if(cancelFirst) {
        h.store.projects.resolve(h.cid,pending.intent.id,'cancel',1,randomUUID());
        assert.throws(()=>h.store.workbench.applyPreview(confirm,h.cid));
        assert.equal(h.store.detail(h.cid).sources.length,0);assert.equal(h.store.obligations.list(h.cid).length,0);
      } else {
        h.store.workbench.applyPreview(confirm,h.cid);assert.equal(h.store.workbench.applyPreview(confirm,h.cid).replayed,true);
        assert.throws(()=>h.store.projects.resolve(h.cid,pending.intent.id,'cancel',1,randomUUID()));
        const d=h.store.detail(h.cid);assert.equal(d.sources.length,1);assert.equal(d.sources[0]!.responsibilityGuard,'required-v1');assert.equal(d.sources[0]!.projectWork,true);
      }
    }finally{h.close();}
  }
});

test('RG-03 context and native tools agree that a prebound root must be formally delivered',()=>{
  const h=fixture();try {
    h.store.send(h.cid,h.input('@Codex 核对当下材料，给出本次结论。'));
    const run=h.store.admitNext()!.invocations[0]!,contract=h.store.contract(run.id),input=h.store.prepareInput(run.id);
    assert.equal(input.manifest.renderVersion,'responsibility-guard-input-v1');
    assert.match(input.prompt,/本轮已由平台登记或关联责任/);assert.doesNotMatch(input.prompt,/普通问题直接回答|不必调用责任工具|A request for the current assessment can be answered with the actual result now/);
    const definitions=runtimeTools({...contract,mayRequestPublicStatement:true});
    assert.equal(contract.mayProposeProject,undefined);
    assert.equal(definitions.some(t=>t.name==='project_work_propose'),false);
    const open=definitions.find(t=>t.name==='obligation_open')!,wait=definitions.find(t=>t.name==='obligation_wait')!,request=definitions.find(t=>t.name==='collaboration_request')!;
    assert.match(open.description,/already has/);assert.doesNotMatch(open.description,/need no commitment/);
    assert.match(wait.description,/Omit goal/);assert.match(wait.description,/ordinary text alone does not close/);
    assert.match(request.description,/Omit delivery.goal/);assert.doesNotMatch(request.description,/with delivery.goal on the first delegation/);
    assert.equal(waitPresentationGuidance(),WAIT_PRESENTATION_V2_GUIDANCE);
    const legacy=runtimeTools({...contract,responsibilityGuard:undefined});
    assert.match(legacy.find(t=>t.name==='obligation_open')!.description,/need no commitment/);
  }finally{h.close();}
});

test('RG-08 deferred routing commits a retryable delivery before guard failure, without an automatic failure loop',()=>{
  const h=fixture();try {
    const {source}=h.store.send(h.cid,{...h.input('请核对材料。'),resolveWhenIdle:true});
    h.owner.db.exec("CREATE TRIGGER guard_fault BEFORE INSERT ON cc_obligations BEGIN SELECT RAISE(ABORT,'synthetic fault'); END");
    assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.store.detail(h.cid).sources[0]!.bindingState,'bound');
    assert.equal(h.store.detail(h.cid).deliveries.length,1);
    assert.equal(h.store.admitNext(),undefined);
    const failed=h.store.detail(h.cid),held=failed.deliveries[0]!;
    assert.equal(held.status,'held');assert.match(held.holdReason!,/责任登记未完成/);
    assert.equal(failed.invocations.length,0);assert.equal(failed.obligations!.length,0);assert.equal(failed.tasks!.length,0);
    for(let n=0;n<3;n++)assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.store.detail(h.cid).events.filter(e=>e.type==='responsibility.guard_failed').length,1);
    h.owner.db.exec('DROP TRIGGER guard_fault');
    h.store.recheckDelivery(held.id,{requestId:randomUUID(),expectedDeliveryRevision:held.revision,expectedSourceRevision:failed.sources[0]!.revision});
    assert.ok(h.store.admitNext());assert.equal(h.store.obligations.list(h.cid).length,1);
  }finally{h.close();}
});

test('RG-11 an in-flight guard cannot create a separate project proposal that would abandon its existing root',()=>{
  const h=fixture();try {
    h.store.send(h.cid,h.input('@Codex 只读分析当前材料。'));
    const run=h.store.admitNext()!.invocations[0]!;
    h.store.startInvocation(run.id);h.store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_guard_entry'}});
    assert.throws(()=>h.store.projects.propose(run.id,{nextStep:'修复项目文件中的问题'},randomUUID()),/不支持中途/);
    assert.equal(h.store.projects.pending(h.cid).length,0);assert.equal(h.store.obligations.list(h.cid).length,1);
    assert.equal(h.store.obligations.list(h.cid)[0]!.state,'open');
  }finally{h.close();}
});
