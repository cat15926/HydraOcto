import {isStopReason, stopReasons} from '../shared/execution-diagnostics';
import { VersionPackageReceipt } from './VersionPackageReceipt';
import {VerificationDetails} from './VerificationDetails';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ConversationDetail, Member, MentionGroup } from '../shared/collaboration';
import { closeDisclosure } from './ReplyProcess';
import { isRunning, timeOfDay, type ReplyProgress } from './reply-progress';
import type { Obligation, OperatorObligation, ObligationReport } from '../shared/obligations';
import {responsibilityActionLabels,unresolvedResponsibilityAction,type ResponsibilityActionView} from '../shared/responsibility-actions';
import { OpinionRoundReceipt, opinionProgress } from './OpinionRoundReceipt';
import type { WorkbenchCommand } from './WorkbenchPanel';
import { acceptedObligationRun, childReportProgress, obligationReturnProgress, reportReturnProgress,
  pendingSavedReport, reportRoundDispatch, responsibilityActionReason, sameObligationInstance, sameReportSubmission, savedReportSubmissions, waitSignalUnavailable, waitPresentation } from './obligation-progress';
import type {ObligationSupplementTarget} from './obligation-supplement';
import './obligation-receipt.css';
import {ObligationDraftStore, type ObligationForm as Form, type ObligationOperation as Operation} from './obligation-drafts';
import {canRestoreObligationFocus} from './obligation-focus';

const labels:Record<Obligation['state'],string> = {open:'处理中',delegated:'等待同伴回报',waiting:'等待外部结果',
  delivery_pending:'正在交付',awaiting_acceptance:'等你验收',delivered:'已交付',blocked:'需要处理',cancelled:'已取消'};
type Props = {progress?:Pick<ReadonlyMap<string,ReplyProgress>, 'get'>; drafts?:ObligationDraftStore; onMessage?:(id:string)=>void;
  onSupplement?:(target:ObligationSupplementTarget,origin:HTMLButtonElement)=>void; supplementDisabled?:boolean;
  item:OperatorObligation; rows:OperatorObligation[]; detail:ConversationDetail; members:Member[]; command:WorkbenchCommand; refresh:()=>Promise<void>};
const briefWaitText=(value:string,limit=80)=>{const chars=Array.from(value);return chars.length>limit?chars.slice(0,limit).join('')+'…':value;};

export function ResponsibilityActionList({actions,detail,members,onMessage,ownerName}: {
  actions:ResponsibilityActionView[];detail:ConversationDetail;members:Member[];onMessage?:(id:string)=>void;ownerName?:string;
}) {
  const pending=actions.filter(unresolvedResponsibilityAction),history=actions.filter(action=>!unresolvedResponsibilityAction(action));
  if(!actions.length)return null;
  const name=(id:string)=>members.find(member=>member.id===id)?.name ?? id;
  const render=(action:ResponsibilityActionView)=>{
    const attempt=action.attempts.at(-1),run=attempt && detail.invocations.find(row=>row.id===attempt.invocationId && row.conversationId===action.conversationId);
    const message=run && detail.messages.find(row=>row.responseId===run.responseId && !row.deletedAt);
    const reason=attempt?.errorDetail ?? responsibilityActionReason(attempt?.errorCode);
    const unresolved=unresolvedResponsibilityAction(action);
    const next=!unresolved && action.state!=='committed' ? '这项安排已处置，原失败记录保留。' : action.state==='started'||action.state==='unknown'
      ? '先核查原动作是否已提交；结果明确前不自动重复发送。'
      : action.state==='rejected' ? '请负责人核对原执行，再决定如何继续；处理其他动作不会清除此项。' : '已记录准确回执，不代表原任务已交付。';
    return <article className="cc-responsibility-action" data-responsibility-action={action.id} key={action.id}>
      <header><strong>{responsibilityActionLabels[action.name]}</strong><span>{action.state==='rejected'?'未提交':action.state==='committed'?'已保存回执':'结果待核实'}</span></header>
      <small>发起成员：{name(action.issuer.memberId)}{action.targetMemberIds.length>0 && ` · 对象：${action.targetMemberIds.map(name).join('、')}`}</small>
      {action.version && <small>受验版本：{action.version}{action.reportRevision!==undefined && ` · 第 ${action.reportRevision} 版报告`}</small>}
      {action.disposition ? <p>{({blocked:action.state==='committed'?'此前负责人说明受阻':'负责人已标记受阻',cancelled:'已取消这项安排',superseded:'已由关联后继动作处理'})[action.disposition.kind]}：{action.disposition.reason}</p>
        : action.state==='rejected' && <p>平台已明确拒绝，本次没有提交成功。</p>}
      {reason && <p>{action.state==='committed' && '此前记录：'}{reason}</p>}
      {action.disposition?.replacementOperationId && <small>后继：{actions.some(row=>row.id===action.disposition!.replacementOperationId)?'已关联本页的后继动作':'后继回执已关联，详情请核对原记录'}</small>}
      <p className="cc-action-next">{unresolved && `${ownerName ?? name(action.issuer.memberId)} 下一步：`}{next}</p>
      {message && <a href={'#message-'+message.id} onClick={onMessage?event=>{event.preventDefault();onMessage(message.id);}:undefined}>查看相关回复</a>}
      {action.attempts.length>1 && <details><summary>尝试记录（{action.attempts.length}）</summary>{action.attempts.map(attempt=><p key={attempt.id}>{new Date(attempt.startedAt).toLocaleString()} · {attempt.state==='committed'?'已保存回执':attempt.state==='rejected'?'明确未提交':'结果待核实'}{(attempt.errorDetail || responsibilityActionReason(attempt.errorCode)) && ` · ${attempt.errorDetail ?? responsibilityActionReason(attempt.errorCode)}`}</p>)}</details>}
      {!!action.dispositionHistory?.length && <details><summary>处置历史（{action.dispositionHistory.length}）</summary>{action.dispositionHistory.map((decision,index)=><p key={index}>{new Date(decision.decidedAt).toLocaleString()} · {({blocked:'已说明受阻',cancelled:'已取消安排',superseded:'已关联后继动作'})[decision.kind]}：{decision.reason}</p>)}</details>}
    </article>;
  };
  return <div className="cc-responsibility-actions">
    {pending.length>0 && <details><summary>待处理动作 · {pending.length}</summary>{pending.map(render)}</details>}
    {history.length>0 && <details><summary>已记录的动作 · {history.length}</summary>{history.map(render)}</details>}
  </div>;
}

