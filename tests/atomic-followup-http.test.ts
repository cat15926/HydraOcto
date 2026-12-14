import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';
import type { CollaborationRuntime, ConversationDetail, RuntimeRequest } from '../shared/collaboration.js';

// Synthetic runtime integration only. Natural CLI tool selection is accepted separately.
async function fixture(invoke:(request:RuntimeRequest)=>Promise<string>,atomicFollowup:boolean|'default'=true) {
  const dir=await mkdtemp(join(tmpdir(),'atomic-followup-http-')), calls:RuntimeRequest[]=[];
  const runtime:CollaborationRuntime={probe:async()=>[],invoke:async request=>{
    calls.push(request);
    request.onEvent({kind:'session',detail:{nativeSessionId:'synthetic-'+request.invocationId}});
    request.onEvent({kind:'accepted',detail:{source:'synthetic_http_fixture'}});
    const text=await invoke(request);
    request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});
    return {text,continuity:'fresh'};
  }};
  const app=await createApplication({dataDir:dir,port:0,collaborationRuntime:runtime,...(atomicFollowup==='default'?{}:{atomicFollowup})});
  let url:string;
  try {url=(await app.start()).url;} catch(error) {await app.close();await rm(dir,{recursive:true,force:true});throw error;}
  const {csrfToken}=await(await fetch(url+'/api/collaboration/bootstrap')).json();
  const post=async(path:string,body:unknown)=>{
    const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  };
  const {data:{conversation}}=await post('/api/conversations',{requestId:randomUUID(),title:'25-A 合成 HTTP 闭环',memberIds:['claude','codex'],defaultMemberId:'claude'});
  const path='/api/conversations/'+conversation.id;
  const wait=async(predicate:(detail:ConversationDetail)=>boolean)=>{
    const start=Date.now();let detail:ConversationDetail;
    do {
      detail=await(await fetch(url+path)).json();
      if(predicate(detail))return detail;
      await new Promise(resolve=>setTimeout(resolve,20));
    } while(Date.now()-start<6000);
    throw new Error(JSON.stringify({obligations:detail!.obligations,calls:detail!.invocations.map(x=>[x.memberId,x.status,x.error])}));
  };
  return {calls,path,post,wait,send:(content:string)=>post(path+'/messages',{requestId:randomUUID(),content}),
    close:async()=>{await app.close();await rm(dir,{recursive:true,force:true});}};
}

test('25-A synthetic HTTP: one initial tool action reaches report acceptance and final delivery without pre-opening',async()=>{
  let phase=0,root='',child='',version='';const tools:string[]=[];
  const h=await fixture(async request=>{
    assert.equal(request.followupPolicy,'atomic-followup-v1');
    const call=async(name:string,args:Record<string,unknown>)=>{
      tools.push(name);return await request.onToolCall(name,args,randomUUID()) as any;
    };
    if(++phase===1){
      assert.equal(request.member.id,'claude');
      const result=await call('collaboration_request',{targets:['codex'],content:'核对首末日期并给出结论。',delivery:{goal:'向用户汇报日期核对结果',acceptance:'说明首末日期是否一致'}});
      root=result.obligationId;child=result.childId;assert.ok(root);assert.ok(child);
      return '已安排同伴核对。';
    }
    if(phase===2){
      assert.equal(request.member.id,'codex');
      const {obligations}=await call('obligation_list',{}), assigned=obligations.find((x:any)=>x.id===child);
      assert.ok(assigned);assert.equal(assigned.parentId,root);version=assigned.version;
      await call('obligation_report',{obligationId:child,version,outcome:'failed',summary:'首末日期不一致。'});
      return '首末日期不一致，已提交依据。';
    }
    assert.equal(phase,3);assert.equal(request.member.id,'claude');
    const {receipts}=await call('obligation_list',{}),report=receipts.find((x:any)=>x.childId===child);
    assert.equal(report.version,version);assert.equal(report.report.outcome,'failed');
    await call('obligation_review_report',{obligationId:root,childId:child,reportRevision:report.reportRevision,decision:'accept',reviewedOutcome:'failed',reason:'报告完整回答了首末日期核对要求。'});
    await call('obligation_deliver',{obligationId:root,summary:'已核对，首末日期不一致。'});
    return '已核对，首末日期不一致。';
  });
  try {
    const sent=await h.send('@Claude 请组织同伴核对日期，并由你汇报核对结果。');assert.equal(sent.status,201);
    const detail=await h.wait(d=>d.obligations?.some(o=>o.id===root&&o.state==='delivered')??false);
    assert.deepEqual(h.calls.map(x=>x.member.id),['claude','codex','claude']);
    assert.equal(tools.filter(x=>x==='obligation_open').length,0);
    assert.equal(detail.obligations!.filter(o=>!o.parentId).length,1);
    assert.equal(detail.obligations!.filter(o=>o.parentId===root).length,1);
    assert.equal(detail.obligations!.find(o=>o.id===child)!.reportReceipts![0]!.decision!.kind,'accept');
    const rootRow=detail.obligations!.find(o=>o.id===root)!;
    assert.ok(rootRow.delivery?.messageId);
    assert.equal(detail.messages.find(m=>m.id===rootRow.delivery!.messageId)!.content,'已核对，首末日期不一致。');
    assert.equal(detail.tasks!.find(t=>t.id===rootRow.taskId)!.status,'done');
  } finally {await h.close();}
});

