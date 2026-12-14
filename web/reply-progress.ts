import type { AcceptanceEvidence, CollaborationInvocation, ConversationDetail } from '../shared/collaboration';
import { isStopReason, stopReasons } from '../shared/execution-diagnostics';
import { responsibilityActionLabels } from '../shared/responsibility-actions';
import { executionInputEvidenceLabel } from './execution-input-evidence';

const tools: Record<string, string> = {
  ...responsibilityActionLabels, work_progress:'汇报进展',
  Read:'读取文件', workspace_read:'读取文件', workspace_list:'浏览目录', Write:'写入文件', Edit:'修改文件',
  fileChange:'修改文件', commandExecution:'运行命令', Bash:'运行命令', Glob:'查找文件', Grep:'搜索文件',
  obligation_list:'核对任务进度', obligation_open:'登记任务', obligation_action_inspect:'核查协作回执',
  obligation_action_decide:'处理未完成的协作', obligation_external_request:'申请外部操作',
  obligation_external_execute:'执行外部操作', obligation_external_lookup:'核对外部结果',
  task_list:'查看任务', task_create:'创建任务', task_update:'更新任务', task_handoff:'移交任务', task_handoff_decide:'确认任务交接',
  conversation_pending:'检查待处理消息', conversation_read:'读取消息', multi_mention:'征询成员意见',
  cross_routes:'查看跨会话授权', cross_send:'转交获准材料', action_list:'查看行动', action_create:'登记行动',
  action_candidate:'提交候选结果', action_return:'回报行动结果', action_wait:'登记等待条件',
  memory_read:'查阅记忆', memory_propose:'提议保存记忆', material_search:'检索资料', user_question:'向你提问',
  artifact_list:'查看产物', artifact_read:'读取产物', artifact_propose:'提交产物草案',
  review_request:'邀请评审', review_submit:'提交评审', project_work_propose:'申请项目授权',
  project_review_read:'读取评审文件', project_review_list:'查看评审目录', project_review_test:'运行评审测试',
  project_service_start:'启动项目服务', project_npm_test:'运行项目测试', project_export_request:'申请导出文件',
  project_browser_check:'检查项目页面', project_environment_check:'检查项目环境', project_mcp_search:'查询资料源',
  project_git_deliver:'提交项目改动', project_web_read:'阅读网页', project_web_search:'搜索网页',
  opinion_open:'发起征询', opinion_lock:'锁定意见', opinion_read:'读取意见', opinion_resolve:'汇总意见', opinion_submit:'提交意见',
};
export function toolLabel(name: unknown) {
  return typeof name === 'string' && Object.hasOwn(tools, name) ? tools[name] : '工具调用';
}

export function isRunning(run: CollaborationInvocation) {
  return ['prepared','running','cancel_requested'].includes(run.status);
}

/** The room timeline must never republish protected previews or unpublished replacements. */
export function progressScope(detail: ConversationDetail, run: CollaborationInvocation) {
  if (run.conversationId !== detail.conversation.id) return;
  const contract = detail.contracts?.find(c => c.id === run.contractId && c.invocationId === run.id);
  if (!contract || contract.roomRuleTurn || contract.memberContext?.mode === 'private' ||
    contract.memberContext?.publicStatement || contract.memberContext?.statementSourceId || contract.memberContext?.factors?.length) return;
  const response = detail.responses.find(r => r.id === run.responseId && r.invocationId === run.id && r.conversationId === run.conversationId);
  const hidden = contract.itemEvidenceField || response?.carrierContentDigest ||
    detail.obligations?.some(o => o.delivery?.invocationId === run.id && o.delivery.publication === 'exact');
  const source = detail.sources.find(s => s.id === contract.primarySourceId && s.conversationId === run.conversationId);
  const related = detail.messages.filter(m => m.responseId === run.responseId || !!source && m.sourceId === source.id);
  if (!source || !response || source.withdrawnAt || related.some(m=>m.deletedAt)) return;
  const restricted = contract.visibility || source.visibility || source.crossRef || source.actionRef ||
    source.excerptRefs?.length || related.some(m => m.visibility || m.excerptRefs?.length);
  return {
    // Existing operator-only private live replies remain in their original message.
    preview: !hidden && isRunning(run),
    stages: !hidden && !restricted,
    published: response?.content,
    publicDiagnostics: !restricted,
  };
}

