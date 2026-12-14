import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {CollaborationEngine} from '../server/collaboration/engine.js';
import {sessionFingerprint} from '../server/collaboration/continuity.js';
import type {CollaborationRuntime,ConversationDetail,RuntimeRequest,SourceWork} from '../shared/collaboration.js';
import type {Obligation} from '../shared/obligations.js';

// Real persistence, input assembly and engine callbacks; no HTTP listener, CLI,
// provider, VM or mocked store transitions. Old rows are synthetic pre-rollout data.
async function fixture(action:(request:RuntimeRequest)=>Promise<string>) {
  const directory=await mkdtemp(join(tmpdir(),'tool-guidance-rollout-')),dbPath=join(directory,'platform.sqlite');
  let owner=new Store(dbPath),store=new CollaborationStore(owner,{atomicFollowup:true});
  const calls:RuntimeRequest[]=[],failures:string[]=[];
  const runtime:CollaborationRuntime={probe:async()=>[],invoke:async request=>{
    calls.push(request);
    try {
      const contract=store.contract(request.invocationId);
      assert.equal(request.toolGuidancePolicy,contract.toolGuidancePolicy);
      assert.equal(request.prompt,store.prompt(request.invocationId));
      request.onEvent({kind:'accepted',detail:{source:'synthetic_tool_guidance_test'}});
      const text=await action(request);
      request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});
      return {text,continuity:'fresh'};
    } catch(error) {
      failures.push(error instanceof Error ? error.stack??error.message : String(error));
      request.onEvent({kind:'process_exit',detail:{confirmed:true,code:1}});throw error;
    }
  }};
  let engine=new CollaborationEngine(store,runtime,{workspace:directory});
  const room=store.create({requestId:randomUUID(),title:'合成策略发布边界',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation;
  const h={calls,failures,room,
    get store(){return store;},get owner(){return owner;},
    send:(content:string,guard=false)=>store.send(room.id,{requestId:randomUUID(),content,...(guard?{responsibilityGuard:true}:{})}),
    oldSource(source:SourceWork) {
      const old={...source};delete old.toolGuidancePolicy;
      owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(old),old.id);
      return old;
    },
    start:()=>engine.start(),stop:()=>engine.stop(),
    async restart(){await engine.stop();owner.close();owner=new Store(dbPath);store=new CollaborationStore(owner,{atomicFollowup:true});engine=new CollaborationEngine(store,runtime,{workspace:directory});},
    async wait(predicate:(detail:ConversationDetail)=>boolean) {
      const deadline=Date.now()+5000;
      do {engine.kick();if(failures.length)throw new Error(failures.join('\n'));const detail=store.detail(room.id);if(predicate(detail))return detail;
        await new Promise(resolve=>setTimeout(resolve,10));
      } while(Date.now()<deadline);
      throw new Error('Synthetic engine did not settle: '+JSON.stringify(store.detail(room.id).invocations.map(i=>({id:i.id,status:i.status,error:i.error}))));
    },
    async close(){await engine.stop();owner.close();await rm(directory,{recursive:true,force:true});},
  };
  return h;
}
const call=(r:RuntimeRequest,name:string,args:Record<string,unknown>)=>r.onToolCall(name,args,randomUUID()) as Promise<any>;
const finished=(d:ConversationDetail,n:number)=>d.invocations.length===n&&d.invocations.every(i=>i.status==='succeeded'&&i.teardown==='confirmed');
function roster(request:RuntimeRequest):{id:string;authorizedTools:string[]}[] {
  const line=request.prompt.split('可协作成员目录（职责不扩展工具权限）：')[1]?.split('\n')[0];assert.ok(line);
  return JSON.parse(line);
}

test('capability marker reaches the actual engine RuntimeRequest and current-only context for ordinary new work',async()=>{
  const h=await fixture(async request=>{
    assert.equal(request.toolGuidancePolicy,'capability-v1');
    assert.deepEqual(roster(request).find(m=>m.id==='codex')!.authorizedTools,[]);
    assert(roster(request).find(m=>m.id===request.member.id)!.authorizedTools.includes('workspace_read'));
    return '升序是从小到大。';
  });
  try {
    const sent=h.send('@Claude 解释升序。');assert.equal(sent.source.toolGuidancePolicy,'capability-v1');h.start();
    const detail=await h.wait(d=>finished(d,1)),contract=h.store.contract(h.calls[0]!.invocationId);
    assert.equal(contract.primarySourceId,sent.source.id);assert.equal(contract.toolGuidancePolicy,'capability-v1');
    assert.equal(detail.obligations?.length,0);
    const identity={supported:true,fingerprint:'synthetic-runtime',reason:'test'},legacy={...contract};delete legacy.toolGuidancePolicy;
    assert.notEqual(sessionFingerprint(contract,identity),sessionFingerprint(legacy,identity));
    assert.equal(sessionFingerprint(legacy,identity),sessionFingerprint({...legacy,toolGuidancePolicy:undefined},identity));
  } finally {await h.close();}
});