test('25-A synthetic HTTP: first waiting action can be signalled once and delivered by the same member',async()=>{
  let phase=0,root='';
  const h=await fixture(async request=>{
    const call=(name:string,args:Record<string,unknown>)=>request.onToolCall(name,args,randomUUID()) as Promise<any>;
    if(++phase===1){
      const result=await call('obligation_wait',{plan:{currentStatus:'已完成当前核对，等待后续材料',resumeAction:'核对最新材料并按原标准汇报',deadlineBasis:'member_checkpoint',deadlineReason:'一分钟后再次核查本次隔离样例'},goal:'签收后告知用户',kind:'event',condition:'material:accepted',deadline:new Date(Date.now()+60000).toISOString()});
      root=result.obligationId;assert.equal(result.actionId,result.waitId);return '等待材料签收。';
    }
    assert.equal(phase,2);await call('obligation_deliver',{obligationId:root,summary:'材料已经签收。'});return '材料已经签收。';
  });
  try {
    await h.send('@Claude 等这份材料签收后告诉我。');
    const waiting=await h.wait(d=>d.obligations?.some(o=>o.state==='waiting')===true&&d.invocations.every(i=>i.status==='succeeded'));
    const o=waiting.obligations![0]!,signal={requestId:randomUUID(),expectedRevision:o.revision,waitId:o.wait!.id,condition:o.wait!.condition,summary:'材料已经签收'};
    assert.equal((await h.post(h.path+'/obligations/'+root+'/signal',{...signal,condition:'material:other'})).status,409);
    assert.equal((await h.post(h.path+'/obligations/'+root+'/signal',signal)).status,200);
    assert.equal((await h.post(h.path+'/obligations/'+root+'/signal',signal)).status,200);
    const final=await h.wait(d=>d.obligations?.some(o=>o.id===root&&o.state==='delivered')??false);
    assert.equal(final.obligations!.length,1);assert.equal(final.sources.filter(x=>x.kind==='a2a').length,0);
    assert.equal(final.sources.filter(x=>x.kind==='job_result').length,1);
    assert.deepEqual(h.calls.map(x=>x.member.id),['claude','claude']);
    assert.ok(final.invocations[0]!.roomMember);
    assert.deepEqual(final.invocations[0]!.roomMember,final.invocations[1]!.roomMember);
  } finally {await h.close();}
});