export type ActivityStep = {
  key: string;
  kind: 'tool' | 'summary' | 'text' | 'stage' | 'warning' | 'failure';
  label: string;
  state?: string;
  body?: string;
  time: string;
  next?: string;
};
type Activity = { label: string; time: string; next?: string; attention?: boolean };
export type ReplyProgress = { rows: ActivityStep[]; recent: Activity; lastProgress?: string; preview: string };

function toolStep(e: AcceptanceEvidence, key: string, active: boolean, old?: ActivityStep): ActivityStep {
  const d = e.detail;
  const label = typeof d.name === 'string' ? toolLabel(d.name) : old?.label ?? '工具调用';
  const body = [d.commandLabel,d.path,...(Array.isArray(d.paths) ? d.paths : []),
    typeof d.exitCode === 'number' ? '退出码 '+d.exitCode : undefined].filter(v=>typeof v==='string').join(' · ');
  let state = old?.state ?? '结果待核查';
  if (d.state === 'started') state = active ? '进行中' : '未收到结束回执';
  if (d.state === 'completed' || d.state === 'succeeded') state = '已完成';
  if (d.state === 'unknown') state = '结果待核查';
  if (old?.state === '失败' || d.state === 'failed' || typeof d.exitCode === 'number' && d.exitCode !== 0) state = '失败';
  return {key, kind:'tool', label, time:e.createdAt, state, body:body || old?.body};
}

function displayText(value: unknown, max = 800) {
  return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined;
}

/** Only the server's bounded, audience-checked event shapes are displayable. Never dump raw diagnostics. */
export function diagnosticStep(e: AcceptanceEvidence): ActivityStep | undefined {
  if (e.kind !== 'diagnostic') return;
  const d = e.detail;
  const common = {key:e.id, time:e.createdAt};
  if (d.observation === 'execution_failure' && d.failure && typeof d.failure === 'object') {
    const failure = d.failure as Record<string, unknown>;
    return {...common, kind:'failure', label:displayText(failure.message) ?? '执行遇到问题，具体原因待核实',
      body:[failure.operation && toolLabel(failure.operation),
        failure.committed===false?'明确未提交':failure.committed==='unknown'?'提交情况待核实':undefined].filter(Boolean).join(' · '),
      next:displayText(failure.recovery)};
  }
  if (d.observation === 'work_progress') {
    const label = displayText(d.message);
    if (label) return {...common,kind:'stage',label:'成员汇报 · '+label};
  }
  if (d.observation === 'progress_watch') {
    const label = displayText(d.message);
    if (label && typeof d.state === 'string' && ['idle','checking','recovered','stalled','repeating','waiting'].includes(d.state)) {
      return {...common, kind:d.state === 'recovered' ? 'stage' : 'warning', label,
        next:d.state === 'repeating' ? '核对失败原因，调整处理方式' : d.state === 'stalled' ? '等待确认退出' : undefined};
    }
  }
  if (d.observation === 'runtime_stop_requested' && isStopReason(d.reason))
    return {...common, kind:'warning', label:'请求停止 · '+stopReasons[d.reason], next:'等待确认退出'};
}

