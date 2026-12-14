import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {AcceptanceEvidence, CollaborationInvocation, ConversationDetail} from '../shared/collaboration.js';
import type {ObligationReport, OperatorObligation} from '../shared/obligations.js';
import {elapsed,progressScope,replyProgress,toolLabel} from '../web/reply-progress.js';
import {sameReportSubmission} from '../web/obligation-progress.js';

const start='2026-12-14T01:00:00.000Z';
const endpoint={memberId:'writer',instanceId:'instance',generation:1};
const roomMember={id:'instance',memberId:'writer',generation:1,conversationId:'room'};
const run={id:'run',conversationId:'room',responseId:'response',contractId:'contract',status:'running',
  roomMember,memberId:'writer',createdAt:start,acceptance:'accepted'} as CollaborationInvocation;
const contract={id:'contract',invocationId:run.id,roomMember,primarySourceId:'request',progressPolicy:'adaptive-v1'};
const source={id:'request',conversationId:'room',kind:'user',requestedTargets:['writer']};
const response={id:'response',invocationId:run.id,conversationId:'room',content:''};
function detail(overrides:Record<string,unknown>={}):ConversationDetail {
  return {conversation:{id:'room'},contracts:[contract],invocations:[run],evidence:[],messages:[],
    sources:[source],responses:[response],deliveries:[],consumptions:[],...overrides} as unknown as ConversationDetail;
}
function evidence(kind:AcceptanceEvidence['kind'],d:AcceptanceEvidence['detail'],second:number):AcceptanceEvidence {
  return {kind,detail:d,id:'event-'+second,createdAt:new Date(Date.parse(start)+1000*second).toISOString(),invocationId:run.id};
}
const scope = progressScope(detail(),run)!;

test('公开进展由同一执行的真实回执驱动，工具成功回执不会覆盖成员汇报',()=>{
  const updates=[
    evidence('tool',{name:'work_progress',callId:'a',state:'started'},1),
    evidence('diagnostic',{observation:'work_progress',message:'正在核对第三页',callId:'a'},2),
    evidence('tool',{name:'work_progress',callId:'a',state:'completed'},3),
    {...evidence('text',{text:'其他执行'},4),invocationId:'unrelated'},
  ];
  const p=replyProgress(run,updates,scope);
  assert.equal(p.preview,'');assert.equal(p.rows.length,2);
  assert.equal(p.recent.label,'成员汇报 · 正在核对第三页');
  assert.equal(p.lastProgress,updates[1]!.createdAt);
  assert.equal(elapsed(p.lastProgress!,Date.parse(start)+202_000),'3 分 20 秒');
  assert.equal(toolLabel('obligation_review_report'),'验收协作报告');
  assert.equal(toolLabel('__proto__'),'工具调用');
  assert.equal(toolLabel('hidden_name'),'工具调用');
});

test('未响应、核查、恢复和重复失败按次序显示，心跳不抵消等待，无摘要时不生成推断',()=>{
  const notices=['idle','checking','recovered','repeating','waiting','stalled'].map((state,i)=>
    evidence('diagnostic',{observation:'progress_watch',state,message:'核查记录'+i},i+1));
  const p=replyProgress(run,[...notices,evidence('diagnostic',{observation:'heartbeat',message:'原始值'},7)],scope);
  assert.equal(p.rows.length,6);assert.equal(p.recent.label,'核查记录5');assert.equal(p.recent.next,'等待确认退出');
  assert.equal(p.lastProgress,notices[2]!.createdAt);
  assert.doesNotMatch(JSON.stringify(p),/原始值|推断|思考|公开摘要/);
  assert.match(replyProgress({...run,status:'cancel_requested'},notices,scope).recent.label,/已请求停止/);
});

test('仅真实通信增量刷新等待时长，连续相同拒绝或相同汇报不算新进展',()=>{
  const stream = [evidence('diagnostic',{observation:'provider_progress',characters:15,raw:'仅限运行时'},1),
    evidence('diagnostic',{observation:'provider_progress',characters:15},2)];
  const progress=replyProgress(run,stream,scope);
  assert.equal(progress.recent.label,'模型服务正在返回数据');
  assert.equal(progress.lastProgress,stream[0]!.createdAt);
  assert.doesNotMatch(JSON.stringify(progress),/仅限运行时/);
  const failures=[1,2].flatMap(i=>[evidence('tool',{name:'Read',callId:'key'+i,state:'started',path:'a'},2*i),
    evidence('tool',{name:'Read',callId:'key'+i,state:'failed',path:'a'},2*i+1)]);
  assert.equal(replyProgress(run,failures,scope).lastProgress,failures[1]!.createdAt);
  const updates=[1,2].map(i=>evidence('diagnostic',{observation:'work_progress',message:'正在处理'},i));
  assert.equal(replyProgress(run,updates,scope).lastProgress,updates[0]!.createdAt);
});

