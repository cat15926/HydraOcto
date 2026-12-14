import type { CollaborationInvocation, ConversationDetail, RoomMemberInstance } from '../shared/collaboration';
import type { Obligation, ObligationEndpoint, ObligationReport, ObligationReportReceipt } from '../shared/obligations';

/** Reviewed public codes only; never render an exception, opaque code or provider payload. */
export function responsibilityActionReason(code:unknown):string | undefined {
  const reasons:Record<string,string>={
    action_unavailable:'当前成员无法处理这项动作，需要核对原责任与操作记录。',
    action_unknown:'尚未确认原动作是否已经提交，需要先核查原回执。',
    action_disposed:'原动作已有提交回执或固定处置，不能覆盖旧记录。',
    action_replacement_invalid:'尚未关联符合原责任、目标和版本的已提交后继动作。',
    action_not_rejected:'还不能确认原动作未提交，不能取消或替代这项安排。',
    action_attention_required:'仍有其他未处理的责任动作，需要逐项核对。',
    action_invalid:'本次操作信息不完整或与原记录不符，需要负责人核对。',
    action_rejected:'同一次调用已有明确拒绝记录，需要先处理原动作。',
    report_continuation_unavailable:'当前责任或报告状态不允许继续补充，需要核对最新进度。',
    report_continuation_not_accepted:'最新报告尚未接受，应先沿原报告补充或返工。',
    report_continuation_conflict:'仍有在途安排，或原执行尚未确认释放，暂不能再次续办。',
    report_continuation_limit:'已达到本项任务的四次报告续办上限，需要负责人说明剩余问题。',
    report_continuation_changed:'核对期间责任、报告或来源发生变化，本次没有续办。',
    report_continuation_snapshot_changed:'当前项目无法确认为原报告的版本，不能用新版文件补证旧版报告。',
    report_unavailable:'当前成员无权处理这份报告，或报告与本次委托不匹配。',
    report_review_unavailable:'当前责任或报告验收权限已变化。',
    report_already_decided:'这版报告已有验收决定，旧决定不能再次改写。',
    report_revision_stale:'所指报告版次不是当前送达的版次。',
    report_not_pending:'当前没有已送达且尚待决定的报告。',
    project_review_unavailable:'当前执行没有新建项目评审的权限，应先核对原报告的可用安排。',
    project_review_required:'项目复验需要沿原项目评审权限进行，不能改用普通协作。',
    project_review_authority_changed:'原评审来源、成员或授权已变化，当前不能沿原报告补充。',
    report_subject_not_passed:'受验对象尚未通过原任务的检查；接受负报告不代表可以交付原目标。',
  };
  return typeof code==='string' && Object.hasOwn(reasons,code) ? reasons[code] : undefined;
}

/** Mirrors signal/applySignal admission without turning platform-owned observations into user input. */
export function waitSignalUnavailable(item:Obligation, now:number):string | undefined {
  if (item.state !== 'waiting' || !item.wait) return '这项等待已更新，请查看最新进度。';
  const deadline = Date.parse(item.wait.deadline);
  if (!Number.isFinite(deadline)) return '等待期限待核实，请等待平台确认。';
  if (deadline <= now) return '已到截止时间，等待平台处理。';
  if (item.wait.kind === 'timer') return '等待约定时间，由平台接回。';
  if (item.wait.condition.startsWith('package:')) return '等待平台确认资料版本。';
  // Keep in sync with server/collaboration/obligation-ci.ts referencesCi.
  if (item.wait.condition.startsWith('ci:') || /ci:[a-zA-Z0-9_-]+:[a-fA-F0-9]{40,64}/.test(item.wait.condition))
    return '等待平台核对 CI 运行结果。';
  return undefined;
}

