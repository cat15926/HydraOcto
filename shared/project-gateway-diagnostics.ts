import type { AcceptanceEvidence } from './collaboration.js';

export const gatewayReasons = {
  upstream_http: '模型服务返回错误状态',
  unexpected_content_type: '模型服务响应格式不受支持',
  response_unavailable: '未取得完整响应内容',
  incomplete_stream: '响应流缺少结束回执',
  invalid_response: '模型服务响应无法核对',
  transport_exception: '模型请求或响应传输异常',
  request_aborted: '本次执行已收到停止信号',
  sensitive_response: '响应未通过敏感信息检查',
  prior_delivery_unresolved: '此前模型投递结果尚未明确',
  duplicate_frame: '相同请求编号已接收',
  duplicate_body: '相同模型请求已提交',
  execution_inactive: '本次执行已不再接受请求',
} as const;

export type GatewayReason = keyof typeof gatewayReasons;
export type GatewayRequestKind = 'model' | 'token_count' | 'mcp';
export type GatewayEvent = 'upstream_failed' | 'gateway_fenced' | 'request_rejected' | 'diagnostics_limited' | 'gateway_drained';
export interface GatewayCounters {
  modelRequests: number; toolCalls: number; activeModels: number; activeTools: number;
  rejectedModel: number; rejectedMcp: number; duplicateFrames: number; duplicateBodies: number; upstreamFailures: number;
}
export interface ProjectGatewayDiagnostic extends GatewayCounters {
  observation: 'project_gateway_event'; policy: 'capability-v1'; event: GatewayEvent;
  fenced: boolean; elapsedMs: number; requestKind?: GatewayRequestKind; reason?: GatewayReason; httpStatus?: number;
}
const counterKeys = ['modelRequests','toolCalls','activeModels','activeTools','rejectedModel','rejectedMcp','duplicateFrames','duplicateBodies','upstreamFailures'] as const;
const eventNames: GatewayEvent[] = ['upstream_failed','gateway_fenced','request_rejected','diagnostics_limited','gateway_drained'];
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Persisted diagnostics are untrusted input. Copy only the fixed, non-content fields. */
export function readProjectGatewayDiagnostic(detail: Record<string, unknown>): ProjectGatewayDiagnostic | undefined {
  if (detail.observation !== 'project_gateway_event' || detail.policy !== 'capability-v1' ||
      !eventNames.includes(detail.event as GatewayEvent) || typeof detail.fenced !== 'boolean' ||
      !count(detail.elapsedMs) || counterKeys.some(key => !count(detail[key]))) return;
  if (detail.reason !== undefined && !(typeof detail.reason === 'string' && Object.hasOwn(gatewayReasons,detail.reason))) return;
  if (detail.requestKind !== undefined && !['model','token_count','mcp'].includes(detail.requestKind as string)) return;
  if (detail.httpStatus !== undefined && !(Number.isInteger(detail.httpStatus) && (detail.httpStatus as number) >= 100 && (detail.httpStatus as number) <= 599)) return;
  const result = {observation:'project_gateway_event',policy:'capability-v1',event:detail.event,fenced:detail.fenced,elapsedMs:detail.elapsedMs} as ProjectGatewayDiagnostic;
  for (const key of counterKeys) result[key] = detail[key] as number;
  if (detail.reason !== undefined) result.reason = detail.reason as GatewayReason;
  if (detail.requestKind !== undefined) result.requestKind = detail.requestKind as GatewayRequestKind;
  if (detail.httpStatus !== undefined) result.httpStatus = detail.httpStatus as number;
  return result;
}

export function projectGatewaySummary(invocationId: string, evidence: AcceptanceEvidence[]) {
  const rows = evidence.filter(row => row.invocationId === invocationId && row.kind === 'diagnostic')
    .flatMap(row => { const diagnostic = readProjectGatewayDiagnostic(row.detail); return diagnostic ? [{...diagnostic,createdAt:row.createdAt}] : []; });
  if (!rows.length) return;
  return { latest: rows.at(-1)!, failure: rows.find(row => row.event === 'upstream_failed'),
    fence: rows.find(row => row.event === 'gateway_fenced'), limited: rows.some(row => row.event === 'diagnostics_limited') };
}
