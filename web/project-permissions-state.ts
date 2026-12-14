import type { ConversationDetail, WorkspaceGrant } from '../shared/collaboration.js';

export function projectPermissionLabel(mode?: WorkspaceGrant['mode']) {
  return mode === 'project-work' ? '允许修改' : mode === 'project-read-only' ? '仅查看' : '资料查看';
}

/** Match the server's idle gate; this is presentation, never an authorization check. */
export function projectPermissionBlock(detail: ConversationDetail): string | undefined {
  const c = detail.conversation;
  if (c.archivedAt || c.deletedAt) return '恢复会话后可调整项目权限。';
  if (c.importedFor) return '导入的历史会话仅支持资料查看。';
  if (detail.workspaceChangeBlock) return detail.workspaceChangeBlock.message;
  if (detail.invocations.some(run => !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.status)))
    return '成员仍在处理项目，结束后可切换。';
  if (detail.invocations.some(run => run.teardown !== 'confirmed'))
    return '上次执行的退出状态仍待核实，确认释放后可切换。';
  if (detail.deliveries.some(delivery => delivery.status === 'pending') || detail.queue?.sources.length)
    return '还有消息等待投递，处理结束后可切换。';
}
