import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';
import { runtimeTools } from '../server/collaboration/runtime-common.js';
import type { CollaborationRuntime, ConversationDetail, RuntimeRequest } from '../shared/collaboration.js';
import type { Obligation } from '../shared/obligations.js';

// Real HTTP and engine transitions, entirely synthetic runtime events and tool
// choices. These tests never call a CLI, provider, VM or model.
async function fixture(invoke:(request:RuntimeRequest)=>Promise<string>) {
  const directory=await mkdtemp(join(tmpdir(),'guard-engine-')),calls:RuntimeRequest[]=[],beforeAccept:ConversationDetail[]=[],failures:string[]=[];
  let app:Awaited<ReturnType<typeof createApplication>>;
  const runtime:CollaborationRuntime={probe:async()=>[],invoke:async request=>{
    calls.push(request);
    try {
      // Capture at the adapter boundary, before emitting any synthetic acceptance.
      const detail=app.collaborationStore.detail(request.conversationId);beforeAccept.push(structuredClone(detail));
      assert.equal(detail.invocations.find(i=>i.id===request.invocationId)!.acceptance,'unknown');
      assert.equal(detail.evidence.filter(e=>e.invocationId===request.invocationId && e.kind==='accepted').length,0);
      assert.equal(request.responsibilityGuard,'required-v1');
      const tools=runtimeTools(request),open=tools.find(t=>t.name==='obligation_open');
      assert.ok(open);assert.match(open.description,/already has a platform-bound responsibility/);
      request.onEvent({kind:'session',detail:{nativeSessionId:'synthetic-'+request.invocationId}});
      request.onEvent({kind:'accepted',detail:{source:'synthetic_guard_engine_test'}});
      const text=await invoke(request);
      request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});
      return {text,continuity:'fresh'};
    }catch(error){failures.push(error instanceof Error?error.stack??error.message:String(error));throw error;}
  }};
  app=await createApplication({dataDir:directory,port:0,atomicFollowup:true,collaborationRuntime:runtime});
  let url:string;
  try {url=(await app.start()).url;}catch(error){await app.close();await rm(directory,{recursive:true,force:true});throw error;}
  const bootstrap=await(await fetch(url+'/api/collaboration/bootstrap')).json();
  assert.equal(bootstrap.responsibilityGuard,true);
  const post=async(path:string,body:unknown)=>{
    const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':bootstrap.csrfToken},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  };
  const created=await post('/api/conversations',{requestId:randomUUID(),title:'26 合成引擎闭环',memberIds:['claude','codex'],defaultMemberId:'claude'});
  assert.equal(created.status,201);const path='/api/conversations/'+created.data.conversation.id;
  const detail=async()=>await(await fetch(url+path)).json() as ConversationDetail;
  const wait=async(predicate:(d:ConversationDetail)=>boolean)=>{
    const deadline=Date.now()+6000;let latest:ConversationDetail;
    do {
      latest=await detail();if(failures.length)throw new Error(failures.join('\n'));
      if(predicate(latest))return latest;
      await new Promise(resolve=>setTimeout(resolve,20));
    }while(Date.now()<deadline);
    throw new Error(JSON.stringify({obligations:latest!.obligations,invocations:latest!.invocations.map(i=>[i.memberId,i.status,i.error]),failures}));
  };
  return {calls,beforeAccept,failures,detail,wait,kick:()=>app.collaborationEngine.kick(),
    send:(content:string)=>post(path+'/messages',{requestId:randomUUID(),content,responsibilityGuard:true}),
    close:async()=>{await app.close();await rm(directory,{recursive:true,force:true});}};
}
const call=(request:RuntimeRequest,name:string,args:Record<string,unknown>)=>request.onToolCall(name,args,randomUUID()) as Promise<any>;
const completed=(detail:ConversationDetail)=>detail.invocations.length>0&&detail.invocations.every(i=>i.status==='succeeded'&&i.teardown==='confirmed');

test('RG engine: root and task precede runtime acceptance; one solo formal delivery closes the original root',async()=>{
  let rootId='';
  const h=await fixture(async request=>{
    const listed=await call(request,'obligation_list',{}),roots=listed.obligations.filter((o:Obligation)=>!o.parentId);
    assert.equal(roots.length,1);rootId=roots[0].id;
    await call(request,'obligation_deliver',{summary:'已核对，当前材料还缺确认编号。'});
    return '已核对，当前材料还缺确认编号。';
  });
  try {
    const sent=await h.send('@Claude 核对材料并向我汇报当前实际结论。');assert.equal(sent.status,201);
    const result=await h.wait(d=>completed(d)&&d.obligations?.some(o=>o.id===rootId&&o.state==='delivered')===true);
    assert.equal(h.calls.length,1);const before=h.beforeAccept[0]!,root=before.obligations!.find(o=>o.id===rootId)!;
    assert.equal(root.state,'open');assert.equal(root.originInvocationId,h.calls[0]!.invocationId);assert.equal(root.originSourceId,sent.data.source.id);
    assert.equal(root.goal,'@Claude 核对材料并向我汇报当前实际结论。');assert.ok(root.guardOrigin?.messageId);
    const task=before.tasks!.find(t=>t.id===root.taskId)!;assert.equal(task.executionRef!.invocationId,root.originInvocationId);
    assert.equal(before.sources.length,1);assert.equal(before.deliveries.length,1);assert.equal(before.obligations!.length,1);
    assert.equal(result.tasks!.find(t=>t.id===root.taskId)!.status,'done');assert.equal(result.obligations!.length,1);
    const delivered=result.obligations![0]!;assert.equal(delivered.reminderCount,0);assert.ok(delivered.delivery?.messageId);
    assert.equal(result.messages.find(m=>m.id===delivered.delivery!.messageId)!.content,'已核对，当前材料还缺确认编号。');
  }finally{await h.close();}
});

