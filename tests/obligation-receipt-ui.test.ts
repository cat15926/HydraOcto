import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {Obligation} from '../shared/obligations.js';
import type {ConversationDetail} from '../shared/collaboration.js';
import {childReportProgress, reportReturnProgress, waitSignalUnavailable, waitPresentation} from '../web/obligation-progress.js';
import {referencesCi} from '../server/collaboration/obligation-ci.js';
import {ObligationDraftStore} from '../web/obligation-drafts.js';

const issuer = {memberId:'Claude',instanceId:'issuer',generation:1};
const roomMember = {id:'issuer',memberId:'Claude',conversationId:'room',generation:1,active:true};
const parent = {id:'parent',conversationId:'room',owner:issuer,goal:'修复排序',acceptance:'通过原测试',
  originSourceId:'request',originInvocationId:'original',currentSourceId:'receipt-1',reminderCount:0,
  revision:1,createdAt:'',updatedAt:'',state:'open',acceptBy:'delivery'} satisfies Obligation;
const report = {submissionRevision:1,version:'source-a',outcome:'failed',summary:'倒序用例仍失败',invocationId:'test',
  evidenceIds:[],authority:'member'} as const;
const entry = {reportRevision:1,report:{...report,evidenceIds:[]},submittedAt:'now',returnSourceId:'receipt-1',
  returnDeliveryId:'return-1',returnSourceRevision:2,returnSourceDigest:'digest-1',deliveredAt:'registered-time'};
const child:Obligation = {...parent,id:'child',parentId:parent.id,owner:{...issuer,memberId:'Codex',instanceId:'peer'},
  returnTo:issuer,acceptBy:'report',followupPolicy:'atomic-followup-v1',reportAcceptancePolicy:'owner-review-v1',
  state:'awaiting_acceptance',reportReceipts:[entry]};
function detail(changes:Record<string,unknown> = {}):ConversationDetail {
  return {conversation:{},messages:[],sources:[{id:'receipt-1',conversationId:'room',kind:'job_result',revision:2,requestedTargets:['Claude']}],
    deliveries:[{id:'return-1',sourceId:'receipt-1',memberId:'Claude',roomMember,status:'consumed',responseId:'response-1'}],
    consumptions:[{deliveryId:'return-1',sourceId:'receipt-1',memberId:'Claude',responseId:'response-1',sourceRevision:2,sourceDigest:'digest-1',kind:'prompt'}],
    invocations:[{id:'review-run',responseId:'response-1',memberId:'Claude',conversationId:'room',roomMember,status:'running',acceptance:'accepted',contractId:'review-contract'}],
    contracts:[{id:'review-contract',invocationId:'review-run',primarySourceId:'receipt-1',sourceRevision:2,sourceDigest:'digest-1',roomMember,snapshotOrigin:'admission'}],
    evidence:[{invocationId:'review-run',kind:'accepted',detail:{evidence:'assistant message'}}],...changes} as unknown as ConversationDetail;
}