for(const legacy of [false,true]) test(legacy ?
  'queued legacy atomic work stays unmarked across restart, child dispatch and owner return' :
  'new guarded root, child and owner return preserve one capability marker through three real engine invocations',async()=>{
  let phase=0,rootId='',childId='';
  const h=await fixture(async request=>{
    assert.equal(request.toolGuidancePolicy,legacy?undefined:'capability-v1');
    const other=roster(request).find(m=>m.id!==request.member.id)!;
    assert.equal(other.authorizedTools.length===0,!legacy,'input uses its own frozen guidance version');
    const listed=await call(request,'obligation_list',{});
    if(++phase===1) {
      const root=listed.obligations.find((o:Obligation)=>!o.parentId);assert.ok(root);rootId=root.id;
      assert.equal(root.toolGuidancePolicy,legacy?undefined:'capability-v1');
      const sent=await call(request,'collaboration_request',{targets:['codex'],content:'核对两处日期，并向我报告。',delivery:{acceptance:'说明首末两处日期及核对结论'}});
      assert.equal(sent.obligationId,rootId);childId=sent.childId;return '已请求独立核对。';
    }
    if(phase===2) {
      assert.equal(request.member.id,'codex');const child=listed.obligations.find((o:Obligation)=>o.id===childId);assert.equal(child.parentId,rootId);
      await call(request,'obligation_report',{obligationId:childId,version:child.version,outcome:'failed',summary:'首日为 1 日，末日为 2 日；日期不一致。'});
      return '两处日期不同，已报告。';
    }
    assert.equal(phase,3);assert.equal(request.member.id,'claude');
    const receipt=listed.receipts.find((r:any)=>r.childId===childId);
    await call(request,'obligation_review_report',{childId,reportRevision:receipt.reportRevision,decision:'accept',reviewedOutcome:'failed',reason:'报告包含准确日期及依据，接受负结论。'});
    await call(request,'obligation_deliver',{summary:'已独立核对，首末日期不一致。'});return '已独立核对，首末日期不一致。';
  });
  try {
    const sent=h.send('@Claude 请组织同伴核对首末日期，由你验收并交付结论。',true);
    if(legacy){h.oldSource(sent.source);await h.restart();}
    h.start();const detail=await h.wait(d=>finished(d,3)&&d.obligations?.some(o=>o.id===rootId&&o.state==='delivered')===true);
    assert.deepEqual(h.calls.map(r=>r.member.id),['claude','codex','claude']);
    assert.equal(detail.sources.length,3);assert.equal(detail.obligations!.length,2);
    assert.equal(detail.obligations!.find(o=>o.id===rootId)!.originSourceId,sent.source.id);
    for(const source of detail.sources) assert.equal(source.toolGuidancePolicy,legacy?undefined:'capability-v1');
    for(const obligation of detail.obligations!) assert.equal(obligation.toolGuidancePolicy,legacy?undefined:'capability-v1');
    for(const run of detail.invocations) assert.equal(h.store.contract(run.id).toolGuidancePolicy,legacy?undefined:'capability-v1');
    assert.deepEqual(detail.invocations[0]!.roomMember,detail.invocations[2]!.roomMember);
  } finally {await h.close();}
});

test('mixed issuing contract and origin policies cannot upgrade legacy derived work or an existing root',async()=>{
  let first=true;
  const h=await fixture(async request=>{
    if(first){first=false;assert.equal(request.toolGuidancePolicy,undefined);
      await call(request,'obligation_wait',{goal:'收到新版材料后核对并汇报',condition:'材料已发布新版',kind:'event',deadline:new Date(Date.now()+600_000).toISOString(),
        plan:{currentStatus:'等待新版材料',resumeAction:'读取新版并核对，然后交付结果',deadlineBasis:'member_checkpoint',deadlineReason:'成员设置检查点，非用户截止时间'}});
      return '已登记，材料更新后继续核对。';}
    assert.equal(request.toolGuidancePolicy,'capability-v1');return '这是独立的即时答复。';
  });
  try {
    const old=h.send('@Claude 材料更新后请核对并汇报。');h.oldSource(old.source);await h.restart();h.start();
    const before=await h.wait(d=>finished(d,1)&&d.obligations?.some(o=>o.state==='waiting')===true);
    const original=structuredClone(before.obligations![0]!);assert.equal(original.toolGuidancePolicy,undefined);
    const fresh=h.send('@Claude 现在只解释升序含义。');await h.wait(d=>finished(d,2));await h.stop();
    const oldRun=h.calls[0]!,newRun=h.calls[1]!;
    for(const [issuer,origin] of [[newRun,old.source],[oldRun,fresh.source]] as const){
      const derived=h.store.admitSource({conversationId:h.room.id,kind:'job_result',content:'合成准确接回',requestedTargets:['claude'],
        authorMemberId:issuer.member.id,parentInvocationId:issuer.invocationId,coordinationOriginSourceId:origin.id,depth:1});
      assert.equal(derived.followupPolicy,'atomic-followup-v1');assert.equal(derived.toolGuidancePolicy,undefined);
    }
    assert.deepEqual(h.store.obligations.list(h.room.id).find(o=>o.id===original.id),original,'later policy rollout must not rewrite an existing legacy root');
  } finally {await h.close();}
});