/** Human-facing wait facts; an opaque handle is never a friendly title or proof of completion. */
export function waitPresentation(item:Obligation, detail:ConversationDetail) {
  const wait = item.wait;
  if (!wait) return undefined;
  const ci = wait.condition.startsWith('ci:') || /ci:[a-zA-Z0-9_-]+:[a-fA-F0-9]{40,64}/.test(wait.condition);
  const channel = wait.kind === 'timer' ? 'timer' : ci ? 'ci' : wait.condition.startsWith('package:') ? 'package' : 'manual';
  let target = wait.condition, observation:string | undefined, verifiedCi = false;
  if (channel === 'ci') {
    const match = /^ci:([a-zA-Z0-9_-]+):([a-f0-9]{40,64})$/.exec(wait.condition);
    const interaction = match && detail.interactions?.find(row => {
      if (row.id !== match[1] || row.conversationId !== item.conversationId || row.memberId !== item.owner.memberId ||
          row.transport !== 'project-git' || row.gitDelivery?.commit !== match[2] || !row.gitDelivery.pull ||
          row.state !== 'answered' || row.cancelledByUser) return false;
      const run = detail.invocations.find(run => run.id === row.invocationId && run.conversationId === item.conversationId &&
        sameObligationInstance(run.roomMember,item.owner,item.conversationId));
      const contract = run && detail.contracts?.find(contract => contract.id === run.contractId && contract.invocationId === run.id);
      const grant = detail.conversation.workspaceGrant;
      return !!run && !!contract?.gitDelivery && !contract.visibility && !!grant &&
        contract.workspaceGrant?.revision === grant.revision && run.cancelRevision === row.cancelRevision;
    });
    verifiedCi = !!interaction;
    const status = interaction && interaction.pullStatus?.commit === match![2] ? interaction.pullStatus : undefined;
    target = status?.number ? `PR #${status.number} 的 CI · 提交 ${match![2].slice(0,8)}` : '指定提交的 CI';
    if (status) observation = '最近观测：'+({waiting:'等待启动',pending:'运行中',passed:'通过',failed:'失败',unavailable:'暂不可用',
      superseded:'提交已更新',closed:'PR 已关闭',stopped:'已停止'}[status.state]);
  } else if (channel === 'package') target = '约定资料版本';
  return {channel, target, observation, trigger:{manual:'需要补充实际结果',ci:verifiedCi ? '平台自动核对 CI' : 'CI 等待记录待核实',package:'平台自动核对资料版本',timer:'约定时间由平台接回'}[channel],
    deadlineLabel:wait.plan?.deadlineBasis === 'user_deadline' ? '用户指定截止' : wait.plan?.deadlineBasis === 'member_checkpoint' ? '成员安排复查' : '截至'};
}

export type ReturnProgress = {
  phase: 'unknown' | 'queued' | 'held' | 'withdrawn' | 'dispatched' | 'accepted' | 'stopped';
  label: string;
  status: string;
  run?: CollaborationInvocation;
};

/** Template identity is insufficient: a retired instance or another room must not prove receipt. */
export function sameObligationInstance(instance:RoomMemberInstance | undefined, endpoint:ObligationEndpoint, conversationId:string) {
  return !!instance && instance.id === endpoint.instanceId && instance.generation === endpoint.generation &&
    instance.memberId === endpoint.memberId && instance.conversationId === conversationId;
}

export function acceptedObligationRun(run:CollaborationInvocation, detail:ConversationDetail) {
  return run.acceptance === 'accepted' && detail.evidence.some(e => e.invocationId === run.id && e.kind === 'accepted');
}