function GroupResults({group, name}: {group:MentionGroup; name:(id:string)=>string}) {
  const results = group.results ?? [];
  const received = new Set(results.map(result => result.memberId));
  const missing = group.targets.filter(memberId => !received.has(memberId));
  const status = { collecting:'征询中', done:'已收齐', timeout:'已到截止时间', cancelled:'已取消', lost:'征询受阻' }[group.state];
  return <details className="cc-obligation-group" open={group.state === 'collecting' || undefined}>
    <summary>{group.question} · {status} · {results.length}/{group.targets.length}</summary>
    {missing.length > 0 && <p>{group.state === 'collecting' ? '等待' : '缺少'}{missing.map(name).join('、')}的答复</p>}
    {group.reason && <p>{group.reason}</p>}
    {results.map(result => <p key={result.memberId}><strong>{name(result.memberId)} · {result.status === 'failed' ? '执行失败' : '已答复'}</strong><br/>{result.content}</p>)}
    {group.state === 'collecting' && group.contract && <small>收齐后由{name(group.contract.returnTo.memberId)}继续 · 截至 {new Date(group.deadline).toLocaleString()}</small>}
  </details>;
}

/** Project the original child dispatch. A later wake or another member's run cannot prove receipt of this delegation. */
function verificationDispatch(child:Obligation, detail:ConversationDetail, name:string): {label:string; status:string; terminal?:boolean; unconfirmed?:boolean} {
  const activity = child.followupPolicy === 'atomic-followup-v1' ? '协作' : '验证';
  const unknown = {label:activity+'投递待核实', status:'未找到可核对的投递记录'};
  const source = detail.sources.find(s => s.id === child.originSourceId && s.conversationId === child.conversationId &&
    s.kind === 'a2a' && s.parentInvocationId === child.originInvocationId && s.requestedTargets.includes(child.owner.memberId));
  if (!source) return unknown;
  const delivery = detail.deliveries.find(d => d.sourceId === source.id && d.memberId === child.owner.memberId &&
    sameObligationInstance(d.roomMember,child.owner,child.conversationId));
  if (!delivery) return unknown;
  if (source.withdrawnAt || delivery.status === 'withdrawn') return {label:activity+'投递已撤回', status:'投递已撤回'};
  if (delivery.status === 'pending') return {label:'已安排 ' + name + ' '+activity+' · 等待接单', status:'已进入队列，尚未派发'};
  if (delivery.status === 'held') return {label:name + ' 的'+activity+'暂缓派发', status:'投递暂缓'};
  const consumed = detail.consumptions.find(c => c.deliveryId === delivery.id && c.sourceId === source.id &&
    c.memberId === delivery.memberId && c.responseId === delivery.responseId && c.kind === 'prompt' &&
    c.sourceRevision === source.revision && typeof c.sourceDigest === 'string' && c.sourceDigest.length > 0);
  const run = consumed && detail.invocations.find(i => i.responseId === consumed.responseId && i.memberId === delivery.memberId &&
    i.conversationId === child.conversationId && sameObligationInstance(i.roomMember,child.owner,child.conversationId));
  if (!run) return {label:activity+'派发待核实', status:'缺少对应执行的凭据，不能确认原实例接单'};
  const exit = detail.evidence.find(e => e.invocationId === run.id && e.kind === 'process_exit' && e.detail.confirmed === true);
  const contract = detail.contracts?.find(c => c.invocationId === run.id && c.id === run.contractId && c.primarySourceId === source.id &&
    c.snapshotOrigin === 'admission' && c.sourceRevision === consumed!.sourceRevision && c.sourceDigest === consumed!.sourceDigest &&
    sameObligationInstance(c.roomMember,child.owner,child.conversationId));
  const accepted = !!contract && acceptedObligationRun(run,detail);
  const acceptance = accepted ? '已确认接单' : run.acceptance === 'not_accepted' ? '已确认未接单' : '未确认接单';
  const stop = detail.evidence.find(e => e.invocationId === run.id && e.kind === 'diagnostic' &&
    e.detail.observation === 'runtime_stop_requested' && isStopReason(e.detail.reason));
  const cause = stop && isStopReason(stop.detail.reason) ? ' · 请求停止：' + stopReasons[stop.detail.reason] :
    exit?.detail.code === 143 ? ' · 终止原因未知' : '';
  const exitLabel = (exit && typeof exit.detail.code === 'number' ? ' · 退出码 ' + exit.detail.code : '') + cause;
  if (exit && !accepted) return {terminal:true, unconfirmed:true, label:name + ' 已退出，' + acceptance, status:acceptance + ' · 进程已退出' + exitLabel};
  if (run.status === 'failed' || run.status === 'cancelled' || run.status === 'interrupted')
    return {terminal:true, unconfirmed:!accepted, label:name + ' 的'+activity+'执行' + {failed:'失败',cancelled:'已取消',interrupted:'已中断'}[run.status],
      status:acceptance + (exit ? ' · 进程已退出' + exitLabel : cause)};
  if (run.status === 'succeeded') return {label:name + ' 的'+activity+'执行已结束', status:acceptance};
  if (run.status === 'cancel_requested') return {label:'正在取消 ' + name + ' 的'+activity, status:acceptance};
  if (run.acceptance === 'not_accepted') return {label:name + ' 尚未接单', status:acceptance};
  return {label:accepted ? name+' 已接单 · '+activity+'中' : '已安排 '+name+' '+activity+' · 等待接单', status:'已派发 · ' + acceptance};
}