/** Keep the actual receipt order. No event from another invocation can complete an in-flight action. */
export function replyProgress(run: CollaborationInvocation, events: AcceptanceEvidence[],
  scope: NonNullable<ReturnType<typeof progressScope>>): ReplyProgress {
  const active = isRunning(run);
  const steps = new Map<string, ActivityStep>();
  let recent: Activity = {label:'已分配输入，等待启动', time:run.createdAt};
  let lastProgress: string | undefined;
  let text: ActivityStep | undefined;
  let summary: ActivityStep | undefined;
  let preview = '', previousMilestone = '', providerCharacters = 0;
  const failedOperations = new Set<string>();
  const operations = new Map<string,string>();
  for (const e of events) {
    if (e.invocationId !== run.id) continue;
    const d = e.detail;
    const time = e.createdAt;
    if (e.kind === 'text' && typeof d.text === 'string' && (scope.preview || scope.stages)) {
      if (scope.preview) preview += d.text;
      if (!scope.stages || !d.text) continue;
      if (!text) {
        text = {key:e.id,kind:'text',label:'阶段正文',time,body:''};
        steps.set(text.key,text);
      }
      text.body += d.text;
      text.time = time;
      if (d.text.trim()) { recent = {label:'收到正文片段',time}; lastProgress = time; }
      continue;
    }
    if (e.kind === 'diagnostic' && (d.itemType === 'reasoning' || d.observation === 'reasoning_summary')) {
      if (!scope.stages) continue;
      text = undefined;
      if (d.itemType === 'reasoning' || !summary) {
        summary = {key:e.id,kind:'summary',label:'收到推理开始信号',time,body:''};
        steps.set(summary.key,summary);
      }
      if (d.observation === 'reasoning_summary' && typeof d.summary === 'string' && d.summary) {
        summary.label = '公开摘要';
        summary.body += d.summary;
        summary.time = time;
        if (d.summary.trim()) lastProgress = time;
      }
      recent = {label:summary.label,time};
      continue;
    }
    if (e.kind === 'tool' && typeof d.callId === 'string') {
      text = undefined;
      const key = JSON.stringify([d.nativeSessionId,d.nativeTurnId,d.callId]);
      const previous = steps.get(key);
      const row = toolStep(e,key,active,previous);
      const operation = operations.get(key) ?? JSON.stringify([d.name,d.commandDigest,d.path]);
      operations.set(key,operation);
      if (!scope.publicDiagnostics) row.body = undefined;
      steps.set(key,row);
      // The tool acknowledgement immediately follows the richer public milestone.
      if (d.name === 'work_progress' && (row.state === '已完成' || row.state === '进行中')) continue;
      const failure = row.state === '失败' || d.state === 'unknown';
      if (previous?.state !== row.state && (!failedOperations.has(operation) || row.state === '已完成')) lastProgress = time;
      if (failure) failedOperations.add(operation);
      else if (row.state === '已完成') failedOperations.delete(operation);
      if (failure && recent.attention && recent.next) continue;
      recent = {label:row.label+' · '+row.state, time, attention:failure};
      continue;
    }
    if (e.kind === 'diagnostic' && scope.publicDiagnostics && d.observation === 'provider_progress' &&
      typeof d.characters === 'number' && Number.isSafeInteger(d.characters) && d.characters > providerCharacters) {
      // An incremental provider receipt is not public output or a statement about what the model thinks.
      providerCharacters = d.characters;
      recent = {label:'模型服务正在返回数据',time};
      lastProgress = time;
      continue;
    }
    const step = scope.publicDiagnostics && (scope.stages || d.observation !== 'work_progress') ? diagnosticStep(e) : undefined;
    if (step) {
      text = undefined;
      steps.set(step.key,step);
      recent = {label:step.label,time,next:step.next,attention:step.kind === 'warning' || step.kind === 'failure'};
      if (step.kind === 'stage' && (d.observation !== 'work_progress' || step.label !== previousMilestone)) lastProgress = time;
      if (d.observation === 'work_progress') previousMilestone = step.label;
      if (d.observation === 'progress_watch' && typeof d.idleMs === 'number' && d.idleMs >= 0 &&
        Number.isSafeInteger(d.idleMs) && d.idleMs <= Date.parse(time))
        lastProgress = new Date(Date.parse(time)-d.idleMs).toISOString();
      continue;
    }
    const fact = executionInputEvidenceLabel(e,run);
    if (fact && !lastProgress && !recent.attention) {
      recent = {label:fact,time};
      if (e.kind === 'accepted') lastProgress = time;
    }
  }
  if (run.status === 'cancel_requested') recent = {...recent, label:'已请求停止',next:'等待确认退出'};
  // A normal answer already has its own body. Preserve distinct intermediate text in the timeline.
  const rows = [...steps.values()].filter(row => row.kind !== 'text' ||
    (!!row.body?.trim() && row.body.trim() !== scope.published?.trim()));
  return {rows,recent,lastProgress,preview};
}

export function timeOfDay(time: string) {
  return Number.isFinite(Date.parse(time)) ? new Date(time).toLocaleTimeString('zh-CN', {hour12:false}) : '时间待核实';
}
export function elapsed(time: string, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(time))/1000));
  if (!Number.isFinite(seconds)) return '时长待核实';
  return seconds < 60 ? seconds+' 秒' : Math.floor(seconds/60)+' 分 '+seconds%60+' 秒';
}