test('manual wait observations match reserved-condition and deadline boundaries', () => {
  const now=Date.parse('2026-11-26T00:00:00Z');
  const item:Obligation={...parent,state:'waiting',wait:{id:'wait',kind:'event',condition:'校样十二页齐全',deadline:new Date(now+60_000).toISOString()}};
  assert.equal(waitSignalUnavailable(item,now),undefined);
  const condition=(value:string)=>({...item,wait:{...item.wait!,condition:value}});
  assert.match(waitSignalUnavailable(condition('package:parent'),now)!,/平台确认资料版本/);
  for (const value of ['ci:invalid','ci:run_1-'+':'+ 'A'.repeat(40),'等待 ci:run_1:'+ 'a'.repeat(64)+' 完成']) {
    assert.equal(referencesCi(value),true);
    assert.match(waitSignalUnavailable(condition(value),now)!,/平台核对 CI/);
  }
  for (const value of ['普通人工观察','描述中 ci:run:'+ 'a'.repeat(39),'描述中 ci:run:xyz','备注 package:parent']) {
    assert.equal(referencesCi(value),false);
    assert.equal(waitSignalUnavailable(condition(value),now),undefined);
  }
  assert.match(waitSignalUnavailable({...item,wait:{...item.wait!,kind:'timer'}},now)!,/等待约定时间/);
  assert.match(waitSignalUnavailable({...item,wait:{...item.wait!,deadline:new Date(now).toISOString()}},now)!,/已到截止时间/);
  assert.match(waitSignalUnavailable({...item,wait:{...item.wait!,deadline:new Date(now-1).toISOString()}},now)!,/已到截止时间/);
  assert.equal(waitSignalUnavailable({...item,wait:{...item.wait!,deadline:new Date(now+1).toISOString()}},now),undefined);
  assert.match(waitSignalUnavailable({...item,wait:{...item.wait!,deadline:'unknown'}},now)!,/期限待核实/);
  for (const state of ['open','cancelled','delivered'] as const) assert.ok(waitSignalUnavailable({...item,state},now));
  assert.ok(waitSignalUnavailable({...item,wait:undefined},now));
});

test('wait presentation distinguishes manual observations, platform triggers and exact CI references', () => {
  const item:Obligation={...parent,state:'waiting',wait:{id:'wait',kind:'event',condition:'审批已签发',deadline:'2099-01-01T00:00:00Z'}};
  assert.equal(waitPresentation(item,detail())?.channel,'manual');
  assert.equal(waitPresentation(item,detail())?.deadlineLabel,'截至');
  assert.equal(waitPresentation({...item,wait:{...item.wait!,kind:'timer'}},detail())?.channel,'timer');
  assert.equal(waitPresentation({...item,wait:{...item.wait!,condition:'package:opaque-id'}},detail())?.target,'约定资料版本');
  const commit='a'.repeat(40);
  const ciItem={...item,wait:{...item.wait!,condition:'ci:interaction-id:'+commit}};
  const ciDetail=detail({conversation:{workspaceGrant:{revision:1}},
    invocations:[{...detail().invocations[0],cancelRevision:0}],
    contracts:[{...detail().contracts![0],gitDelivery:true,workspaceGrant:{revision:1}}],
    interactions:[{id:'interaction-id',invocationId:'review-run',conversationId:'room',memberId:'Claude',
    transport:'project-git',state:'answered',cancelRevision:0,gitDelivery:{commit,pull:{base:'main'}},pullStatus:{number:12,commit,state:'failed'}}]});
  assert.equal(waitPresentation(ciItem,ciDetail)?.target,'PR #12 的 CI · 提交 aaaaaaaa');
  assert.equal(waitPresentation(ciItem,ciDetail)?.observation,'最近观测：失败');
  assert.equal(waitPresentation(ciItem,ciDetail)?.trigger,'平台自动核对 CI');
  for (const changed of [
    {interactions:[]},
    {invocations:[{...ciDetail.invocations[0],roomMember:{...roomMember,generation:2}}]},
    {interactions:[{...ciDetail.interactions![0],conversationId:'other'}]},
    {interactions:[{...ciDetail.interactions![0],cancelledByUser:true}]},
    {interactions:[{...ciDetail.interactions![0],state:'cancelled'}]},
    {conversation:{workspaceGrant:{revision:2}}},
    {contracts:[]},
    {interactions:[{...ciDetail.interactions![0],gitDelivery:{commit:'b'.repeat(40)}}]},
    {interactions:[{...ciDetail.interactions![0],pullStatus:{number:12,commit:'b'.repeat(40),state:'passed'}}]},
  ]) {
    const view=waitPresentation(ciItem,{...ciDetail,...changed} as ConversationDetail)!;
    assert.equal(view.target,'指定提交的 CI'); assert.equal(view.observation,undefined);
  }
  assert.equal(waitPresentation(ciItem,detail())?.trigger,'CI 等待记录待核实');
  assert.equal(waitPresentation({...item,wait:{...item.wait!,condition:'ci:malformed'}},detail())?.trigger,'CI 等待记录待核实');
  assert.equal(waitPresentation({...item,wait:undefined},detail()),undefined);
});