const testResults = { passed:'通过', failed:'未通过', blocked:'受阻' };
const reportDecisions = { accept:'已验收', supplement:'要求补充', rework:'要求返工' };

function ReportContent({report}: {report: Pick<ObligationReport,'content'|'findings'>}) {
  if (!report.content && !report.findings?.length) return null;
  return <details className="cc-report-content" onKeyDown={closeDisclosure}>
    <summary>{report.content ? '报告正文' : '修改项与建议'}{report.content && !!report.findings?.length && ' · 修改项与建议'}</summary>
    {report.content && <p>{report.content}</p>}
    {!!report.findings?.length && <ul>{report.findings.map((text,index)=><li key={index}>{text}</li>)}</ul>}
  </details>;
}

function ReportRetries({child,name}: {child:OperatorObligation;name:string}) {
  const retries = child.reportRetries;
  if (!retries?.length) return null;
  return <details className="cc-report-content" onKeyDown={closeDisclosure}>
    <summary>{name} · 沿原稿重试评审（{retries.length}）</summary>
    <small>受验版本 {child.version}</small>
    {retries.map((retry,index)=><p key={retry.sourceId}>第 {index+1} 次 · {new Date(retry.startedAt).toLocaleString()} · {retry.reason}</p>)}
  </details>;
}

function ReportDraft({child,name}: {child:OperatorObligation;name:string}) {
  const draft = child.reportDraft;
  if (!draft || ['cancelled','delivered','awaiting_acceptance'].includes(child.state) || draft.version!==child.version) return null;
  return <details className="cc-report-draft" onKeyDown={closeDisclosure}>
    <summary>{name} · 未提交草稿</summary>
    <small>仅供核对，未作为报告送达或验收。受验版本 {draft.version} · {new Date(draft.savedAt).toLocaleString()}</small>
    <p>{draft.summary}</p>
    <ReportContent report={draft}/>
  </details>;
}

function TaskActivity({item,child,detail,progress,name,actions}: Pick<Props,'item'|'detail'|'progress'> & {
  child?:OperatorObligation; name:(id:string)=>string; actions:ResponsibilityActionView[];
}) {
  if (detail.conversation.id!==item.conversationId || item.state==='delivered' || item.state==='cancelled') return null;
  // Match only current sources of this delegation and these exact room instances.
  const running = detail.invocations.filter(run => {
    if (!isRunning(run) || run.conversationId!==item.conversationId) return false;
    const c = detail.contracts?.find(c=>c.id===run.contractId && c.invocationId===run.id);
    return c && [item,child].some(o=>o && c.primarySourceId===o.currentSourceId &&
      sameObligationInstance(run.roomMember,o.owner,o.conversationId) && sameObligationInstance(c.roomMember,o.owner,o.conversationId));
  });
  const action = actions.find(a=>a.state==='rejected') ?? actions[0];
  const attempt = action?.attempts.at(-1);
  const blocked = item.state==='blocked';
  const reason = (action?.state==='rejected' && (attempt?.errorDetail ?? responsibilityActionReason(attempt?.errorCode))) ||
    (blocked && item.reason);
  const owner = name(item.owner.memberId);
  const next = item.recovery?.retryUnavailable ||
    (action?.state==='unknown' ? '先核查原操作是否已提交' :
    action?.state==='rejected' ? owner+' 核对未提交的操作，决定如何继续' :
    blocked ? running.length ? owner+' 核查受阻原因' : '展开委托查看可用的处理方式' :
    item.state==='awaiting_acceptance' ? '请核对交付结果并确认验收' :
    item.state==='delivery_pending' ? '等待确认交付' :
    item.state==='delegated' && child ? (child.report ? owner+' 核对报告' : name(child.owner.memberId)+' 回报后由 '+owner+' 核对') :
    item.state==='open' ? owner+' 继续处理原任务' : undefined);
  return <span className="cc-task-activity" data-blocked={!!reason}>
    {running.length ? running.map(run=>{
      const recent=progress?.get(run.id)?.recent;
      return <span key={run.id}>当前 · {name(run.memberId)}{recent && ' · '+briefWaitText(recent.label)+' · '+timeOfDay(recent.time)}</span>;
    }) : <span>最近更新 {timeOfDay(item.updatedAt)}</span>}
    {reason && <span className="cc-task-problem">受阻原因 · {briefWaitText(reason,160)}</span>}
    {next && <span>下一步 · {next}</span>}
  </span>;
}

