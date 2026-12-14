import type { AcceptanceEvidence, CollaborationInvocation } from '../shared/collaboration';
import { gatewayReasons, projectGatewaySummary } from '../shared/project-gateway-diagnostics';

/** Connection observations are not a decision about business success or permission to rerun. */
export function ProjectGatewaySummary({ run, evidence }: {run: CollaborationInvocation; evidence: AcceptanceEvidence[]}) {
  const summary = projectGatewaySummary(run.id,evidence);
  if (!summary) return null;
  const {latest,fence,limited} = summary;
  // The first rejection need not fence execution (for example HTTP 429).
  // Attribute a fenced connection to the event that actually closed the gate.
  const failure = fence ?? summary.failure;
  const reason = failure?.reason ? gatewayReasons[failure.reason] : '曾拒绝重复或已受限制的请求';
  return <section className="cc-execution-error" aria-label="模型连接诊断" data-gateway-run={run.id}>
    <strong>{fence ? '模型连接已受限制' : '模型请求诊断'}{failure?.httpStatus !== undefined ? ` · HTTP ${failure.httpStatus}` : ''}</strong>
    <p>{reason}。{fence ? '本次执行的后续模型和平台工具请求会被拒绝，已开始的操作仍可能完成。' : '这条连接记录本身不代表任务失败。'}</p>
    <details><summary>查看诊断详情</summary>
      <p>最近观测于 {new Date(latest.createdAt).toLocaleTimeString('zh-CN')}：已发出 {latest.modelRequests} 次模型请求，已开始 {latest.toolCalls} 次平台工具调用；当时仍在途 {latest.activeModels} 个模型请求、{latest.activeTools} 个平台工具调用。</p>
      <p>截至该次观测，拒绝模型请求 {latest.rejectedModel} 次、平台工具请求 {latest.rejectedMcp} 次；其中重复请求编号 {latest.duplicateFrames} 次、重复模型内容 {latest.duplicateBodies} 次。</p>
      {limited && <p>诊断记录已达数量上限；上述计数只对应已保存的观测时刻，不是最终总数。</p>}
      <p>{run.teardown === 'confirmed' ? '已收到本次执行的确认退出证据。' : '本次执行尚未确认退出。'}网关在途计数不包含全部原生文件、终端及外部操作；未观测到写入不证明没有副作用，也不能作为安全重跑的依据。</p>
    </details>
  </section>;
}