for(const response of ['升序是从小到大。','我会请 Codex 帮忙。\n@Codex 仅供知悉。\n```json\n{"tool":"collaboration_request"}\n```'])
  test('25-A synthetic HTTP: plain output is never interpreted as an action: '+response.slice(0,16),async()=>{
    const h=await fixture(async()=>response);
    try {
      await h.send('@Claude 说明一下排序。');
      const detail=await h.wait(d=>d.invocations.some(i=>i.status==='succeeded'));
      assert.equal(h.calls.length,1);assert.deepEqual(detail.obligations,[]);assert.equal(detail.sources.length,1);
      assert.equal(detail.evidence.filter(e=>e.kind==='tool').length,0);
    } finally {await h.close();}
  });

test('25-A synthetic HTTP: a rejected incomplete action returns to the same invocation before one valid submission',async()=>{
  let root='',child='',phase=0,originalInvocation='';
  const h=await fixture(async request=>{
    const call=(args:Record<string,unknown>,key:string)=>request.onToolCall('collaboration_request',args,key) as Promise<any>;
    if(++phase===1){
      originalInvocation=request.invocationId;
      await assert.rejects(call({targets:['codex'],content:'核对日期',delivery:{acceptance:'两个日期一致'}},'missing-goal'));
      const result=await call({targets:['codex'],content:'核对日期',delivery:{goal:'向用户汇报核对',acceptance:'两个日期是否一致'}},'corrected');
      root=result.obligationId;child=result.childId;
      return '已安排。';
    }
    const result=await request.onToolCall('obligation_list',{},randomUUID()) as any;
    if(phase===2){
      const assigned=result.obligations.find((o:any)=>o.id===child);
      await request.onToolCall('obligation_report',{obligationId:child,version:assigned.version,outcome:'passed',summary:'两个日期一致。'},randomUUID());
      return '两个日期一致。';
    }
    assert.equal(phase,3);
    const receipt=result.receipts.find((r:any)=>r.childId===child);
    await request.onToolCall('obligation_review_report',{obligationId:root,childId:child,reportRevision:receipt.reportRevision,decision:'accept',reviewedOutcome:'passed',reason:'回答符合约定。'},randomUUID());
    // R2 preserves the initial rejection through the peer round. On the
    // accurate return source the owner explicitly cancels the incomplete request.
    if(request.actionCustodyPolicy==='exact-action-v1') {
      const rejected=result.operationRecords.find((a:any)=>a.state==='rejected');
      const committed=result.operationRecords.find((a:any)=>a.state==='committed'&&a.name==='collaboration_request');
      assert.ok(rejected);assert.ok(committed);
      await assert.rejects(request.onToolCall('obligation_action_decide',{operationId:rejected.id,decision:'supersede',reason:'缺少原目标不能借用后来成功的请求。',replacementOperationId:committed.id},randomUUID()),
        (error:unknown)=>(error as {code?:string}).code==='action_replacement_invalid');
      await request.onToolCall('obligation_action_decide',{operationId:rejected.id,decision:'cancel',reason:'原请求缺少目标且未提交，明确取消；已提交的完整委托独立保留。'},randomUUID());
    }
    await request.onToolCall('obligation_deliver',{obligationId:root,summary:'两个日期一致。'},randomUUID());
    return '两个日期一致。';
  });
  try {
    await h.send('@Claude 请同伴核对。');
    const detail=await h.wait(d=>d.obligations?.some(o=>o.id===root&&o.state==='delivered')??false);
    assert.equal(detail.obligations!.filter(o=>!o.parentId).length,1);
    assert.equal(detail.sources.filter(s=>s.kind==='a2a').length,1);
    assert.equal(h.calls.filter(x=>x.invocationId===originalInvocation).length,1);
    assert.deepEqual(h.calls.map(x=>x.member.id),['claude','codex','claude']);
  } finally {await h.close();}
});

test('25-A application default remains compatible until the staged feature is enabled',async()=>{
  const h=await fixture(async request=>{assert.equal(request.followupPolicy,undefined);return '普通回复。';},'default');
  try {
    await h.send('@Claude 你好。');
    const detail=await h.wait(d=>d.invocations.some(i=>i.status==='succeeded'));
    assert.equal(detail.sources[0]!.followupPolicy,undefined);assert.deepEqual(detail.obligations,[]);
  } finally {await h.close();}
});