test('wait card exposes local actions, honest deadline basis and observation provenance without expanding details', async t => {
  const cacheDir=await mkdtemp(join(tmpdir(),'wait-receipt-ui-'));
  t.after(()=>rm(cacheDir,{recursive:true,force:true}));
  const vite=await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',
    optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ObligationReceipt}=await vite.ssrLoadModule('/ObligationReceipt.tsx');
    const wait:NonNullable<Obligation['wait']>={id:'wait-new',kind:'event',condition:'业务方已签发审批',deadline:'2099-01-01T00:00:00Z',
      plan:{currentStatus:'排序已修复，审批未签发，整体验收受阻',resumeAction:'读取最新审批，重跑原测试后汇报',
        deadlineBasis:'member_checkpoint',deadlineReason:'成员安排下一次核查，原委托未指定截止'}};
    const render=(fields:Partial<Obligation>={},overrides:Record<string,unknown>={})=>{
      const item={...parent,state:'waiting',wait,...fields};
      return renderToStaticMarkup(createElement(ObligationReceipt,{item,rows:[item],detail:detail(overrides),members:[],command:async()=>{},refresh:async()=>{}}));
    };
    const html=render(), summary=html.split('</summary>')[0], outside=html.slice(html.lastIndexOf('</details>'));
    assert.match(summary,/Claude 负责/);
    assert.match(summary,/排序已修复，审批未签发，整体验收受阻 · 尚未交付/);
    assert.match(summary,/等待 业务方已签发审批/);
    assert.match(summary,/成员安排复查/);
    assert.match(summary,/材料更新后通知 Claude 核查/);
    assert.doesNotMatch(summary,/<button/);
    assert.match(outside,/>补充实际结果<\/button>/);
    assert.match(outside,/>取消跟进…<\/button>/);
    assert.equal((html.match(/>补充实际结果<\/button>/g)??[]).length,1);
    assert.equal((html.match(/>取消跟进…<\/button>/g)??[]).length,1);
    assert.match(html,/读取最新审批，重跑原测试后汇报/);
    assert.match(html,/平台不会自动监测相关文件或外部材料/);
    assert.match(html,/成员安排下一次核查，原委托未指定截止/);
    const long='很长的材料说明'.repeat(200);
    const longHtml=render({wait:{...wait,condition:long,plan:{...wait.plan!,currentStatus:long}}});
    // Long member prose is shortened in the collapsed card; full values remain in expandable facts.
    const longSummary=longHtml.split('</summary>')[0].replace(/ title="[^"]*"/g,'');
    assert.ok(longSummary.length<800);
    assert.match(longSummary,/成员安排复查/); assert.match(longSummary,/Claude 负责/);
    assert.match(longSummary,/材料更新后通知 Claude 核查/);
    assert.ok(longHtml.slice(longHtml.indexOf('</summary>')).includes(long));
    assert.match(render({wait:{...wait,plan:{...wait.plan!,deadlineBasis:'user_deadline',deadlineReason:'用户要求周五前答复'}}}),/用户指定截止/);
    const legacy=render({wait:{...wait,plan:undefined}});
    assert.match(legacy,/此记录未保存期限依据/);
    assert.match(legacy,/此记录未单独保存接回后安排/);
    assert.doesNotMatch(legacy,/成员安排复查|用户指定截止|排序已修复/);
    for (const [origin,label] of [['user_observation','用户补充'],['platform_ci','平台观测'],[undefined,'此记录未保存来源']] as const) {
      const observed=render({state:'open',wait:{...wait,signal:{requestId:'signal',summary:'材料已更新 <script>alert(1)</script>',receivedAt:'2026-11-30T12:00:00Z',origin},
        resolution:{kind:'event',at:'2026-11-30T12:00:00Z',sourceId:'receipt-1'}}});
      assert.match(observed,new RegExp('结果来源：'+label));
      assert.match(observed,/材料已更新 &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.match(observed,/不代表整项任务已通过/);
      assert.doesNotMatch(observed,/>补充实际结果<\/button>/);
      assert.match(observed.split('</summary>')[0],/已登记实际结果 · Claude 已接回/);
    }
    const timeout=render({state:'open',wait:{...wait,resolution:{kind:'timeout',at:'now',sourceId:'receipt-1'}}});
    assert.match(timeout,/等待已超时；尚未确认条件满足/);
    assert.doesNotMatch(timeout,/结果来源：/);
    for(const state of ['cancelled','delivered'] as const) {
      const ended=render({state});
      assert.doesNotMatch(ended,/cc-wait-actions|>补充实际结果<\/button>|>取消跟进…<\/button>/);
    }
    assert.doesNotMatch(render({}, {conversation:{archivedAt:'now'}}),/cc-wait-actions/);
    assert.doesNotMatch(render({state:'open',wait:undefined}),/cc-wait-summary|cc-wait-detail|cc-wait-actions/);
    const drafts=new ObligationDraftStore(),key=drafts.key(parent.conversationId,parent.id);
    drafts.read(key,parent.revision);drafts.patch(key,{action:'signal',note:'离房前写下的材料出处',open:true,formRevision:parent.revision});
    const restoredItem={...parent,state:'waiting',wait,revision:parent.revision+1};
    const restored=renderToStaticMarkup(createElement(ObligationReceipt,{item:restoredItem,rows:[restoredItem],detail:detail(),members:[],drafts,command:async()=>{},refresh:async()=>{}}));
    assert.match(restored,/<details class="cc-obligation" open=""/);
    assert.match(restored,/离房前写下的材料出处<\/textarea>/);
    assert.match(restored,/委托已更新，请返回核对最新进度/);
    assert.match(restored,/<button disabled="">提交观察结果<\/button>/);
    const pending={op:'signal' as const,fields:{requestId:'same-request',expectedRevision:parent.revision}};
    drafts.start(key,pending);drafts.finish(key,pending,{message:'回执未知',retryable:true});
    const retry=renderToStaticMarkup(createElement(ObligationReceipt,{item:restoredItem,rows:[restoredItem],detail:detail(),members:[],drafts,command:async()=>{},refresh:async()=>{}}));
    assert.match(retry,/>重试上次操作<\/button>/);
    assert.match(retry,/<textarea[^>]*readonly=""[^>]*>离房前写下的材料出处/i);
    assert.doesNotMatch(retry,/>提交观察结果<\/button>/);
    drafts.start(key,pending);drafts.finish(key,pending);drafts.finishRefresh(key,pending,true);
    const refreshFailure=renderToStaticMarkup(createElement(ObligationReceipt,{item:restoredItem,rows:[restoredItem],detail:detail(),members:[],drafts,command:async()=>{},refresh:async()=>{}}));
    assert.match(refreshFailure,/操作已记录，页面刷新失败。/);
    assert.match(refreshFailure,/>刷新进度<\/button>/);
    assert.doesNotMatch(refreshFailure,/尚未收到操作回执|重试上次操作|离房前写下的材料出处|>补充实际结果<\/button>|>取消跟进…<\/button>/);
  } finally { await vite.close(); }
});

