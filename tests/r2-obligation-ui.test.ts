import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {Obligation,ObligationReportReceipt} from '../shared/obligations.js';
import type {ConversationDetail} from '../shared/collaboration.js';
import type {ResponsibilityActionView} from '../shared/responsibility-actions.js';
import {childReportProgress,reportRoundDispatch,responsibilityActionReason} from '../web/obligation-progress.js';
import {ObligationSupplementDrafts,supplementContent,composerRoutingContent,type ObligationComposerDraft} from '../web/obligation-supplement.js';

const owner={memberId:'claude',instanceId:'owner',generation:1},peer={memberId:'codex',instanceId:'peer',generation:1};
const root:Obligation={id:'root',conversationId:'room',owner,goal:'核对排序',acceptance:'告知核对结论',acceptBy:'delivery',
  state:'delegated',originSourceId:'user-source',originInvocationId:'owner-initial',currentSourceId:'return-1',revision:5,
  createdAt:'2026-12-10T00:00:00Z',updatedAt:'2026-12-10T00:05:00Z',reminderCount:0,reportContinuationPolicy:'same-child-v1'};
const old:ObligationReportReceipt={reportRevision:1,report:{round:1,submissionRevision:1,outcome:'failed',version:'V1',summary:'初查真实负结论',
  invocationId:'peer-first',evidenceIds:[],authority:'member'},submittedAt:root.createdAt,returnSourceId:'return-1',
  decision:{kind:'accept',reason:'初查负结论有证据，继续补齐边界',invocationId:'owner-review-1',decidedAt:root.createdAt}};
const child:Obligation={...root,id:'child',parentId:root.id,owner:peer,returnTo:owner,acceptBy:'report',state:'open',reportAcceptancePolicy:'owner-review-v1',
  originSourceId:'original-delegation',originInvocationId:'owner-initial',currentSourceId:'round-2-source',reportSourceId:'round-2-source',
  reportRound:2,reportReceipts:[old],reportSubmissions:[old.report],reportContinuations:[{round:2,fromReportRevision:1,sourceId:'round-2-source',
    previousSourceId:'original-delegation',requesterInvocationId:'owner-review-1',reason:'补齐空编号',startedAt:root.updatedAt}]};
const instance={id:peer.instanceId,memberId:peer.memberId,generation:peer.generation,conversationId:'room',active:true};
function detail(overrides:Record<string,unknown>={}):ConversationDetail {
  return {conversation:{id:'room'},messages:[{id:'user-message',sourceId:'user-source',author:'user',content:'核对订单排序'}],
    sources:[{id:'round-2-source',conversationId:'room',kind:'job_result',parentInvocationId:'owner-review-1',requestedTargets:['codex'],revision:1,reportContinuationPolicy:'same-child-v1'}],
    deliveries:[{id:'delivery-2',sourceId:'round-2-source',memberId:'codex',roomMember:instance,status:'consumed',responseId:'response-2'}],
    consumptions:[{deliveryId:'delivery-2',sourceId:'round-2-source',memberId:'codex',responseId:'response-2',sourceRevision:1,sourceDigest:'round2-digest',kind:'prompt'}],
    invocations:[{id:'run-2',responseId:'response-2',conversationId:'room',memberId:'codex',roomMember:instance,contractId:'contract-2',status:'running',acceptance:'accepted'}],
    contracts:[{id:'contract-2',invocationId:'run-2',primarySourceId:'round-2-source',sourceRevision:1,sourceDigest:'round2-digest',roomMember:instance,snapshotOrigin:'admission'}],
    evidence:[{invocationId:'run-2',kind:'accepted'}],...overrides} as unknown as ConversationDetail;
}