/** Read existing receipts only; this projection never schedules work or upgrades missing legacy evidence. */
export function obligationReturnProgress(input:{sourceId?:string; deliveryId?:string; sourceRevision?:number; sourceDigest?:string;
  requireFrozenReceipt?:boolean; endpoint?:ObligationEndpoint; conversationId:string; name:string}, detail:ConversationDetail):ReturnProgress {
  const {name, endpoint, conversationId} = input;
  const unknown = (status:string):ReturnProgress => ({phase:'unknown',label:'接回记录待核实',status});
  if (!endpoint || !input.sourceId) return unknown('缺少原接收成员或回程来源记录');
  if (input.requireFrozenReceipt && (!input.deliveryId || input.sourceRevision === undefined || !input.sourceDigest))
    return unknown('旧记录缺少冻结的回程投递或版本依据，不能确认原实例已接单');
  const source = detail.sources.find(s => s.id === input.sourceId && s.kind === 'job_result' && s.conversationId === conversationId &&
    s.requestedTargets.length === 1 && s.requestedTargets[0] === endpoint.memberId &&
    (input.sourceRevision === undefined || s.revision === input.sourceRevision));
  if (!source) return unknown('未找到对应版本的回程来源');
  if (source.withdrawnAt) return {phase:'withdrawn',label:'接回已撤回',status:'原回程来源已撤回'};
  const delivery = detail.deliveries.find(d => d.sourceId === source.id && (!input.deliveryId || d.id === input.deliveryId) &&
    d.memberId === endpoint.memberId && sameObligationInstance(d.roomMember,endpoint,conversationId));
  if (!delivery) return unknown('缺少投递到原接收实例的准确记录');
  if (delivery.status === 'withdrawn') return {phase:'withdrawn',label:'接回已撤回',status:'原回程投递已撤回'};
  if (delivery.status === 'held') return {phase:'held',label:name+' 的接回暂缓',status:delivery.holdReason ?? '原回程投递暂缓'};
  if (delivery.status === 'pending') return {phase:'queued',label:'已安排 '+name+' 接回 · 等待接单',status:'原回程已入队，尚未派发'};
  if (!delivery.responseId) return unknown('投递缺少对应响应编号');
  const consumed = detail.consumptions.find(c => c.deliveryId === delivery.id && c.sourceId === source.id &&
    c.memberId === endpoint.memberId && c.responseId === delivery.responseId && c.kind === 'prompt' &&
    c.sourceRevision === source.revision && typeof c.sourceDigest === 'string' && c.sourceDigest.length > 0 &&
    (input.sourceRevision === undefined || c.sourceRevision === input.sourceRevision) &&
    (input.sourceDigest === undefined || c.sourceDigest === input.sourceDigest));
  const run = consumed && detail.invocations.find(i => i.responseId === consumed.responseId && i.conversationId === conversationId &&
    i.memberId === endpoint.memberId && sameObligationInstance(i.roomMember,endpoint,conversationId));
  if (!run) return unknown('缺少同一回程版本的消费、执行或原实例依据');
  // A tool read or append may reuse a response whose initial input was accepted earlier.
  // Only the admitted primary prompt contract proves this return was part of that acceptance.
  const contract = detail.contracts?.find(c => c.invocationId === run.id && c.id === run.contractId &&
    c.primarySourceId === source.id && c.snapshotOrigin === 'admission' &&
    c.sourceRevision === consumed!.sourceRevision && c.sourceDigest === consumed!.sourceDigest &&
    sameObligationInstance(c.roomMember,endpoint,conversationId));
  if (!contract) return unknown('缺少这份回程作为本轮主输入的冻结契约，不能借用其他输入的接单证据');
  const accepted = acceptedObligationRun(run,detail);
  const exited = detail.evidence.some(e => e.invocationId === run.id && (e.kind === 'process_exit' || e.kind === 'transport_settled') && e.detail.confirmed === true);
  const stopped = ['failed','interrupted','cancelled'].includes(run.status) || (exited && !accepted);
  if (stopped) return {phase:'stopped',label:name+' 的接回执行已结束',status:(accepted?'原实例已确认接单':'原实例接单未确认')+' · 尚无验收决定',run};
  if (!accepted) return {phase:'dispatched',label:'已安排 '+name+' 接回 · 等待确认接单',
    status:run.acceptance === 'not_accepted' ? '原实例已确认未接单' : '已派发；缺少原实例的承载接受证据',run};
  return {phase:'accepted',label:name+' 已接回',status:'原实例承载已确认接单',run};
}

export function reportReturnProgress(child:Obligation, receipt:ObligationReportReceipt, detail:ConversationDetail, reviewer:string) {
  return obligationReturnProgress({sourceId:receipt.returnSourceId,deliveryId:receipt.returnDeliveryId,
    sourceRevision:receipt.returnSourceRevision,sourceDigest:receipt.returnSourceDigest,requireFrozenReceipt:true,
    endpoint:child.returnTo,conversationId:child.conversationId,name:reviewer},detail);
}

export function sameReportSubmission(report:ObligationReport, receipt:ObligationReportReceipt) {
  return (report.submissionRevision === undefined || report.submissionRevision === receipt.reportRevision) &&
    report.round === receipt.report.round && report.content === receipt.report.content &&
    JSON.stringify(report.findings) === JSON.stringify(receipt.report.findings) &&
    report.invocationId === receipt.report.invocationId && report.version === receipt.report.version &&
    report.outcome === receipt.report.outcome && report.summary === receipt.report.summary && report.authority === receipt.report.authority &&
    JSON.stringify(report.evidenceIds) === JSON.stringify(receipt.report.evidenceIds);
}

export function savedReportSubmissions(child:Obligation) {
  const reports = [...(child.reportSubmissions ?? [])];
  if (child.report && !reports.some(report => report === child.report ||
      report.invocationId === child.report!.invocationId && report.submissionRevision === child.report!.submissionRevision &&
      report.summary === child.report!.summary && report.outcome === child.report!.outcome &&
      report.content === child.report!.content && JSON.stringify(report.findings) === JSON.stringify(child.report!.findings))) reports.push(child.report);
  return reports;
}