test('report return requires frozen source, delivery, consumption, exact room instance and acceptance evidence', () => {
  assert.equal(reportReturnProgress(child,entry,detail(),'Claude').phase,'accepted');
  const missing = [
    detail({sources:[]}), detail({deliveries:[]}), detail({consumptions:[]}),detail({invocations:[]}), detail({evidence:[]}),
    detail({evidence:[{invocationId:'unrelated',kind:'accepted'}]}),
    detail({sources:[{...detail().sources[0],revision:3}]}),
    detail({sources:[{...detail().sources[0],conversationId:'other-room'}]}),
    detail({deliveries:[{...detail().deliveries[0],id:'other-delivery'}]}),
    detail({deliveries:[{...detail().deliveries[0],roomMember:undefined}]}),
    detail({deliveries:[{...detail().deliveries[0],roomMember:{...roomMember,generation:2}}]}),
    detail({consumptions:[{...detail().consumptions[0],sourceDigest:'later-content'}]}),
    detail({consumptions:[{...detail().consumptions[0],sourceRevision:3}]}),
    detail({consumptions:[{...detail().consumptions[0],kind:'tool'}]}),
    detail({consumptions:[{...detail().consumptions[0],kind:'append'}]}),
    detail({contracts:[]}), detail({contracts:[{...detail().contracts![0],primarySourceId:'old-input'}]}),
    detail({contracts:[{...detail().contracts![0],snapshotOrigin:'legacy_reconstructed'}]}),
    detail({invocations:[{...detail().invocations[0],roomMember:{...roomMember,conversationId:'other-room'}}]}),
    detail({invocations:[{...detail().invocations[0],roomMember:{...roomMember,id:'replacement-instance'}}]}),
    detail({invocations:[{...detail().invocations[0],acceptance:'unknown'}]}),
  ];
  for (const value of missing) assert.notEqual(reportReturnProgress(child,entry,value,'Claude').phase,'accepted');
  const old = reportReturnProgress(child,{...entry,returnDeliveryId:undefined},detail(),'Claude');
  assert.equal(old.phase,'unknown'); assert.match(old.status,/旧记录缺少/);
  assert.equal(reportReturnProgress(child,{...entry,deliveredAt:'later'},detail({evidence:[]}),'Claude').phase,'dispatched');
  assert.equal(reportReturnProgress(child,entry,detail({invocations:[{...detail().invocations[0],status:'succeeded'}],evidence:[]}),'Claude').phase,'dispatched');
});