test('R2 second round requires its own accurate source, instance, prompt contract and acceptance',()=>{
  const value=detail();assert.equal(reportRoundDispatch(child,value,'Codex')?.phase,'accepted');
  assert.match(childReportProgress(child,value,'Claude','Claude','Codex')!,/初查已接受.*Codex 已接单 · 第 2 轮补充中/);
  const mutations=[{sources:[]},{sources:[{...value.sources[0],parentInvocationId:'other-reviewer'}]},
    {sources:[{...value.sources[0],reportContinuationPolicy:undefined}]},{sources:[{...value.sources[0],kind:'a2a'}]},
    {deliveries:[{...value.deliveries[0],roomMember:{...instance,generation:2}}]},
    {consumptions:[{...value.consumptions[0],sourceId:'original-delegation'}]},
    {consumptions:[{...value.consumptions[0],kind:'append'}]},
    {contracts:[{...value.contracts![0],primarySourceId:'original-delegation'}]},
    {contracts:[{...value.contracts![0],sourceDigest:'old-digest'}]},
    {contracts:[{...value.contracts![0],snapshotOrigin:'legacy_reconstructed'}]},
    {evidence:[{invocationId:'peer-first',kind:'accepted'}]},
    {invocations:[{...value.invocations[0],roomMember:{...instance,id:'retired-instance'}}]}];
  for(const mutation of mutations)assert.notEqual(reportRoundDispatch(child,detail(mutation),'Codex')?.phase,'accepted');
  assert.equal(reportRoundDispatch({...child,reportContinuations:[]},value,'Codex')?.phase,'unknown');
  assert.equal(reportRoundDispatch({...child,reportContinuationPolicy:undefined},value,'Codex'),undefined);
  assert.match(reportRoundDispatch(child,detail({deliveries:[{...value.deliveries[0],status:'pending'}]}),'Codex')!.label,/第 2 轮补充已安排.*等待/);
  assert.match(reportRoundDispatch(child,detail({invocations:[{...value.invocations[0],status:'succeeded'}]}),'Codex')!.label,/已结束.*等待报告登记/);
});

test('R2 same-round rework only uses the exact latest decision invocation as requester',()=>{
  const second={...old,reportRevision:2,report:{...old.report,round:2,invocationId:'run-2'},decision:{...old.decision!,kind:'rework' as const,invocationId:'second-review'}};
  const updated={...child,reportSourceId:'within-round-rework',currentSourceId:'within-round-rework',reportReceipts:[old,second]};
  const value=detail();
  const next=detail({sources:[{...value.sources[0],id:'within-round-rework',parentInvocationId:'second-review'}],
    deliveries:[{...value.deliveries[0],sourceId:'within-round-rework'}],consumptions:[{...value.consumptions[0],sourceId:'within-round-rework'}],
    contracts:[{...value.contracts![0],primarySourceId:'within-round-rework'}]});
  assert.equal(reportRoundDispatch(updated,next,'Codex')?.phase,'accepted');
  assert.equal(reportRoundDispatch({...updated,reportReceipts:[old]},next,'Codex')?.phase,'unknown');
  assert.equal(reportRoundDispatch({...updated,reportReceipts:[old,{...second,decision:{...second.decision,kind:'accept'}}]},next,'Codex')?.phase,'unknown');
});

test('R2 second-round report arrival, owner acceptance and original task closure remain separate facts',()=>{
  const ownerInstance={id:owner.instanceId,memberId:owner.memberId,generation:1,conversationId:'room',active:true};
  const receipt={...old,reportRevision:2,report:{...old.report,round:2,submissionRevision:2,invocationId:'run-2'},decision:undefined,
    returnSourceId:'owner-return-2',returnDeliveryId:'owner-delivery-2',returnSourceRevision:1,returnSourceDigest:'owner-digest'};
  const peerChild={...child,state:'awaiting_acceptance' as const,report:receipt.report,reportReceipts:[old,receipt],reportSubmissions:[old.report,receipt.report]};
  const returned=detail({sources:[{id:'owner-return-2',kind:'job_result',conversationId:'room',revision:1,requestedTargets:['claude']}],
    deliveries:[{id:'owner-delivery-2',sourceId:'owner-return-2',memberId:'claude',roomMember:ownerInstance,status:'consumed',responseId:'owner-response-2'}],
    consumptions:[{deliveryId:'owner-delivery-2',sourceId:'owner-return-2',memberId:'claude',responseId:'owner-response-2',kind:'prompt',sourceRevision:1,sourceDigest:'owner-digest'}],
    invocations:[{id:'review-2',responseId:'owner-response-2',conversationId:'room',memberId:'claude',roomMember:ownerInstance,contractId:'owner-contract-2',status:'running',acceptance:'accepted'}],
    contracts:[{id:'owner-contract-2',invocationId:'review-2',primarySourceId:'owner-return-2',snapshotOrigin:'admission',sourceRevision:1,sourceDigest:'owner-digest',roomMember:ownerInstance}],
    evidence:[{invocationId:'review-2',kind:'accepted'}]});
  assert.equal(childReportProgress(peerChild,returned,'Claude','Claude','Codex'),'第 2 轮报告已提交 · 等待 Claude 验收');
  assert.doesNotMatch(childReportProgress(peerChild,returned,'Claude')!,/已交付|已接受|初查已接受/);
  assert.match(childReportProgress({...peerChild,state:'delivered',reportReceipts:[old,{...receipt,decision:{...old.decision!,invocationId:'review-2'}}]},returned,'Claude','Claude')!,/第 2 轮报告已接受 · Claude 继续处理原任务/);
});

