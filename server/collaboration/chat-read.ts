import { appendChatEvidence } from '../../shared/chat-evidence.js';
import type { AcceptanceEvidence, ConversationDetail, ConversationMessage } from '../../shared/collaboration.js';
import { AppError } from '../store.js';
import type { CollaborationStore } from './store.js';

const pageSize = 50;
const visible = "conversation_id=? AND json_extract(value,'$.deletedAt') IS NULL";
type Row = { value:string };

function* evidenceRows(rows: Iterable<Row>) {
  for (const row of rows) yield JSON.parse(row.value) as AcceptanceEvidence;
}

/** Expand backwards using a stable lower bound. Re-read the visible window on changes so
 * deletions and revoked excerpts never survive in a client-side cache of earlier pages. */
export function populateChat(store: CollaborationStore, detail: ConversationDetail, from?: number, anchor?: string) {
  const cid = detail.conversation.id, db = store.db;
  const before = db.prepare(`SELECT rowid FROM cc_messages WHERE ${visible} AND rowid < ?
    ORDER BY rowid DESC LIMIT ?`);
  const older = (limit:number) => (before.all(cid, limit, pageSize) as {rowid:number}[]).at(-1)?.rowid;
  let start = older(Number.MAX_SAFE_INTEGER) ?? 1;
  if (from !== undefined) start = Math.min(start, from);
  if (anchor) {
    const target = db.prepare(`SELECT rowid FROM cc_messages WHERE ${visible} AND id=?`).get(cid,anchor);
    if (!target) throw new AppError(404,'来源消息已移除或不再可见。');
    start = Math.min(start, Number(target.rowid));
  }
  const unread = db.prepare(`SELECT count(*) n FROM cc_messages WHERE ${visible} AND rowid>?`).get(cid,detail.readCursor?.sequence ?? 0)!;
  detail.chatPage = { from: start, nextFrom: older(start), unread: Number(unread.n), eventCursor: store.cursor() };

  // Keep unfinished operations reachable even when their originating messages predate the page.
  const required = new Set<string>();
  for (const item of detail.obligations ?? []) if (!['delivered','cancelled'].includes(item.state)) required.add(item.originSourceId);
  for (const item of detail.responsibilityActions ?? []) if (!item.disposition && item.state !== 'committed') required.add(item.sourceId);
  for (const d of detail.deliveries) if (d.status === 'pending' || d.status === 'held') required.add(d.sourceId);
  const live = detail.invocations.filter(i => ['running','prepared','cancel_requested'].includes(i.status));
  const liveBatches = new Set(live.map(i=>i.batchId));
  for (const batch of detail.batches) if (liveBatches.has(batch.id)) required.add(batch.sourceId);
  const liveResponses = live.map(i=>i.responseId);
  const pins = required.size || liveResponses.length;
  const query = `SELECT value FROM cc_messages WHERE ${visible} AND ${pins
    ? "(rowid>=? OR json_extract(value,'$.sourceId') IN (SELECT value FROM json_each(?)) OR response_id IN (SELECT value FROM json_each(?)))"
    : 'rowid>=?'} ORDER BY rowid`;
  const args = pins ? [JSON.stringify([...required]),JSON.stringify(liveResponses)] : [];
  detail.messages = (db.prepare(query).all(cid,start,...args) as Row[]).map(r=>JSON.parse(r.value) as ConversationMessage);

  const responses = new Set(detail.messages.map(m=>m.responseId));
  const shown = new Set(detail.messages.map(m=>m.sourceId));
  const batches = new Set(detail.batches.filter(b=>shown.has(b.sourceId)).map(b=>b.id));
  // Receipt chains can span earlier runs. Never infer failure or acceptance from a truncated chain.
  const chain = detail.obligations?.some(item=>shown.has(item.originSourceId)) || detail.interactions?.length;
  const runs = detail.invocations.filter(i=>chain || responses.has(i.responseId) || batches.has(i.batchId) || liveBatches.has(i.batchId));
  // Plain historical turns outside the window don't need their duplicated prompt/reply
  // bodies. Keep state needed for attention/recovery and pending work independent of the page.
  if (detail.chatPage.nextFrom && !chain) {
    const retained = new Set(runs.map(i=>i.responseId));
    for (const r of detail.responses) if (retained.has(r.id)) for (const id of r.inputSourceIds) shown.add(id);
    detail.responses = detail.responses.filter(r=>retained.has(r.id));
    detail.sources = detail.sources.filter(s=>shown.has(s.id) || required.has(s.id) || s.bindingState==='unresolved' ||
      s.projectReview || s.projectRepair || s.projectWork || s.crossRef || s.actionRef);
  }
  const ids = JSON.stringify(runs.map(i=>i.id));
  const match = 'WHERE invocation_id IN (SELECT value FROM json_each(?)) ORDER BY rowid';
  const rows = db.prepare('SELECT value FROM cc_evidence '+match).iterate(ids) as Iterable<Row>;
  detail.evidence = appendChatEvidence([], evidenceRows(rows));
  detail.contracts = store.chatContracts(cid, runs.map(i => i.id));
}
