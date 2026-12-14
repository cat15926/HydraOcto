/** Only stable, platform-observed reasons may cross a restricted execution boundary. */
export const stopReasons = {
  tool_scope: '原生工具范围未通过核对',
  session_identity: '原生会话身份未通过核对',
  account_model: '配置模型与原生模型不一致',
  account_auth: '原生认证方式与配置冲突',
  project_identity: '项目身份核对未完成',
  project_scope: '项目账户或工具范围发生变化',
  execution_stalled: '核查后仍未收到有效进展',
  execution_deadline: '已达到本次执行时限',
  stop_requested: '平台收到停止请求',
} as const;

export type StopReason = keyof typeof stopReasons;

export function isStopReason(value: unknown): value is StopReason {
  return typeof value === 'string' && Object.hasOwn(stopReasons, value);
}
