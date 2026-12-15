import { appendChatEvidence } from '../../shared/chat-evidence.js';
import type {
  AcceptanceEvidence, ChatChanges, CollaborationInvocation, CollaborationResponse,
  ExecutionContractSnapshot, SourceWork,
} from '../../shared/collaboration.js';
import { AppError } from '../store.js';
import type { CollaborationStore } from './store.js';

const maxEvents = 1000;

function activeRevisions(raw: string) {
  const revisions = new Map<string, number>();
  if (!raw) return revisions;
  for (const entry of raw.split(',')) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,99}):([1-9]\d*)$/.exec(entry);
    if (!match || !Number.isSafeInteger(Number(match[2])) || revisions.has(match[1]!) || revisions.size >= 64)
      throw new AppError(400, '执行编号或修订无效。');
    revisions.set(match[1]!, Number(match[2]));
  }
  return revisions;
}

// A public in-progress run has no published reply yet. Private material, mutable
// task projections and specialized delivery flows stay on the snapshot path.
function eligible(store: CollaborationStore, run: CollaborationInvocation, contract?: ExecutionContractSnapshot) {
  if (!contract || contract.invocationId !== run.id || contract.id !== run.contractId ||
      !contract.primarySourceId || contract.visibility || contract.roomRuleTurn || contract.itemEvidenceField ||
      contract.memberContext?.mode === 'private' || contract.memberContext?.statementSourceId ||
      contract.memberContext?.publicStatement || contract.memberContext?.factors?.length ||
      run.taskBindings?.length || (run.cancelRevision ?? 0) !== 0 || !run.dispatchStarted) return false;

  const row = store.db.prepare(`SELECT s.value AS source, r.value AS response
    FROM cc_responses r JOIN cc_sources s ON s.conversation_id=r.conversation_id
    WHERE r.id=? AND r.invocation_id=? AND r.conversation_id=? AND s.id=?
      AND NOT EXISTS (SELECT 1 FROM cc_messages WHERE response_id=r.id)`)
    .get(run.responseId, run.id, run.conversationId, contract.primarySourceId);
  if (!row) return false;
  const source = JSON.parse(String(row.source)) as SourceWork;
  const reply = JSON.parse(String(row.response)) as CollaborationResponse;
  return source.id === contract.primarySourceId && source.conversationId === run.conversationId &&
    source.revision === contract.sourceRevision && !source.withdrawnAt && !source.visibility &&
    !source.crossRef && !source.actionRef && !source.excerptRefs?.length && !source.publicStatement &&
    reply.id === run.responseId && reply.invocationId === run.id && reply.conversationId === run.conversationId &&
    reply.memberId === run.memberId && reply.status === 'running' && !reply.content && !reply.carrierContentDigest &&
    reply.inputSourceIds.includes(source.id);
}

/** Owner only. An SSE notification is a hint, never a source of evidence or authorization.
 * Use the global sequence to detect gaps, but only load payloads belonging to this room.
 * All reads are synchronous with the same single-writer lease as the chat snapshot. */
export function readChatChanges(store: CollaborationStore, cid: string, after: number, active: string): ChatChanges {
  const revisions = activeRevisions(active);
  const room = store.workbench.conversation(cid);
  const { db } = store;
  const eventCursor = store.cursor();
  const reset = { reset: true } as const;
  if (room.deletedAt || room.archivedAt || room.importedFor || !Number.isSafeInteger(after) ||
      after < 0 || after > eventCursor || eventCursor - after > maxEvents ||
      (after > 0 && !db.prepare('SELECT 1 FROM cc_events WHERE id=?').get(after))) return reset;

  const events = db.prepare(`SELECT id, type, conversation_id, CASE WHEN conversation_id=? THEN data END AS data
    FROM cc_events WHERE id>? AND id<=? ORDER BY id`).all(cid, after, eventCursor);
  if (events.length !== eventCursor - after) return reset;
  const refs = new Map<string, { invocationId: string; kind: string }>();
  const counts = new Map<string, number>();
  for (const event of events) {
    // Other event types can also invalidate cross-room references or visibility.
    if (event.type !== 'invocation.evidence') return reset;
    if (event.conversation_id !== cid) continue;
    let data;
    try { data = JSON.parse(String(event.data)); } catch { return reset; }
    if (!data || (data.kind !== 'text' && data.kind !== 'diagnostic') ||
        !revisions.has(data.invocationId) || typeof data.evidenceId !== 'string' || refs.has(data.evidenceId)) return reset;
    refs.set(data.evidenceId, data);
    counts.set(data.invocationId, (counts.get(data.invocationId) ?? 0) + 1);
  }

  // recordEvidence advances the invocation revision exactly once. Lifecycle changes
  // without a matching event (including teardown observations) invalidate the delta.
  const invocations: CollaborationInvocation[] = [];
  const current = db.prepare('SELECT value FROM cc_invocations WHERE id=? AND conversation_id=?');
  for (const [id, revision] of revisions) {
    const row = current.get(id, cid);
    if (!row) return reset;
    const run = JSON.parse(String(row.value)) as CollaborationInvocation;
    const count = counts.get(id) ?? 0;
    if (run.id !== id || run.conversationId !== cid || run.status !== 'running' ||
        run.invocationRevision !== revision + count) return reset;
    if (count) invocations.push(run);
  }
  const result = { reset: false, conversationId: cid, after, eventCursor, invocations } as const;
  if (!invocations.length) return { ...result, evidence: [] };
  const contracts = store.chatContracts(cid, [...counts.keys()]);
  if (!invocations.every(run => eligible(store, run, contracts.find(c => c.invocationId === run.id)))) return reset;

  // Each run's events must reference its exact new suffix, never an older fragment.
  // Scope reads to validated invocations before restoring interleaved append order.
  const ids = [...refs.keys()];
  const recent = db.prepare(`SELECT rowid, id, invocation_id, value FROM cc_evidence
    WHERE invocation_id=? ORDER BY rowid DESC LIMIT ?`);
  const rows = [...counts].flatMap(([id, count]) => recent.all(id, count))
    .sort((a, b) => Number(a.rowid) - Number(b.rowid));
  if (rows.length !== ids.length) return reset;
  const evidence: AcceptanceEvidence[] = [];
  for (const [index, row] of rows.entries()) {
    const ref = refs.get(String(row.id));
    if (!ref || row.id !== ids[index] || row.invocation_id !== ref.invocationId) return reset;
    let record: AcceptanceEvidence;
    try { record = JSON.parse(String(row.value)); } catch { return reset; }
    if (!record || record.id !== row.id || record.invocationId !== ref.invocationId || record.kind !== ref.kind ||
        !record.detail || (record.kind === 'text' && typeof record.detail.text !== 'string')) return reset;
    evidence.push(record);
  }
  return { ...result, evidence: appendChatEvidence([], evidence) };
}