test('终态、失败及工具缺少结束回执时，阶段性正文和公开摘要独立保留，已发布的同文不重复',()=>{
  const events=[
    evidence('diagnostic',{itemType:'reasoning',raw:'内部文本'},1),
    evidence('diagnostic',{observation:'reasoning_summary',summary:'公开'},2),
    evidence('diagnostic',{observation:'reasoning_summary',summary:'依据'},3),
    evidence('text',{text:'早期草稿'},4),
    evidence('tool',{callId:'tool',name:'obligation_report',state:'started'},5),
    evidence('text',{text:'最终答复'},6),
  ];
  const p=replyProgress({...run,status:'succeeded'},events,{...scope,preview:false,published:'最终答复'});
  assert.deepEqual(p.rows.map(s=>s.body),['公开依据','早期草稿',undefined]);
  assert.equal(p.rows[2]?.state,'未收到结束回执');
  assert.doesNotMatch(JSON.stringify(p),/内部文本|最终答复/);
  const failed=replyProgress({...run,status:'failed'},events,{...scope,preview:false});
  assert.equal(failed.preview,'');assert.equal(failed.rows.at(-1)?.body,'最终答复');
  assert.equal(replyProgress(run,events,scope).preview,'早期草稿最终答复');
});

test('不得发布其他房间、已撤回、身份不符、敏感资料或替换交付的阶段片段',()=>{
  for(const bad of [
    {conversation:{id:'other'}},{sources:[{...source,withdrawnAt:start}]},
    {contracts:[{...contract,invocationId:'other'}]},{responses:[{...response,conversationId:'other'}]},
    {contracts:[{...contract,memberContext:{mode:'private'}}]},
    {contracts:[{...contract,memberContext:{factors:['restricted']}}]},
    {messages:[{responseId:run.responseId,deletedAt:start}]},
  ])assert.equal(progressScope(detail(bad),run),undefined);
  const events=[
    evidence('text',{text:'受限正文'},1),
    evidence('diagnostic',{observation:'reasoning_summary',summary:'受限摘要'},2),
    evidence('diagnostic',{observation:'work_progress',message:'受限进展'},3),
  ];
  for(const override of [
    {contracts:[{...contract,itemEvidenceField:'refs'}]},
    {responses:[{...response,carrierContentDigest:'replaced'}]},
    {obligations:[{delivery:{invocationId:run.id,publication:'exact'}}]},
  ])assert.doesNotMatch(JSON.stringify(replyProgress(run,events,progressScope(detail(override),run)!)),/受限/);
  for(const restricted of [
    {contracts:[{...contract,visibility:{kind:'private'}}]},
    {sources:[{...source,crossRef:{transferId:'other-room'}}]},
    {sources:[{...source,excerptRefs:[{id:'excerpt'}]}]},
  ]) {
    const secret=progressScope(detail(restricted),run)!;
    assert.equal(secret.stages,false);assert.equal(secret.publicDiagnostics,false);
    assert.equal(replyProgress(run,events,secret).rows.length,0);
  }
});

test('工具失败保留具体拒绝理由和下一步，不回显未知事件、调用参数及异常堆栈',()=>{
  const err={source:'platform',stage:'tool',operation:'obligation_report',committed:false,code:'length',
    message:'摘要为 2001 字，最多 2000 字。',recovery:'缩短摘要后沿原委托重新提交。',stack:'原始异常'};
  const p=replyProgress(run,[
    evidence('diagnostic',{observation:'execution_failure',failure:err},1),
    evidence('tool',{callId:'failed',name:'obligation_report',state:'failed',args:'不应回显'},2),
    evidence('diagnostic',{observation:'other',message:'不应回显'},3),
  ],scope);
  assert.equal(p.recent.label,err.message);assert.equal(p.recent.next,err.recovery);
  assert.match(p.rows[0]!.body!,/明确未提交/);assert.doesNotMatch(JSON.stringify(p),/原始异常|不应回显/);
});

const report:ObligationReport={authority:'member',version:'v1',summary:'简要说明',content:'正文标记'+'长'.repeat(19996),
  findings:['建议更新','<script>修订</script>'],outcome:'failed',invocationId:'review',evidenceIds:[]};