test('report saved, return queued, held, withdrawn, accepted and stopped are distinct', () => {
  const delivery = detail().deliveries[0];
  for (const [status,phase] of [['pending','queued'],['held','held'],['withdrawn','withdrawn']])
    assert.equal(reportReturnProgress(child,entry,detail({deliveries:[{...delivery,status}]}),'Claude').phase,phase);
  assert.match(childReportProgress(child,detail({deliveries:[{...delivery,status:'pending'}]}),'Claude')!,/报告已保存 · 等待 Claude 接回/);
  assert.match(childReportProgress(child,detail(),'Claude')!,/报告已提交 · 等待 Claude 验收/);
  assert.match(childReportProgress(child,detail({evidence:[]}),'Claude')!,/等待确认接单/);
  const stopped=detail({invocations:[{...detail().invocations[0],status:'interrupted'}]});
  assert.equal(reportReturnProgress(child,entry,stopped,'Claude').phase,'stopped');
  assert.doesNotMatch(childReportProgress(child,stopped,'Claude')!,/已交付|验证未通过/);
});

// Render the normal conversation receipt with the same TSX/CSS pipeline as the workbench.
test('report submission, reviewer decisions, rework and historical receipts are rendered independently', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(),'report-receipt-ui-'));
  t.after(() => rm(cacheDir,{recursive:true,force:true}));
  const vite = await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},
    appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ObligationReceipt} = await vite.ssrLoadModule('/ObligationReceipt.tsx');
    function render(parentState:Obligation['state'], partial:Partial<Obligation>, overrides:Record<string,unknown> = {}, parentFields:Partial<Obligation> = {}) {
      const item={...parent,state:parentState,...parentFields};
      return renderToStaticMarkup(createElement(ObligationReceipt,{item,rows:[item,{...child,...partial}],
        detail:detail(overrides),members:[],refresh:async()=>{},command:async()=>{}}));
    }
    const noReceipt = render('delegated',{report:entry.report,reportReceipts:[],state:'delivery_pending'});
    assert.match(noReceipt,/第 1 版报告已保存 · 尚未安排回送/);
    assert.doesNotMatch(noReceipt,/第 1 版报告已提交|待验收|报告已验收/);
    const waiting = render('open',{});
    assert.match(waiting,/报告已提交 · 等待 Claude 验收/);
    assert.match(waiting,/<dt>报告结论<\/dt><dd>未通过/);
    assert.doesNotMatch(waiting,/确认验收|已验收/);
    const acceptance = {kind:'accept',reason:'复现条件已核实',invocationId:'review',decidedAt:'now'} as const;
    const accepted = render('open',{state:'delivered',reportReceipts:[{...entry,decision:acceptance}]});
    assert.match(accepted,/报告已验收 · Claude 继续处理原目标/);
    assert.match(accepted,/<dt>报告结论<\/dt><dd>未通过/);
    assert.match(accepted,/复现条件已核实/);
    const handedOff=render('open',{state:'delivered',reportReceipts:[{...entry,decision:acceptance}]}, {},
      {owner:{memberId:'Hermes',instanceId:'new-owner',generation:1},currentSourceId:'applied-handoff'});
    assert.match(handedOff.split('</summary>')[0],/Hermes 负责.*报告已验收 · Hermes 继续处理原目标/);
    assert.match(handedOff,/报告已由 Claude 验收/);
    assert.match(handedOff,/Claude · 已验收/);
    assert.match(handedOff,/复现条件已核实/);
    assert.doesNotMatch(handedOff,/Claude 继续处理原目标/);
    const rework = {...acceptance,kind:'rework',reason:'需要覆盖空编号'} as const;
    const old = {...entry,decision:rework};
    assert.match(render('delegated',{state:'open',reportReceipts:[old]}),/Claude 要求返工/);
    assert.match(render('delegated',{state:'open',reportReceipts:[{...entry,decision:{...acceptance,kind:'supplement'}}]}),/Claude 要求补充/);
    const resubmitted = render('open',{reportReceipts:[old,{...entry,reportRevision:2,returnSourceId:'receipt-2'}]});
    assert.match(resubmitted,/第 2 版报告已保存/);
    assert.match(resubmitted,/历史报告（1）/);
    assert.match(resubmitted,/需要覆盖空编号/);
    const cancelled = render('cancelled',{state:'cancelled'});
    assert.doesNotMatch(cancelled,/等待Claude验收/);
    const legacy = render('open',{state:'delivered',reportAcceptancePolicy:undefined,reportReceipts:undefined,report:entry.report});
    assert.match(legacy,/未通过/);
    assert.doesNotMatch(legacy,/等待Claude验收|验收决定|已验收/);
    const queued=render('open',{}, {deliveries:[{...detail().deliveries[0],status:'pending'}]});
    assert.match(queued,/已安排 Claude 接回 · 等待接单/);
    assert.doesNotMatch(queued,/等待Claude验收|等待 Claude 验收|第 1 版报告已提交/);
    const historical=render('open',{reportReceipts:[{...entry,returnDeliveryId:undefined}]});
    assert.match(historical,/接回记录待核实/); assert.doesNotMatch(historical,/等待 Claude 验收/);
    const correction={...entry.report,submissionRevision:2,outcome:'blocked' as const,summary:'更正：没有取到文件，不能判定'};
    const corrected=render('delegated',{report:correction,reportSubmissions:[entry.report,correction],reportReceipts:[],state:'delivery_pending'});
    assert.match(corrected,/全部提交与更正（2）/);
    assert.match(corrected,/第 1 版 · 已保存 · 已被后续更正/);
    assert.match(corrected,/第 2 版报告已保存 · 尚未安排回送/);
    assert.doesNotMatch(corrected,/报告已提交|已验收|等待 Claude 验收/);
    const sent=render('open',{report:correction,reportSubmissions:[entry.report,correction],reportReceipts:[{...entry,reportRevision:2,report:correction,decision:acceptance}],state:'delivered'});
    assert.match(sent,/第 2 版 · 已登记回程/); assert.match(sent,/复现条件已核实/);
    assert.doesNotMatch(sent,/第 1 版 · 已登记回程/);
    // A stored old report cannot erase a later review decision or close the root goal.
    const late=render('open',{report:entry.report,reportReceipts:[{...entry,reportRevision:2,report:correction,decision:acceptance}],state:'delivered'});
    assert.match(late.split('</summary>')[0],/继续处理原目标/);
    assert.doesNotMatch(late.split('</summary>')[0],/已交付/);
    assert.match(render('delivered',{state:'delivered'}).split('</summary>')[0],/已交付/);
    assert.doesNotMatch(render('awaiting_acceptance',{}),/确认验收|等你验收/);
    assert.match(render('awaiting_acceptance',{}, {}, {acceptBy:'user',userAcceptance:{messageId:'user-request',sourceRevision:1,quote:'交付后由我确认'}}),/确认验收/);
    assert.doesNotMatch(render('awaiting_acceptance',{}, {}, {parentId:'another-root',acceptBy:'user',userAcceptance:{messageId:'user-request',sourceRevision:1,quote:'交付后由我确认'}}),/确认验收/);
    assert.match(waiting,/收起详情/);
    const wait={id:'wait-1',condition:'校样十二页齐全',deadline:'2026-11-25T08:30:00Z',returnTo:issuer};
    assert.match(render('waiting',{}, {}, {wait}).split('</summary>')[0],/等待 校样十二页齐全 · 截至/);
    for (const [kind,label] of [['event','已登记实际结果'],['timer','已到约定时间'],['timeout','等待已超时']] as const) {
      const resolved=render('open',{}, {}, {wait:{...wait,resolution:{kind,at:'now',sourceId:'receipt-1'}}});
      assert.match(resolved.split('</summary>')[0],new RegExp(label+' · Claude 已接回'));
      assert.doesNotMatch(resolved.split('</summary>')[0],/已交付|验证通过|已通过/);
    }
    const oldTimer=render('open',{}, {sources:[],deliveries:[]}, {wait:{...wait,kind:'timer',firedAt:'now',resolution:{kind:'timer',at:'now',sourceId:'receipt-1'}}});
    assert.match(oldTimer.split('</summary>')[0],/接回记录待核实/);
    const upcoming={...wait,kind:'event' as const,deadline:new Date(Date.now()+60_000).toISOString()};
    assert.match(render('waiting',{}, {}, {wait:upcoming}),/>补充实际结果<\/button>/);
    const unavailable:[Partial<NonNullable<Obligation['wait']>>,RegExp][]=[
      [{condition:'package:parent'},/等待平台确认资料版本/],
      [{condition:'ci:build:'+ 'A'.repeat(40)},/等待平台核对 CI 运行结果/],
      [{condition:'等运行 ci:build_1:'+ 'a'.repeat(64)+' 返回'},/等待平台核对 CI 运行结果/],
      [{kind:'timer'},/等待约定时间，由平台接回/],
      [{deadline:new Date(Date.now()-1).toISOString()},/已到截止时间，等待平台处理/],
    ];
    for (const [fields,message] of unavailable) {
      const markup=render('waiting',{}, {}, {wait:{...upcoming,...fields}});
      assert.doesNotMatch(markup,/>补充实际结果<\/button>/);
      assert.match(markup,message);
      assert.match(markup,/>取消跟进…<\/button>/);
      assert.doesNotMatch(markup,/确认验收/);
    }
  } finally { await vite.close(); }
});
