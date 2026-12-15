import { appendChatEvidence } from '../shared/chat-evidence';
import type { ChatChanges, ConversationDetail } from '../shared/collaboration';

export function chatChangesPath(detail: ConversationDetail) {
  const page = detail.chatPage;
  if (!page || !Number.isSafeInteger(page.eventCursor)) return;
  const contracts = new Set(detail.contracts?.map(c => c.invocationId));
  const responses = new Set(detail.responses.map(r => r.id));
  const active = detail.invocations.filter(run => run.status === 'running' &&
    contracts.has(run.id) && responses.has(run.responseId) && Number.isSafeInteger(run.invocationRevision));
  if (!active.length) return;
  const params = new URLSearchParams({
    after: String(page.eventCursor),
    active: active.map(run => run.id + ':' + run.invocationRevision).join(','),
  });
  return '/api/conversations/' + encodeURIComponent(detail.conversation.id) + '/chat/changes?' + params;
}

// Only advance over a checked continuation of this exact window. Returning
// undefined always sends the caller back through an authoritative read.
export function applyChatChanges(detail: ConversationDetail, change: ChatChanges, through: number) {
  const page = detail.chatPage;
  if (!page || change.reset || change.conversationId !== detail.conversation.id ||
      change.after !== page.eventCursor || !Number.isSafeInteger(change.eventCursor) ||
      change.eventCursor < through || change.eventCursor <= change.after) return;
  const replacements = new Map(change.invocations.map(run => [run.id, run]));
  if (replacements.size !== change.invocations.length ||
      change.evidence.some(event => !replacements.has(event.invocationId))) return;
  const invocations = detail.invocations.slice();
  for (const [index, run] of invocations.entries()) {
    const next = replacements.get(run.id);
    if (!next) continue;
    if (next.conversationId !== detail.conversation.id || run.status !== 'running' ||
        next.status !== run.status || next.responseId !== run.responseId || next.contractId !== run.contractId ||
        !Number.isSafeInteger(next.invocationRevision) || next.invocationRevision! <= (run.invocationRevision ?? 0)) return;
    invocations[index] = next;
    replacements.delete(run.id);
  }
  if (replacements.size) return;
  return { ...detail, invocations, evidence: appendChatEvidence(detail.evidence, change.evidence),
    chatPage: { ...page, eventCursor: change.eventCursor } };
}