test('摘要相同但正文或修改项不同的报告不能共享送达回执',()=>{
  const receipt={report,reportRevision:1,submittedAt:start,returnSourceId:'return'};
  assert.ok(sameReportSubmission(report,receipt));
  assert.ok(!sameReportSubmission({...report,content:'其他正文'},receipt));
  assert.ok(!sameReportSubmission({...report,findings:['其他建议']},receipt));
});

test('原消息常显负责人、同实例进展、下一步及拒绝原因，报告正文和未提交草稿分开呈现',async t=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'adaptive-receipt-'));t.after(()=>rm(cacheDir,{recursive:true,force:true}));
  const vite=await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ObligationReceipt}=await vite.ssrLoadModule('/ObligationReceipt.tsx');
    const {ReplyProcess,CollaborationRequest}=await vite.ssrLoadModule('/ReplyProcess.tsx');
    const root:OperatorObligation={id:'parent',conversationId:'room',owner:endpoint,goal:'起草方案',acceptance:'提交方案',originSourceId:'request',originInvocationId:'run',
      currentSourceId:'request',reminderCount:0,revision:1,createdAt:start,updatedAt:start,state:'blocked',acceptBy:'delivery'};
    const child:OperatorObligation={...root,id:'child',parentId:root.id,owner:{...endpoint,memberId:'reviewer',instanceId:'peer'},
      version:'v1',acceptBy:'report',report,reportDraft:{operationId:'op',invocationId:'review',summary:'待调整的摘要',version:'v1',savedAt:start}};
    const progress=replyProgress(run,[evidence('text',{text:'附件中的阶段文字'},1),evidence('diagnostic',{observation:'work_progress',message:'正在比对'},2)],scope);
    const action={policy:'exact-action-v1',id:'op',name:'obligation_report',issuer:endpoint,targetMemberIds:[],rootId:root.id,conversationId:'room',state:'rejected',attempts:[{errorDetail:'摘要长度超出限制'}]};
    const view=(peer:OperatorObligation,extra:Record<string,unknown>={})=>renderToStaticMarkup(createElement(ObligationReceipt,{
      item:root,rows:[root,peer],members:[{id:'writer',name:'作者'},{id:'reviewer',name:'评审'}],detail:detail({responsibilityActions:[action],...extra}),
      progress:new Map([['run',progress]]),command:async()=>{},refresh:async()=>{}}));
    const html=view(child), header=html.split('</summary>')[0]!;
    assert.match(header,/作者 负责/);assert.match(header,/当前 · 作者 · 成员汇报 · 正在比对/);
    assert.match(header,/摘要长度超出限制/);assert.match(header,/下一步/);
    assert.match(html,/未提交草稿/);assert.match(html,/待调整的摘要/);assert.match(html,/报告正文/);
    assert.ok(html.includes(report.content!));assert.match(html,/修改项与建议/);assert.doesNotMatch(html,/<script>/);
    assert.doesNotMatch(view({...child,conversationId:'other'}),/待调整的摘要|正文标记/);
    assert.doesNotMatch(view({...child,state:'cancelled'}),/未提交草稿/);
    const retry=view({...child,reportRetries:[{previousSourceId:'initial',sourceId:'retry',requesterInvocationId:'owner',reason:'沿用第一稿',startedAt:start}]});
    assert.match(retry,/沿原稿重试评审（1）/);assert.match(retry,/沿用第一稿/);
    assert.doesNotMatch(view(child,{invocations:[{...run,roomMember:{...roomMember,generation:2}}]}),/正在比对/);
    const folded=renderToStaticMarkup(createElement(ReplyProcess,{run,progress,preference:false,onChange:()=>{}}));
    assert.match(folded.split('<details')[0]!,/正在比对/);assert.match(folded,/阶段正文/);assert.doesNotMatch(folded,/open=""/);
    const summaryProgress=replyProgress(run,[evidence('diagnostic',{observation:'reasoning_summary',summary:'本轮可公开摘要'},1)],scope);
    const summaryView=renderToStaticMarkup(createElement(ReplyProcess,{run,progress:summaryProgress,preference:false,onChange:()=>{}}));
    assert.match(summaryView.split('<details')[0]!,/本轮可公开摘要/);
    const request=renderToStaticMarkup(createElement(CollaborationRequest,{body:report.content,recipients:'评审'},'完整委托'));
    assert.match(request,/委托给 评审/);assert.match(request,/完整委托/);assert.doesNotMatch(request,/open=""/);
  } finally {await vite.close();}
});