function ReviewedReport({child, name, detail, ended, onMessage}: {child:Obligation; name:(id:string)=>string; detail:ConversationDetail; ended:boolean; onMessage?:(id:string)=>void}) {
  const receipts = child.reportReceipts ?? [];
  const latest = receipts.at(-1);
  const continued=child.reportContinuationPolicy==='same-child-v1',round=child.reportRound ?? 1;
  const current=continued ? receipts.filter(receipt=>receipt.report.round===round).at(-1) : latest;
  const history=receipts.filter(receipt=>receipt!==current);
  const reviewer = child.returnTo ? name(child.returnTo.memberId) : '发起者';
  function entry(receipt: typeof receipts[number]) {
    const { report, decision } = receipt;
    const response = detail.invocations.find(i => i.id === report.invocationId)?.responseId;
    const message = response && detail.messages.find(m => !m.deletedAt && m.responseId === response && m.memberId === child.owner.memberId);
    const progress = reportReturnProgress(child,receipt,detail,reviewer);
    const waiting = !ended && !decision && receipt === latest && child.state === 'awaiting_acceptance' && progress.phase === 'accepted';
    return <div className="cc-obligation-report" key={receipt.reportRevision}>
      <strong>{continued && `第 ${report.round ?? '待核实'} 轮 · `}第 {receipt.reportRevision} 版报告{decision || progress.phase === 'accepted' ? '已提交' : '已保存'}</strong>
      <dl>
        <dt>报告结论</dt><dd>{testResults[report.outcome]}</dd>
        <dt>受验版本</dt><dd>{report.version}</dd>
        <dt>回程进度</dt><dd>{progress.label} · {progress.status}</dd>
        <dt>验收决定</dt><dd>{decision ? reviewer + ' · ' + reportDecisions[decision.kind] : waiting ? '等待' + reviewer + '验收' : '未记录决定'}</dd>
      </dl>
      <p>{report.summary}</p><ReportContent report={report}/>
      <VerificationDetails contract={child.verification} report={report.verification} review={decision?.verification}
        authorName={name(child.owner.memberId)} reviewerName={reviewer}
        evidenceLabels={[...(report.verification?.assessment.items??[]),...(decision?.verification?.assessment.items??[])].flatMap(item=>
          (item.evidenceRefs??[]).flatMap(reference=>{
            const index=child.verificationMaterials?.items.findIndex(m=>m.kind===reference.kind&&m.id===reference.id)??-1;
            return index<0?[]:[{reference,label:'核验材料 '+(index+1)+(reference.locator?' · 原文选段':'')}];
          }))}/>
      {decision && <p>决定依据：{decision.reason}</p>}
      <small>{report.authority === 'project_test' ? '项目测试回执' : '成员回报'}{report.evidenceIds.length > 0 && ' · ' + report.evidenceIds.length + ' 条证据'}</small>
      {message && <a href={'#message-'+message.id} onClick={onMessage ? e=>{e.preventDefault();onMessage(message.id);} : undefined}>查看成员回复</a>}
    </div>;
  }
  const submissions = savedReportSubmissions(child);
  const draft = submissions.at(-1);
  const awaitingReceipt = pendingSavedReport(child);
  const state = ended ? (continued ? child.state==='cancelled'?'协作已取消':'原任务已结束' : ['delivered','cancelled'].includes(child.state) ? labels[child.state] : '原委托已结束') : childReportProgress(child,detail,reviewer,undefined,name(child.owner.memberId)) ?? (continued && child.state==='awaiting_acceptance' ? '报告验收记录待核实' : labels[child.state]);
  const dispatch=continued && !ended && child.state==='open' ? reportRoundDispatch(child,detail,name(child.owner.memberId)) : undefined;
  const continuation=child.reportContinuations?.find(row=>row.round===round);
  return <section className={'cc-obligation-child'+(continued?' cc-report-continuation':'')} data-report-child={continued?child.id:undefined}>
    <strong>{name(child.owner.memberId)} · {state}</strong>
    {continued && <small>同一项协作 · 第 {round} 轮{!ended && ' · 原任务尚未交付'}</small>}
    {continued && continuation && <p className="cc-continuation-reason">本轮补充：{continuation.reason}</p>}
    {dispatch && <small data-report-round-dispatch={round}>{dispatch.status}</small>}
    <p>{child.acceptance}</p>
    {awaitingReceipt && <div className="cc-obligation-report"><strong>第 {awaitingReceipt.submissionRevision ?? receipts.length+1} 版报告已保存 · 尚未安排回送</strong>
      <p>{awaitingReceipt.summary}</p><ReportContent report={awaitingReceipt}/><small>{testResults[awaitingReceipt.outcome]} · 受验版本：{awaitingReceipt.version}</small></div>}
    {current && entry(current)}
    {history.length > 0 && <details className={continued?'cc-report-history':undefined}><summary>历史报告（{history.length}）{continued && ' · 原决定保留'}</summary>
      {[...history].reverse().map(entry)}</details>}
    {submissions.length > 1 && <details><summary>全部提交与更正（{submissions.length}）</summary>
      {submissions.map((report,index) => {
        const receipt = receipts.find(receipt => sameReportSubmission(report,receipt));
        return <div className="cc-obligation-report" key={report.submissionRevision ?? index}>
          <strong>{continued && `第 ${report.round ?? '待核实'} 轮 · `}第 {report.submissionRevision ?? index+1} 版 · {receipt ? '已登记回程' : report === draft ? '已保存 · 尚未安排回送' : '已保存 · 已被后续更正'}</strong>
          <p>{report.summary}</p><ReportContent report={report}/><small>{testResults[report.outcome]} · 受验版本：{report.version}</small>
          {receipt?.decision && <p>{reviewer} · {reportDecisions[receipt.decision.kind]}：{receipt.decision.reason}</p>}
        </div>;
      })}</details>}
  </section>;
}