const target={conversationId:'room',rootId:'root',owner,ownerName:'Claude',replyTo:'user-message'};
const original:ObligationComposerDraft={draftId:'normal',draft:'尚未发送的原草稿',attachments:[{id:'attachment'}] as ObligationComposerDraft['attachments'],privateTo:['codex'],replyTo:'prior-quote',responsibilityGuard:true,selection:{start:2,end:7,direction:'backward'}};
test('R2 supplement cancellation restores full original state and keeps each root draft separately',()=>{
  const store=new ObligationSupplementDrafts();const first=store.begin('room',original,target,()=> 'supplement-1');
  assert.deepEqual(first.privateTo,[]);assert.equal(first.responsibilityGuard,false);assert.deepEqual(first.attachments,[]);
  const edit={...first,draftId:'edited',draft:'补充信息草稿',selection:{start:1,end:3,direction:'forward' as const}};
  const other=store.begin('room',edit,{...target,rootId:'another-root'},()=> 'supplement-2');
  assert.equal(other.draft,'');
  const firstAgain=store.begin('room',{...other,draft:'另一项补充'},target,()=> 'unused');
  assert.deepEqual(firstAgain,edit);assert.deepEqual(store.cancel('room',firstAgain),original);
  const resumed=store.begin('room',original,target,()=> 'unused');assert.deepEqual(resumed,edit);
  assert.match(supplementContent(resumed),/^@Claude 关于引用任务的补充信息：\n补充信息草稿$/);
  assert.throws(()=>store.begin('other-room',original,target,()=> 'unused'),/当前会话不一致/);
});

test('R2 confirmed send only clears that draft; late response cannot overwrite newer editing or another room',()=>{
  const store=new ObligationSupplementDrafts(),a=store.begin('room',original,target,()=> 'sent');
  const otherTarget={...target,conversationId:'room-b'},b=store.begin('room-b',{...original,draftId:'normal-b'},otherTarget,()=> 'sent-b');
  assert.equal(store.complete('room','sent',{...a,draftId:'later',draft:'新草稿'}),undefined);
  assert.deepEqual(store.complete('room','sent',a),original);
  assert.equal(store.complete('room-b','sent',b),undefined);
  assert.equal(store.cancel('room-b',b).draftId,'normal-b');
  assert.equal(store.begin('room',original,target,()=> 'new-after-send').draft,'');
});

test('R2 selecting an updated owner is a new draft identity, so an old send receipt cannot clear it',()=>{
  const store=new ObligationSupplementDrafts(),a=store.begin('room',original,target,()=> 'initial');
  const current={...a,draft:'保留补充内容'};
  const moved=store.begin('room',current,{...target,owner:{...owner,generation:2},ownerName:'新 Claude'},()=> 'new-owner-draft');
  assert.equal(moved.draft,'保留补充内容');assert.equal(moved.draftId,'new-owner-draft');
  assert.equal(store.complete('room','initial',moved),undefined);
  assert.deepEqual(store.cancel('room',moved),original);
});

test('R2 action reasons use fixed human wording and do not reflect arbitrary codes',()=>{
  assert.match(responsibilityActionReason('report_continuation_snapshot_changed')!,/不能用新版文件补证旧版报告/);
  assert.match(responsibilityActionReason('action_replacement_invalid')!,/后继动作/);
  for(const code of ['constructor','__proto__','business_rejected','secret /private/path/token',{},undefined])
    assert.equal(responsibilityActionReason(code),undefined);
});

test('R2 routing preview uses exact supplemental content and drops the owner prefix after cancellation or room switch',()=>{
  const store=new ObligationSupplementDrafts(),a=store.begin('room',original,target,()=> 'supplement');
  assert.equal(composerRoutingContent(a),'');
  const edited={...a,draft:'  请看补充资料  '};
  assert.equal(composerRoutingContent(edited),supplementContent(edited).trim());
  assert.match(composerRoutingContent(edited),/^@Claude /);
  const otherRoom={...original,draft:'另一房间原话'};
  assert.equal(composerRoutingContent(otherRoom),'另一房间原话');
  assert.equal(composerRoutingContent(store.cancel('room',edited)),original.draft);
  assert.doesNotMatch(composerRoutingContent(store.cancel('room',original)),/@Claude/);
  assert.equal(composerRoutingContent(store.begin('room',original,target,()=> 'unused')),supplementContent(edited).trim());
});