test('RG engine: three-round delegation inherits the guard and returns report review to the original unique root',async()=>{
  let phase=0,rootId='',childId='',version='';const tools:string[]=[];
  const h=await fixture(async request=>{
    const tool=async(name:string,args:Record<string,unknown>)=>{tools.push(name);return call(request,name,args);};
    const listed=await tool('obligation_list',{});
    if(++phase===1){
      assert.equal(request.member.id,'claude');
      const root=listed.obligations.find((o:Obligation)=>!o.parentId);assert.ok(root);rootId=root.id;
      const sent=await tool('collaboration_request',{targets:['codex'],content:'核对首末日期并给出实际结论。',delivery:{acceptance:'说明两处日期与依据'}});
      assert.equal(sent.obligationId,rootId);childId=sent.childId;assert.ok(childId);return '已委托同伴核对。';
    }
    if(phase===2){
      assert.equal(request.member.id,'codex');const child=listed.obligations.find((o:Obligation)=>o.id===childId);
      assert.equal(child.parentId,rootId);version=child.version;
      await tool('obligation_report',{obligationId:childId,version,outcome:'failed',summary:'首末日期不同，分别是 1 日与 2 日。'});
      return '日期不一致，已回报。';
    }
    assert.equal(phase,3);assert.equal(request.member.id,'claude');const receipt=listed.receipts.find((r:any)=>r.childId===childId);
    assert.equal(receipt.report.outcome,'failed');assert.equal(receipt.version,version);
    await tool('obligation_review_report',{childId,reportRevision:receipt.reportRevision,decision:'accept',reviewedOutcome:'failed',reason:'日期与依据完整，接受此负面核查结论。'});
    await tool('obligation_deliver',{summary:'已独立核对，首末日期不一致。'});return '已独立核对，首末日期不一致。';
  });
  try {
    const sent=await h.send('@Claude 请组织同伴核对首末日期，并由你汇报结果。');assert.equal(sent.status,201);
    const result=await h.wait(d=>completed(d)&&d.obligations?.some(o=>o.id===rootId&&o.state==='delivered')===true);
    assert.deepEqual(h.calls.map(r=>r.member.id),['claude','codex','claude']);
    assert.deepEqual(h.calls.map(r=>r.responsibilityGuard),['required-v1','required-v1','required-v1']);
    assert.equal(result.obligations!.filter(o=>!o.parentId).length,1);assert.equal(result.tasks!.length,1);
    assert.equal(result.obligations!.find(o=>o.id===rootId)!.originSourceId,sent.data.source.id);
    assert.equal(result.obligations!.filter(o=>o.parentId===rootId).length,1);
    assert.equal(result.obligations!.find(o=>o.id===childId)!.reportReceipts![0]!.decision!.kind,'accept');
    assert.equal(result.sources.filter(s=>s.kind==='a2a').length,1);assert.equal(result.sources.filter(s=>s.kind==='job_result').length,1);
    assert.equal(tools.includes('obligation_open'),false);
    assert.deepEqual(tools.filter(name=>name!=='obligation_list'),['collaboration_request','obligation_report','obligation_review_report','obligation_deliver']);
    assert.deepEqual(result.invocations[0]!.roomMember,result.invocations[2]!.roomMember);
  }finally{await h.close();}
});

test('RG engine: prose-only confirmed success gets one reminder, then blocks without a third invocation',async()=>{
  const h=await fixture(async()=> '当前结论已说明，收到材料后我会继续核对。');
  try {
    const sent=await h.send('@Claude 持续跟进材料，并给我核对结论。');assert.equal(sent.status,201);
    const result=await h.wait(d=>completed(d)&&d.obligations?.some(o=>!o.parentId&&o.state==='blocked'&&o.reminderCount===1)===true);
    assert.equal(result.invocations.length,2);assert.equal(h.calls.length,2);assert.equal(result.obligations!.length,1);
    const root=result.obligations![0]!;assert.equal(root.originSourceId,sent.data.source.id);assert.equal(root.delivery,undefined);assert.ok(root.reason);
    assert.equal(result.evidence.filter(e=>e.kind==='accepted').length,2);assert.equal(result.evidence.filter(e=>e.kind==='process_exit').length,2);
    assert.equal(result.sources.filter(s=>s.kind==='job_result').length,1);assert.equal(result.sources.filter(s=>s.kind==='a2a').length,0);
    assert.equal(result.evidence.filter(e=>e.kind==='tool').length,0);assert.deepEqual(result.invocations[0]!.roomMember,result.invocations[1]!.roomMember);
    for(let n=0;n<3;n++){h.kick();const settled=await h.detail();assert.equal(settled.invocations.length,2);assert.equal(settled.obligations![0]!.state,'blocked');}
    assert.equal(h.calls.length,2);assert.deepEqual(h.failures,[]);
    assert.equal((await h.detail()).deliveries.some(d=>d.status==='pending'),false);
  }finally{await h.close();}
});
