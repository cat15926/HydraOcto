import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createApplication} from '../server/index.js';
import type {ConversationDetail,RuntimeRequest} from '../shared/collaboration.js';
import {runtimeTools,runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import {AppError} from '../server/store.js';

// Exercise HTTP, frozen contracts, the engine callback and settlement. All
// acceptance/exit events and tool choices are synthetic, never provider output.
const call=(r:RuntimeRequest,name:string,args:Record<string,unknown>)=>r.onToolCall(name,args,randomUUID()) as Promise<any>;
async function fixture(invoke:(request:RuntimeRequest)=>Promise<string>,guard=true){
  const directory=await mkdtemp(join(tmpdir(),'r2-engine-'));let count=0;const failures:unknown[]=[];
  const app=await createApplication({dataDir:directory,port:0,atomicFollowup:true,collaborationRuntime:{probe:async()=>[],invoke:async r=>{
    count++;r.onEvent({kind:'accepted',detail:{source:'synthetic_R2_engine'}});
    try{const text=await invoke(r);r.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});return {text};}
    catch(e){failures.push(e);throw e;}
  }}});
  const {url}=await app.start();const boot=await(await fetch(url+'/api/collaboration/bootstrap')).json();
  const post=async(path:string,body:unknown)=>{const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':boot.csrfToken},body:JSON.stringify(body)});assert.ok(response.ok);return response.json();};
  const {conversation}=await post('/api/conversations',{requestId:randomUUID(),title:'R2 synthetic engine',memberIds:['codex','claude'],defaultMemberId:'codex'});
  const path='/api/conversations/'+conversation.id;
  return {app,url,path,count:()=>count,send:()=>post(path+'/messages',{requestId:randomUUID(),content:'@Codex 核对后汇报。',...(guard&&{responsibilityGuard:true})}),
    wait:async(done:(detail:ConversationDetail)=>boolean)=>{const end=Date.now()+8000;let last:ConversationDetail|undefined;do{
      if(failures.length)throw failures[0];last=await(await fetch(url+path)).json();if(done(last!))return last!;await new Promise(r=>setTimeout(r,20));
    }while(Date.now()<end);throw new Error(JSON.stringify(last?.invocations.map(i=>[i.status,i.error])));},
    close:async()=>{await app.close();await rm(directory,{recursive:true,force:true});}};
}
const stopped=(d:ConversationDetail)=>d.invocations.length>0&&d.invocations.every(i=>i.status==='succeeded'&&i.teardown==='confirmed');
const pending=(x:any)=>x.state!=='committed'&&!['cancelled','superseded'].includes(x.disposition?.kind);
const attention=(e:unknown)=>e instanceof AppError&&e.code==='action_attention_required';
const waitArgs={kind:'timer',condition:'重新核对',deadline:'2099-01-01T00:00:00.000Z',plan:{currentStatus:'尚未核对',resumeAction:'核对原资料',deadlineBasis:'member_checkpoint',deadlineReason:'成员决定稍后核对'}};

test('R2 engine keeps a rootless failed initial dispatch visible without inventing a task or retry',async()=>{
  const h=await fixture(async r=>{
    assert.equal(r.actionCustodyPolicy,'exact-action-v1');assert.ok(runtimeTools(r).some(t=>t.name==='obligation_action_inspect'));
    await assert.rejects(call(r,'collaboration_request',{targets:['claude'],content:'核对'}));
    const list=await call(r,'obligation_list',{});assert.equal(list.obligations.length,0);assert.equal(list.operationRecords.length,1);
    assert.equal(list.operationRecords[0].state,'rejected');assert.equal(list.operationRecords[0].rootId,undefined);
    return '派单未登记，请核对。';
  },false);
  try{await h.send();const d=await h.wait(stopped);assert.equal(h.count(),1);assert.equal(d.obligations!.length,0);assert.equal(d.tasks!.length,0);
    assert.equal(d.responsibilityActions!.length,1);assert.equal(d.responsibilityActions![0].state,'rejected');assert.equal(d.sources.length,1);
    const viewer=await(await fetch(h.url+h.path+'?viewer=claude')).json();assert.equal('responsibilityActions' in viewer,false);
  }finally{await h.close();}
});