export function pendingSavedReport(child:Obligation) {
  const report = savedReportSubmissions(child).at(-1), latest = child.reportReceipts?.at(-1);
  if(child.reportContinuationPolicy==='same-child-v1' && report?.round!==(child.reportRound ?? 1))return;
  return report && child.state !== 'delivered' && (report.submissionRevision === undefined || report.submissionRevision > (latest?.reportRevision ?? 0)) &&
    !(child.reportReceipts ?? []).some(receipt => sameReportSubmission(report,receipt)) ? report : undefined;
}

/** A new round is its own delivery. An accepted first round cannot stand in for it. */
export function reportRoundDispatch(child:Obligation, detail:ConversationDetail, memberName:string):ReturnProgress | undefined {
  if (child.reportContinuationPolicy !== 'same-child-v1' || (child.reportRound ?? 1) < 2) return;
  const round=child.reportRound!, continuation=child.reportContinuations?.find(row=>row.round===round);
  const unknown:ReturnProgress={phase:'unknown',label:`第 ${round} 轮补充待核实`,status:'缺少本轮准确来源或投递依据，不能借用旧轮接单记录'};
  if (!continuation || !child.reportSourceId) return unknown;
  const source=detail.sources.find(row=>row.id===child.reportSourceId && row.conversationId===child.conversationId);
  const latest=child.reportReceipts?.at(-1);
  // Pre-accept supplement/rework may create a further delivery within this round.
  const requester=source?.id===continuation.sourceId ? continuation.requesterInvocationId :
    latest?.report.round===round && latest.decision && latest.decision.kind!=='accept' ? latest.decision.invocationId : undefined;
  if (!source || !requester || source.kind!=='job_result' || source.parentInvocationId!==requester ||
      source.reportContinuationPolicy!=='same-child-v1') return unknown;
  const progress=obligationReturnProgress({sourceId:source.id,endpoint:child.owner,
    conversationId:child.conversationId,name:memberName},detail);
  if(progress.run?.status==='succeeded')return {...progress,label:`第 ${round} 轮执行已结束 · 等待报告登记`};
  const labels:Record<ReturnProgress['phase'],string>={unknown:`第 ${round} 轮补充待核实`,queued:`第 ${round} 轮补充已安排 · 等待 ${memberName} 接单`,
    held:`第 ${round} 轮补充暂缓派发`,withdrawn:`第 ${round} 轮补充已撤回`,dispatched:`第 ${round} 轮补充已派发 · 等待确认接单`,
    accepted:`${memberName} 已接单 · 第 ${round} 轮补充中`,stopped:`第 ${round} 轮补充执行已结束 · 尚未完成回报`};
  return {...progress,label:labels[progress.phase],status:progress.status.replace('尚无验收决定','尚无本轮回报')};
}

export function childReportProgress(child:Obligation, detail:ConversationDetail, reviewer:string, currentOwnerName?:string, reporterName=child.owner.memberId):string | undefined {
  const latest = child.reportReceipts?.at(-1);
  if (child.reportContinuationPolicy==='same-child-v1') {
    const round=child.reportRound ?? 1;
    if(child.state==='cancelled')return `第 ${round} 轮协作已取消`;
    if (round>1 && latest?.report.round!==round && !pendingSavedReport(child)) {
      const dispatch=reportRoundDispatch(child,detail,reporterName);
      return (round===2?'初查已接受':'此前报告已接受')+' · '+(dispatch?.label ?? `第 ${round} 轮补充待核实`);
    }
    if (latest?.report.round===round && latest.decision?.kind==='accept')
      return `${round===1?'初查报告':`第 ${round} 轮报告`}已接受 · ${currentOwnerName ?? reviewer} 继续处理原任务`;
  }
  const reportLabel=child.reportContinuationPolicy==='same-child-v1' && (child.reportRound ?? 1)>1 ? `第 ${child.reportRound} 轮报告` : '报告';
  if (pendingSavedReport(child)) return reportLabel+'已保存 · 等待 '+reviewer+' 接回';
  if (!latest) return undefined;
  if (latest.decision) {
    if (latest.decision.kind === 'accept') return currentOwnerName
      ? '报告已验收 · '+currentOwnerName+' 继续处理原目标' : '报告已由 '+reviewer+' 验收';
    return reviewer + (latest.decision.kind === 'supplement' ? ' 要求补充' : ' 要求返工');
  }
  const progress = reportReturnProgress(child,latest,detail,reviewer);
  if (progress.phase === 'accepted') return reportLabel+'已提交 · 等待 '+reviewer+' 验收';
  if (progress.phase === 'queued') return reportLabel+'已保存 · 等待 '+reviewer+' 接回';
  return reportLabel+'已保存 · '+progress.label;
}