test('R2 renders same-child history, task delivery and exact unresolved action IDs without user review controls',async t=>{
  const cacheDir=await mkdtemp(join(tmpdir(),'r2-receipt-ui-'));t.after(()=>rm(cacheDir,{recursive:true,force:true}));
  const vite=await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try{
    const {ObligationReceipt,ResponsibilityActionList}=await vite.ssrLoadModule('/ObligationReceipt.tsx');
    const members=[{id:'claude',name:'Claude'},{id:'codex',name:'Codex'}];
    const view=(parent=root,peerChild=child,extra:Record<string,unknown>={})=>renderToStaticMarkup(createElement(ObligationReceipt,{item:parent,rows:[parent,peerChild],detail:detail(extra),members,command:async()=>{},refresh:async()=>{},onSupplement:()=>{}}));
    const working=view();assert.match(working,/初查已接受.*第 2 轮补充中/);assert.match(working,/原任务尚未交付/);
    assert.match(working,/历史报告（1）.*原决定保留/);assert.match(working,/初查真实负结论/);assert.match(working,/初查负结论有证据/);
    assert.match(working,/data-report-round-dispatch="2"/);assert.match(working,/data-obligation-supplement="root"/);
    assert.doesNotMatch(working,/确认验收|重新派发|查看最终答复/);
    const cancelled=view({...root,state:'cancelled'},{...child,state:'cancelled'});assert.match(cancelled,/协作已取消/);assert.doesNotMatch(cancelled,/data-obligation-supplement/);
    const delivered=view({...root,state:'delivered',delivery:{invocationId:'delivery',summary:'结论',messageId:'final'}});assert.match(delivered,/查看最终答复/);
    assert.doesNotMatch(delivered.split('</summary>')[0],/补充中|尚未交付/);
    const legacy=view({...root,reportContinuationPolicy:undefined},{...child,reportContinuationPolicy:undefined});
    assert.doesNotMatch(legacy,/data-obligation-supplement|同一项协作|原决定保留/);
    const common={policy:'exact-action-v1',conversationId:'room',sourceId:'user-source',sourceRevision:1,rootId:'root',issuer:owner,
      name:'obligation_continue_report',targetMemberIds:['codex'],createdAt:root.createdAt,updatedAt:root.updatedAt,attempts:[]} as const;
    const a={...common,id:'failed-one',state:'rejected',attempts:[]},b={...common,id:'unknown-two',state:'unknown',attempts:[]},c={...common,id:'different-success',state:'committed',attempts:[]};
    const blocked=view({...root,state:'waiting'},child,{responsibilityActions:[a,b,c]});
    assert.match(blocked,/协作受阻 · 2 项动作需要处理/);assert.match(blocked,/data-responsibility-action="failed-one"/);assert.match(blocked,/data-responsibility-action="unknown-two"/);
    assert.match(blocked,/未提交/);assert.match(blocked,/结果待核实/);assert.match(blocked,/先核查原动作是否已提交/);
    const resolved=view(root,child,{responsibilityActions:[{...a,disposition:{kind:'cancelled',reason:'取消此补充'}},b,c]});assert.match(resolved,/1 项动作需要处理/);
    const stillBlocked=view(root,child,{responsibilityActions:[{...a,disposition:{kind:'blocked',reason:'材料不足'}},b,c]});assert.match(stillBlocked,/2 项动作需要处理/);
    const repaired=view(root,child,{responsibilityActions:[{...a,state:'committed',disposition:{kind:'blocked',reason:'原材料不足'}}]});
    assert.doesNotMatch(repaired.split('</summary>')[0],/动作需要处理/);assert.match(repaired,/此前负责人说明受阻：原材料不足/);
    const unbound=renderToStaticMarkup(createElement(ResponsibilityActionList,{actions:[{...a,rootId:undefined}] as ResponsibilityActionView[],detail:detail(),members}));
    assert.match(unbound,/未提交/);assert.doesNotMatch(unbound,/cc-obligation-container|确认验收|重新派发/);
    const withReasons=view(root,child,{responsibilityActions:[{...a,attempts:[{id:'attempt-safe',errorCode:'report_continuation_snapshot_changed'}]},
      {...b,attempts:[{id:'attempt-unsafe',errorCode:'secret /private/path/token'}]}]});
    assert.match(withReasons,/不能用新版文件补证旧版报告/);assert.doesNotMatch(withReasons,/report_continuation_snapshot_changed|secret|private\/path/);
  }finally{await vite.close();}
});