test('R2 engine requires separate decisions for two failures, then allows an exact final delivery',async()=>{
  const h=await fixture(async r=>{
    await assert.rejects(call(r,'collaboration_request',{targets:['not-a-member'],content:'核对',delivery:{acceptance:'事实'}}));
    await assert.rejects(call(r,'collaboration_request',{targets:['claude'],content:'',delivery:{acceptance:'事实'}}));
    const list=await call(r,'obligation_list',{});const failures=list.operationRecords.filter(pending);assert.equal(failures.length,2);
    await assert.rejects(call(r,'obligation_wait',waitArgs),attention);
    const tasks=await call(r,'task_list',{}),task=tasks.tasks.find((t:any)=>t.id===list.obligations[0].taskId);
    await assert.rejects(call(r,'task_handoff',{taskId:task.id,expectedRevision:task.revision,expectedOwnerRevision:task.ownerRevision,targetMemberId:'claude',reason:'不能绕过未处理动作'}),attention);
    await call(r,'obligation_action_decide',{operationId:failures[0].id,decision:'cancel',reason:'明确未提交，取消这项错误安排。'});
    await assert.rejects(call(r,'obligation_deliver',{summary:'不能隐藏第二项失败'}),attention);
    await call(r,'obligation_action_decide',{operationId:failures[1].id,decision:'cancel',reason:'明确未提交，我已自行核对。'});
    const after=await call(r,'obligation_list',{});assert.equal(after.operationRecords.length,2);assert.equal(after.operationRecords.filter(pending).length,0);
    await call(r,'obligation_deliver',{summary:'已自行核对，完成当前结论。'});return '已自行核对，完成当前结论。';
  });
  try{await h.send();const d=await h.wait(x=>stopped(x)&&x.obligations?.some(o=>o.state==='delivered')===true);
    assert.equal(h.count(),1);assert.equal(d.responsibilityActions!.length,3);assert.equal(d.sources.length,1);
    assert.equal(d.responsibilityActions!.filter(a=>a.disposition?.kind==='cancelled').length,2);
  }finally{await h.close();}
});

test('R2 terminal settlement exposes unresolved failures and does not spend the prose-reminder retry',async()=>{
  const h=await fixture(async r=>{await assert.rejects(call(r,'collaboration_request',{targets:['claude'],content:'核对'}));return '我之后再继续。';});
  try{await h.send();const d=await h.wait(x=>stopped(x)&&x.obligations?.some(o=>o.state==='blocked')===true);
    const root=d.obligations![0]!;assert.equal(root.reminderCount,0);assert.equal(h.count(),1);assert.equal(d.sources.length,1);
    assert.equal(root.actionAttentionIds?.length,1);assert.equal(root.actionAttentionIds![0],d.responsibilityActions![0].id);
    h.app.collaborationStore.obligations.reconcile();h.app.collaborationStore.obligations.reconcile();assert.equal(h.count(),1);
  }finally{await h.close();}
});

test('R2 preserves the real peer delivery when a later distinct dispatch fails; the owner handles failure before delivery',async()=>{
  let phase=0,childId='';
  const h=await fixture(async r=>{
    const list=await call(r,'obligation_list',{});
    if(++phase===1){const receipt=await call(r,'collaboration_request',{targets:['claude'],content:'核对两处日期',delivery:{acceptance:'列出两个日期'}});childId=receipt.childId;
      await assert.rejects(call(r,'collaboration_request',{targets:['claude'],content:'另一次错误安排',delivery:{acceptance:'不重复派发'}}));return '已派出第一项，另一项未提交。';}
    if(phase===2){assert.equal(r.member.id,'claude');const child=list.obligations.find((o:any)=>o.id===childId);
      await call(r,'obligation_report',{obligationId:childId,version:child.version,outcome:'passed',summary:'两个日期均为1日。'});return '两个日期均为1日。';}
    assert.equal(phase,3);assert.equal(r.member.id,'codex');const receipt=list.receipts.find((x:any)=>x.childId===childId);
    await call(r,'obligation_review_report',{childId,reportRevision:receipt.reportRevision,decision:'accept',reviewedOutcome:'passed',reason:'日期一致，报告完整。'});
    await assert.rejects(call(r,'obligation_deliver',{summary:'已完成'}),attention);
    const bad=list.operationRecords.filter(pending);assert.equal(bad.length,1);
    await call(r,'obligation_action_decide',{operationId:bad[0].id,decision:'cancel',reason:'第二次安排未提交，第一项已完成并验收。'});
    await call(r,'obligation_deliver',{summary:'两处日期一致，已核对。'});return '两处日期一致，已核对。';
  });
  try{await h.send();const d=await h.wait(x=>stopped(x)&&x.obligations?.some(o=>!o.parentId&&o.state==='delivered')===true);
    assert.equal(h.count(),3);assert.equal(d.sources.filter(s=>s.kind==='a2a').length,1);assert.equal(d.obligations!.filter(o=>o.parentId).length,1);
    assert.equal(d.responsibilityActions!.filter(a=>a.disposition?.kind==='cancelled').length,1);
  }finally{await h.close();}
});

test('R2 safe action diagnostics are available to the exact project reviewer without exposing exception text',()=>{
  const r={actionCustodyPolicy:'exact-action-v1',toolGuidancePolicy:'capability-v1',followupPolicy:'atomic-followup-v1',obligationPolicy:true,toolPolicyVersion:'cross-action-v1',projectReview:{}} as RuntimeRequest;
  assert.match(runtimeToolErrorText(r,'obligation_action_inspect',new AppError(409,'PRIVATE_SENTINEL','action_unknown'),'generic'),/原动作/);
  assert.equal(runtimeToolErrorText({...r,actionCustodyPolicy:undefined},'obligation_action_inspect',new AppError(409,'PRIVATE_SENTINEL','action_unknown'),'generic'),'generic');
  assert.equal(runtimeToolErrorText(r,'obligation_action_inspect',new AppError(400,'PRIVATE_SENTINEL','action_unknown'),'generic'),'generic');
});