export function ObligationReceipt({item,rows,detail,members,command,refresh,onMessage,onSupplement,supplementDisabled,drafts,progress}:Props) {
  const localDrafts=useRef<ObligationDraftStore>(new ObligationDraftStore());
  const store=drafts??localDrafts.current, draftKey=store.key(item.conversationId,item.id);
  const draft=useSyncExternalStore(listener=>store.subscribe(draftKey,listener),()=>store.read(draftKey,item.revision),()=>store.read(draftKey,item.revision));
  const {action,note,target,externalChoice,error,busy,pending,formRevision,refreshState}=draft;
  const setNote=(note:string)=>store.patch(draftKey,{note});
  const setTarget=(target:string)=>store.patch(draftKey,{target});
  const setExternalChoice=(externalChoice:string)=>store.patch(draftKey,{externalChoice});
  const setError=(error:string)=>store.patch(draftKey,{error});
  const externalTargets=item.externalOperation?.stage==='approval'?detail.sources.find(s=>s.id===item.originSourceId)?.externalScope?.targets:[];
  const chosenTarget=externalTargets?.find(t=>t.id===externalChoice)?.id || item.externalOperation?.target.id;
  const trigger = useRef<HTMLElement>(null);
  const mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  const card = useRef<HTMLDetailsElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const pendingFocusOrigin=useRef<Element|null>(null);
  const pendingFocusDisabled=useRef(false);
  const quickSignal = useRef<HTMLButtonElement>(null), quickCancel = useRef<HTMLButtonElement>(null);
  const actionOrigin = useRef<Form | undefined>(undefined);
  useEffect(()=>{
    if(pending && !busy && canRestoreObligationFocus(pendingFocusOrigin.current,document.activeElement,document.body,pendingFocusDisabled.current))
      retryButton.current?.focus({preventScroll:true});
  },[pending,busy]);
  const [clock,setClock] = useState(()=>Date.now());
  const deadline = item.state === 'waiting' && item.wait ? Date.parse(item.wait.deadline) : NaN;
  useEffect(()=>{
    if (!Number.isFinite(deadline) || deadline <= clock) return;
    const timeout = window.setTimeout(()=>setClock(Date.now()), Math.min(2_147_483_647,Math.max(0,deadline-Date.now())));
    return ()=>window.clearTimeout(timeout);
  },[deadline,clock]);
  const signalUnavailable = waitSignalUnavailable(item,Math.max(clock,Date.now()));
  const name=(id:string)=>members.find(m=>m.id===id)?.name??id;
  const children=rows.filter(o=>o.parentId===item.id && o.conversationId===item.conversationId);
  const responsibilityActions=(detail.responsibilityActions ?? []).filter(action=>action.policy==='exact-action-v1' && action.rootId===item.id && action.conversationId===item.conversationId);
  const unresolvedActions=responsibilityActions.filter(unresolvedResponsibilityAction);
  const current=[...children].reverse().find(c=>!['delivered','cancelled'].includes(c.state));
  const dispatches = new Map(children.filter(child => child.acceptBy === 'report' && !child.report)
    .map(child => [child.id, verificationDispatch(child, detail, name(child.owner.memberId))]));
  const groups = (detail.groups ?? []).filter(group => group.contract?.obligationId === item.id);
  const active = groups.find(group => group.id === item.activeGroupId && group.state === 'collecting');
  const rounds = (detail.opinionRounds ?? []).filter(round => round.obligationId === item.id);
  const openRound = rounds.find(round => ['collecting','ready'].includes(round.state));
  const waitView = waitPresentation(item,detail);
  const compactWait = item.state === 'waiting' && !!item.wait && !item.externalOperation;
  const timer = item.wait?.kind === 'timer';
  const userAcceptance = !item.parentId && item.acceptBy === 'user' && !!item.userAcceptance;
  function progressLabel() {
    if (item.state === 'delivered' || item.state === 'cancelled') return labels[item.state]+(unresolvedActions.length?` · ${unresolvedActions.length} 项动作仍待核实`:'');
    if(unresolvedActions.length)return (unresolvedActions.some(action=>action.state==='rejected'||action.disposition?.kind==='blocked')?'协作受阻':'协作动作待核实')+' · '+unresolvedActions.length+' 项动作需要处理';
    if (openRound && !['blocked','cancelled','delivered'].includes(item.state)) return opinionProgress(openRound);
    if (active) return `等待成员答复 · ${active.results?.length ?? 0}/${active.targets.length}`;
    if (item.externalOperation?.stage==='approval' && item.state==='waiting') return '等你授权 · '+item.externalOperation.target.title;
    if (item.externalOperation?.stage==='unknown') return '外部结果待核查';
    if (item.state === 'waiting' && item.wait) return (timer ? '等待约定时间' : '等待 '+briefWaitText(waitView!.target)) + ' · '+waitView!.deadlineLabel+' '+new Date(item.wait.deadline).toLocaleString();
    if (item.state === 'open' && item.wait?.resolution && item.currentSourceId === item.wait.resolution.sourceId) {
      const progress = obligationReturnProgress({sourceId:item.wait.resolution.sourceId,endpoint:item.wait.returnTo ?? item.owner,
        conversationId:item.conversationId,name:name(item.owner.memberId)},detail);
      return {event:'已登记实际结果',timer:'已到约定时间',timeout:'等待已超时'}[item.wait.resolution.kind]+' · '+progress.label;
    }
    const recent = children.at(-1);
    if (recent?.reportAcceptancePolicy === 'owner-review-v1' && ['open','delegated'].includes(item.state)) {
      const report = childReportProgress(recent,detail,name(recent.returnTo?.memberId ?? item.owner.memberId),name(item.owner.memberId),name(recent.owner.memberId));
      if (report) return report;
    }
    const retry = current?.reportRetries?.at(-1);
    if (current && retry && item.state==='delegated' && !current.report &&
      retry.sourceId===current.currentSourceId && current.currentSourceId===current.reportSourceId) {
      const source=detail.sources.find(row=>row.id===retry.sourceId && row.parentInvocationId===retry.requesterInvocationId);
      const dispatch=obligationReturnProgress({sourceId:source?.id,endpoint:current.owner,
        conversationId:current.conversationId,name:name(current.owner.memberId)},detail);
      return '沿原稿重试评审 · '+dispatch.label;
    }
    if (current && current.currentSourceId === current.originSourceId && ['delegated','blocked'].includes(item.state)) {
      const dispatch = dispatches.get(current.id);
      if (dispatch && (item.state === 'delegated' || current.state === 'blocked' && dispatch.terminal)) {
        if (!dispatch.unconfirmed) return dispatch.label;
        const owner = name(item.owner.memberId);
        const wake = item.blockedReturnSourceId && item.blockedReturnSourceId === item.currentSourceId ? obligationReturnProgress({
          sourceId:item.blockedReturnSourceId,endpoint:item.owner,conversationId:item.conversationId,name:owner},detail) : undefined;
        const replied = wake?.phase === 'accepted' && wake.run && detail.messages.some(m => m.responseId === wake.run!.responseId &&
          m.author === 'member' && m.memberId === item.owner.memberId && !m.deletedAt);
        const next = replied ? owner + ' 已回复' : wake?.label ?? '待 ' + owner + ' 处理';
        return dispatch.label + (current.followupPolicy === 'atomic-followup-v1' ? ' · 协作未完成 · ' : ' · 验证未完成 · ') + next;
      }
    }
    if (item.state === 'delegated' && current) return '等待 ' + name(current.owner.memberId) + ' 回报';
    if (item.state === 'awaiting_acceptance' && !userAcceptance) return '验收记录待核实';
    return labels[item.state];
  }
  const restore=(origin:Element|null=document.activeElement)=>{
    const form=actionOrigin.current;actionOrigin.current=undefined;
    requestAnimationFrame(()=>{
      if(!mounted.current || !canRestoreObligationFocus(origin,document.activeElement,document.body))return;
      const quick=form==='signal'?quickSignal.current:form==='cancel'?quickCancel.current:undefined;
      (quick??trigger.current)?.focus({preventScroll:true});
    });
  };
  const closeDetails=()=>{store.patch(draftKey,{open:false});restore();};
  function reset() {
    store.resetForm(draftKey); restore();
  }
  function begin(form:Form,fromQuick=false) {
    if(store.read(draftKey,item.revision).refreshState)return;
    if (fromQuick) actionOrigin.current=form;
    store.patch(draftKey,{action:form,formRevision:item.revision,error:'',note:'',target:'',open:true});
  }
  const recovery = item.recovery;
  const selectedTarget = recovery?.handoffTargets.find(e => e.instanceId === target);
  const changed = !!action && item.revision !== formRevision;
  const editable = !detail.conversation.archivedAt && !detail.conversation.deletedAt && !detail.conversation.importedFor;
  const activeItem = !['delivered','cancelled'].includes(item.state);
  const continued=item.reportContinuationPolicy==='same-child-v1';
  const originalMessage=detail.messages.find(message=>message.sourceId===item.originSourceId && message.author==='user' && !message.deletedAt);
  const prompt = action === 'signal' ? '你观察到了什么结果？' : action === 'retry' ? '要请负责人核对哪些材料？'
    : action === 'reassign' ? '告诉接手成员需要继续处理什么' : '取消后将停止跟进，可填写原因';
  async function submit(op:Operation) {
    const currentDraft=store.read(draftKey,item.revision);
    if (currentDraft.busy || currentDraft.refreshState || (changed && !pending)) return;
    if (op === 'signal' && !pending) {
      const unavailable = waitSignalUnavailable(item,Date.now());
      if (unavailable) { setError(unavailable); return; }
    }
    const fields:Record<string,unknown> = {requestId:crypto.randomUUID(),expectedRevision:action ? formRevision : item.revision};
    if (op === 'approve-external') Object.assign(fields,{operationId:item.externalOperation?.id,targetId:chosenTarget});
    if (op === 'signal') Object.assign(fields,{condition:item.wait?.condition,waitId:item.wait?.id,summary:note.trim()});
    else if (note.trim()) fields.reason = note.trim();
    if (op === 'reassign' && selectedTarget) Object.assign(fields,selectedTarget,{taskRevision:recovery?.taskRevision});
    const request = pending ?? {op,fields};
    const focusOrigin=document.activeElement;
    pendingFocusOrigin.current=focusOrigin;
    pendingFocusDisabled.current=focusOrigin===retryButton.current;
    if(!store.start(draftKey,request))return;
    try {
      await command('/api/conversations/'+item.conversationId+'/obligations/'+item.id+'/'+request.op,request.fields);
    } catch(e) {
      const status = (e as {status?:number}).status;
      // Only a missing command receipt may require replay of the exact original command.
      store.finish(draftKey,request,{message:(e as Error).message,retryable:!(status && status >= 400 && status < 500 && status !== 408)});
      await refresh().catch(()=>{});
      return;
    }
    // A successful command is settled even when reading the updated view subsequently fails.
    if(!store.finish(draftKey,request))return;
    if(mounted.current)restore(focusOrigin);
    try {await refresh();store.finishRefresh(draftKey,request,false);}
    catch {store.finishRefresh(draftKey,request,true);}
  }
  async function refreshProgress() {
    const focusOrigin=document.activeElement;
    // Enter on a button can lose focus when this action disables it, even though it stays mounted.
    const disabledByThisAction=focusOrigin===refreshButton.current;
    const request=store.retryRefresh(draftKey);if(!request)return;
    try {await refresh();if(store.finishRefresh(draftKey,request,false)&&mounted.current)restore(focusOrigin);}
    catch {
      if(store.finishRefresh(draftKey,request,true)&&mounted.current)requestAnimationFrame(()=>{
        if(mounted.current && canRestoreObligationFocus(focusOrigin,document.activeElement,document.body,disabledByThisAction))
          refreshButton.current?.focus({preventScroll:true});
      });
    }
  }
  return <div className={'cc-obligation-container'+(continued?' cc-obligation-continuation':'')} data-obligation-id={item.id}><details className="cc-obligation" ref={card} open={draft.open} onToggle={event=>store.patch(draftKey,{open:event.currentTarget.open})} onKeyDown={e=>{
    if (e.key==='Escape' && !action && !busy && !pending && card.current?.open) {e.preventDefault();e.stopPropagation();closeDetails();}
  }}><summary ref={trigger}><strong>{name(item.owner.memberId)} 负责</strong><span> · {progressLabel()}</span>
    {(!compactWait || unresolvedActions.length>0) && <TaskActivity item={item} child={current} detail={detail} progress={progress} name={name} actions={unresolvedActions}/>}
    {compactWait && <span className="cc-wait-summary">
      {item.wait!.plan && <span className="cc-wait-current" title={item.wait!.plan.currentStatus}>{briefWaitText(item.wait!.plan.currentStatus)} · 尚未交付</span>}
      <span>{waitView!.trigger}{waitView!.channel === 'manual' && ` · 材料更新后通知 ${name(item.owner.memberId)} 核查`}</span>
    </span>}{continued && !compactWait && <span className="cc-continuation-summary">{activeItem?'原任务尚未交付，报告由负责人核查。':item.state==='cancelled'?'已保存的报告和决定仍可查看。':'最终结果见交付答复。'}</span>}</summary>
    <div className="cc-obligation-body"><p>{item.goal}</p><small>交付条件：{item.acceptance}</small>
      {item.externalOperation && <div className="cc-obligation-child"><strong>{item.externalOperation.target.title}</strong>
        <p>{{approval:'等待你确认，授权范围为本对象的一次写入。',approved:'已授权一次写入。',unknown:'尚未取得外部回执。核查将读取原记录。',recorded:'已取得外部回执。'}[item.externalOperation.stage]}</p>
        <small>原操作编号：{item.externalOperation.id}</small>{item.externalOperation.receipt&&<small>回执：{item.externalOperation.receipt}</small>}</div>}
      {userAcceptance&&<small>你在原消息中要求：「{item.userAcceptance!.quote}」</small>}
      {groups.map(group => <GroupResults key={group.id} group={group} name={name} />)}
      {detail.versionPackages?.filter(bundle => bundle.obligationId === item.id).map(bundle => <VersionPackageReceipt key={bundle.id} bundle={bundle} conversationId={detail.conversation.id} command={command} refresh={refresh} />)}
      {rounds.map(round => <OpinionRoundReceipt key={round.id} round={round} name={name} onMessage={onMessage} />)}
      <ResponsibilityActionList actions={responsibilityActions} detail={detail} members={members} onMessage={onMessage} ownerName={name(item.owner.memberId)}/>
      {children.map(child => <ReportRetries key={child.id} child={child} name={name(child.owner.memberId)}/>)}
      {detail.conversation.id===item.conversationId && item.state!=='cancelled' && children.map(child =>
        <ReportDraft key={child.id} child={child} name={name(child.owner.memberId)}/>)}
      {children.map(child => child.reportAcceptancePolicy === 'owner-review-v1' && (child.report || child.reportReceipts?.length)
        ? <ReviewedReport key={child.id} child={child} name={name} detail={detail} ended={['delivered','cancelled'].includes(item.state)} onMessage={continued?onMessage:undefined} />
        : <div className="cc-obligation-child" key={child.id}><strong>{name(child.owner.memberId)} · {child.report?testResults[child.report.outcome]:labels[child.state]}</strong>
        <p>{child.report?.summary??child.acceptance}</p>{child.report && <ReportContent report={child.report}/>}{child.version&&<small title={child.version}>受验版本：{child.version}</small>}
        {dispatches.has(child.id) && <small>首次投递与接单 · {dispatches.get(child.id)?.status}</small>}
        {child.report && <small>{child.report.authority==='project_test'?'项目测试回执':'成员回报'}{child.report.evidenceIds.length?' · '+child.report.evidenceIds.length+' 条证据':''}</small>}
        {child.report?.invocationId && <a href={'#message-'+(detail.messages.find(m=>m.responseId===detail.invocations.find(i=>i.id===child.report?.invocationId)?.responseId)?.id??'')}
          hidden={!detail.messages.some(m=>m.responseId&&m.responseId===detail.invocations.find(i=>i.id===child.report?.invocationId)?.responseId)}>查看成员回复</a>}</div>)}
      {item.wait && <section className="cc-wait-detail" aria-label="等待记录">
        <small>以下为登记等待时的记录，不代表最新材料状态。{item.delivery?.messageId && '最新结论请查看最终答复。'}</small>
        <dl><dt>等待事项</dt><dd>{waitView!.target}</dd>
          <dt>触发方式</dt><dd>{waitView!.trigger}{waitView!.channel === 'manual' && '；平台不会自动监测相关文件或外部材料。'}</dd>
          {item.wait.plan && <><dt>登记时结果</dt><dd>{item.wait.plan.currentStatus}</dd></>}
          <dt>接回计划</dt><dd>{item.wait.plan ? `${name(item.owner.memberId)}：${item.wait.plan.resumeAction}` : '此记录未单独保存接回后安排。'}</dd>
          <dt>{waitView!.deadlineLabel}</dt><dd>{new Date(item.wait.deadline).toLocaleString()}</dd>
          <dt>时间依据</dt><dd>{item.wait.plan?.deadlineReason ?? '此记录未保存期限依据。'}</dd></dl>
        {waitView!.observation && <small>{waitView!.observation}</small>}
        {item.wait.signal && <div className="cc-wait-observation"><small>结果来源：{item.wait.signal.origin === 'user_observation' ? '用户补充' : item.wait.signal.origin === 'platform_ci' ? '平台观测' : '此记录未保存来源'} · {new Date(item.wait.signal.receivedAt).toLocaleString()}</small>
          <blockquote>{item.wait.signal.summary}</blockquote><small>观察结果供负责人核查，不代表整项任务已通过。</small></div>}
        {item.wait.resolution && <small>{item.state === 'delivered' ? '本次跟进已交付，结论见最终答复。' : item.state === 'cancelled' ? '本次跟进已取消；保留此前的观察和接回记录。' : item.state === 'awaiting_acceptance' ? '负责人已提交结果，等待你验收。' : item.state === 'delivery_pending' ? '负责人已提交结果，正在确认交付。' : ({event:'已登记实际结果；由负责人继续核查。',timer:'已到约定时间；由负责人继续处理。',timeout:'等待已超时；尚未确认条件满足，由负责人决定下一步。'})[item.wait.resolution.kind]}</small>}
      </section>}
      {item.state==='waiting' && item.wait && signalUnavailable && <small role="status">{signalUnavailable}</small>}
      {item.reason&&<p>{item.reason}</p>}{item.delivery?.messageId&&<a href={'#message-'+item.delivery.messageId} onClick={continued&&onMessage?e=>{e.preventDefault();onMessage(item.delivery!.messageId!);}:undefined}>查看最终答复</a>}
      {editable && !refreshState && (activeItem || pending || action) && <div className="cc-obligation-actions">
        {pending ? <><p>{busy?'正在提交，请稍候。':'尚未收到操作回执。重试将核对同一次操作。'}</p>
          <button ref={retryButton} disabled={busy} onClick={()=>void submit(pending.op)}>重试上次操作</button></> :
          !action ? <>
            {item.state==='waiting' && item.externalOperation?.stage==='approval' && externalTargets && externalTargets.length>1 &&
              <label>本次授权对象<select value={chosenTarget} disabled={busy} onChange={e=>setExternalChoice(e.target.value)}>
                {externalTargets.map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></label>}
            {item.state==='waiting' && item.externalOperation?.stage==='approval' && <button disabled={busy} onClick={()=>void submit('approve-external')}>授权此次操作</button>}
            {item.state==='blocked' && recovery?.retryUnavailable && <small>{recovery.retryUnavailable}</small>}
            {item.state==='blocked' && recovery && !recovery.retryUnavailable && <>
              <button disabled={busy} onClick={()=>void submit('retry')}>{item.externalOperation?.stage==='unknown'?'查询原操作':'请负责人复核'}</button>
              <button disabled={busy} onClick={()=>begin('retry')}>补充材料并复核…</button></>}
            {!!recovery?.handoffTargets.length && <button disabled={busy} onClick={()=>begin('reassign')}>改派负责人…</button>}
            {item.state==='awaiting_acceptance' && userAcceptance && <button disabled={busy} onClick={()=>void submit('accept')}>确认验收</button>}
            {!compactWait&&!signalUnavailable&&<button disabled={busy} onClick={()=>begin('signal')}>补充实际结果</button>}
            {!compactWait&&activeItem && <button disabled={busy} onClick={()=>begin('cancel')}>取消跟进…</button>}</> : null}
        {action && <form onSubmit={e=>{e.preventDefault();if (!pending) void submit(action);}} onKeyDown={e=>{
          if (e.key==='Escape' && !busy && !pending) {e.preventDefault();reset();}
        }}>
          {action==='reassign' && <label>接手成员<select autoFocus disabled={busy||!!pending} value={target} onChange={e=>setTarget(e.target.value)} required>
            <option value="">选择一位房间成员</option>
            {recovery?.handoffTargets.map(m=><option key={m.instanceId} value={m.instanceId}>{name(m.memberId)}</option>)}</select></label>}
          {action==='signal' && <div className="cc-wait-signal-help"><p>材料更新后，将观察结果通知 {name(item.owner.memberId)} 核查。请说明结果与材料出处。</p>
            {item.wait?.plan && <p>恢复后：{item.wait.plan.resumeAction}</p>}
            <small>提交观察不代表条件或任务已通过，负责人会核对实际材料。</small></div>}
          <label>{prompt}<textarea autoFocus={action!=='reassign'&&!pending} readOnly={busy||!!pending} value={note} maxLength={action==='signal'?2000:1000}
            onChange={e=>setNote(e.target.value)} required={action!=='cancel'}/></label>
          {(action==='retry'||action==='reassign') && <small>说明将提供给接手的成员，并保存在本次公开委托中。</small>}
          {changed && !pending && <p role="status">委托已更新，请返回核对最新进度。</p>}
          {!pending && <><button disabled={busy||changed||(action==='signal'&&!!signalUnavailable)||(action!=='cancel'&&!note.trim())||(action==='reassign'&&!selectedTarget)}>
            {{signal:'提交观察结果',cancel:'确认取消',retry:'提交材料并复核',reassign:'确认改派'}[action]}</button>
            <button type="button" disabled={busy} onClick={reset}>返回</button></>}
        </form>}
      </div>}
      {error&&<p role="alert">{error}</p>}
      <button type="button" className="cc-obligation-close" onClick={closeDetails}>收起详情</button>
    </div></details>
    {continued && editable && activeItem && originalMessage && onSupplement && <div className="cc-continuation-actions">
      <button type="button" data-obligation-supplement={item.id} disabled={supplementDisabled} onClick={event=>onSupplement({
        conversationId:item.conversationId,rootId:item.id,owner:{...item.owner},ownerName:name(item.owner.memberId),replyTo:originalMessage.id
      },event.currentTarget)}>补充信息</button><small>由 {name(item.owner.memberId)} 判断下一步</small>
    </div>}
    {refreshState && <div className="cc-wait-refresh" role="status">
      <span>{refreshState==='loading'?'操作已记录，正在刷新进度…':'操作已记录，页面刷新失败。'}</span>
      <button ref={refreshButton} disabled={refreshState==='loading'} onClick={()=>void refreshProgress()}>刷新进度</button>
    </div>}
    {compactWait && editable && !refreshState && !action && !pending && <div className="cc-wait-actions">
      {!signalUnavailable && <button ref={quickSignal} disabled={busy} onClick={()=>begin('signal',true)}>补充实际结果</button>}
      <button ref={quickCancel} disabled={busy} onClick={()=>begin('cancel',true)}>取消跟进…</button>
    </div>}
  </div>;
}
