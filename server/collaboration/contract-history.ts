import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ExecutionContractSnapshot } from '../../shared/collaboration.js';
import { AppError } from '../store.js';

const fields = ['historySnapshot', 'historySourceSnapshots'] as const;
type HistoryField = typeof fields[number];
type Header = Omit<ExecutionContractSnapshot, HistoryField>;
const format = 'room-history-v1';
interface HistoryRefs { format: typeof format; ids: number[] }
type Stored = Header & Partial<Record<HistoryField, HistoryRefs | unknown[]>>;
interface ContractRow {
  id: string; invocation_id: string; conversation_id: string; value: string;
  room: string | null; digest: string | null; binding: string | null;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function binding(cid: string, id: string, invocationId: string, digest: string, packed: string) {
  return sha256(JSON.stringify([format, cid, id, invocationId, digest, packed]));
}
function invalid(): never {
  throw new AppError(503, '冻结执行契约的快照缺失或校验不一致，不能使用当前记录替代。', 'contract_history_invalid');
}
function parse(text: string) {
  try { return JSON.parse(text); } catch { return invalid(); }
}

export function migrateContractHistory(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS cc_history_values (
      id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id),
      field TEXT NOT NULL CHECK(field IN ('historySnapshot','historySourceSnapshots')),
      digest TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(conversation_id,field,digest)
    );
    CREATE TABLE IF NOT EXISTS cc_contract_history (
      contract_id TEXT PRIMARY KEY REFERENCES cc_contracts(id),
      conversation_id TEXT NOT NULL REFERENCES cc_conversations(id),
      digest TEXT NOT NULL, binding TEXT NOT NULL
    )`);
}

// The relational identity is authoritative. Never use a room supplied in a JSON reference.
const select = (value: string) => `SELECT c.id,c.invocation_id,${value} AS value,i.conversation_id,
  h.conversation_id AS room,h.digest,h.binding FROM cc_contracts c
  JOIN cc_invocations i ON i.id=c.invocation_id
  LEFT JOIN cc_contract_history h ON h.contract_id=c.id`;
const fullSelect = select('c.value');
// Keep pre-upgrade arrays out of the JS heap too. Never strip an unbound
// reference here: verified() must reject it rather than treating it as inline.
const headerSelect = select(`CASE WHEN h.contract_id IS NULL
  AND coalesce(json_type(c.value,'$.historySnapshot'),'array')='array'
  AND coalesce(json_type(c.value,'$.historySourceSnapshots'),'array')='array'
  THEN json_remove(c.value,'$.historySnapshot','$.historySourceSnapshots') ELSE c.value END`);

/** Only the two repeated arrays are stored indirectly. Their entries are frozen
 * JSON values, not references to mutable current messages, deliveries or members. */
export class ContractHistory {
  constructor(private readonly db: DatabaseSync) {}

  private intern(cid: string, field: HistoryField, values: unknown[]): HistoryRefs {
    const raw = values.map(value => JSON.stringify(value));
    const digests = raw.map(sha256);
    const byDigest = new Map<string, { id: number; value: string }>();
    const rows = this.db.prepare(`SELECT id,digest,value FROM cc_history_values
      WHERE conversation_id=? AND field=? AND digest IN (SELECT value FROM json_each(?))`)
      .all(cid, field, JSON.stringify(digests));
    for (const row of rows) byDigest.set(String(row.digest), { id: Number(row.id), value: String(row.value) });
    const insert = this.db.prepare('INSERT INTO cc_history_values(conversation_id,field,digest,value) VALUES(?,?,?,?)');
    const ids = raw.map((value, n) => {
      const digest = digests[n]!;
      const existing = byDigest.get(digest);
      if (existing) {
        // A collision or damaged record must not become a valid new reference.
        if (value !== existing.value) invalid();
        return existing.id;
      }
      const id = Number(insert.run(cid, field, digest, value).lastInsertRowid);
      if (!Number.isSafeInteger(id) || id < 1) invalid();
      byDigest.set(digest, { id, value });
      return id;
    });
    return { format, ids };
  }

  /** Called only inside the same write transaction as the claim and invocation. */
  insert(cid: string, contract: ExecutionContractSnapshot) {
    const original = JSON.stringify(contract);
    const insert = this.db.prepare('INSERT INTO cc_contracts(id,invocation_id,value) VALUES(?,?,?)');
    const messages = contract.historySnapshot, sources = contract.historySourceSnapshots;
    if (!messages || !sources || Buffer.byteLength(JSON.stringify([messages, sources])) < 4096) {
      insert.run(contract.id, contract.invocationId, original);
      return;
    }
    // Overwriting an existing key keeps its original position in the serialized contract.
    const packed = JSON.stringify({ ...contract,
      historySnapshot: this.intern(cid, 'historySnapshot', messages),
      historySourceSnapshots: this.intern(cid, 'historySourceSnapshots', sources),
    });
    const digest = sha256(original);
    insert.run(contract.id, contract.invocationId, packed);
    this.db.prepare('INSERT INTO cc_contract_history(contract_id,conversation_id,digest,binding) VALUES(?,?,?,?)')
      .run(contract.id, cid, digest, binding(cid, contract.id, contract.invocationId, digest, packed));
  }

  private row(invocationId: string, projection: string) {
    const row = this.db.prepare(projection + ' WHERE c.invocation_id=?').get(invocationId) as ContractRow | undefined;
    if (!row) throw new AppError(503, '执行缺少冻结契约，不能安全启动。', 'contract_not_supported');
    return row;
  }

  private verified(row: ContractRow): Stored {
    const stored = parse(row.value) as Stored;
    if (!stored || stored.id !== row.id || stored.invocationId !== row.invocation_id) invalid();
    if (row.room === null) {
      // Inline v22 records and short v23 contracts have no binding row. A
      // reference without one must never be accepted as a legacy snapshot.
      for (const field of fields) if (stored[field] !== undefined && !Array.isArray(stored[field])) invalid();
      return stored;
    }
    if (row.room !== row.conversation_id || !row.digest ||
        row.binding !== binding(row.conversation_id, row.id, row.invocation_id, row.digest, row.value)) invalid();
    for (const field of fields) {
      const refs = stored[field];
      if (!refs || Array.isArray(refs) || refs.format !== format || !Array.isArray(refs.ids) ||
          !refs.ids.every(id => Number.isSafeInteger(id) && id > 0)) invalid();
    }
    return stored;
  }

  private header(row: ContractRow): Header {
    const stored = this.verified(row);
    delete stored.historySnapshot;
    delete stored.historySourceSnapshots;
    return stored;
  }

  metadata(invocationId: string) { return this.header(this.row(invocationId, headerSelect)); }

  chat(cid: string, invocationIds: string[]): ExecutionContractSnapshot[] {
    const rows = this.db.prepare(headerSelect + ` WHERE i.conversation_id=?
      AND c.invocation_id IN (SELECT value FROM json_each(?)) ORDER BY c.rowid`)
      .all(cid, JSON.stringify(invocationIds)) as unknown as ContractRow[];
    return rows.map(row => {
      const header = this.header(row);
      delete header.memorySnapshot;
      delete header.verificationSnapshot;
      return header;
    });
  }

  private expand(row: ContractRow): ExecutionContractSnapshot {
    const stored = this.verified(row);
    if (row.room === null) return stored as ExecutionContractSnapshot;
    // Drive PK lookups by the ordered references. Reversing this join would
    // rescan the reference array once for every historical version in the room.
    const lookup = this.db.prepare(`SELECT v.digest,v.value FROM json_each(?) r
      CROSS JOIN cc_history_values v ON v.id=r.value AND v.conversation_id=? AND v.field=?
      ORDER BY r.key`);
    for (const field of fields) {
      const { ids } = stored[field] as HistoryRefs;
      const items = lookup.all(JSON.stringify(ids), row.conversation_id, field);
      if (items.length !== ids.length) invalid();
      stored[field] = items.map(item => {
        if (typeof item.value !== 'string' || sha256(item.value) !== item.digest) invalid();
        return parse(item.value);
      });
    }
    if (sha256(JSON.stringify(stored)) !== row.digest) invalid();
    return stored as ExecutionContractSnapshot;
  }

  get(invocationId: string) { return this.expand(this.row(invocationId, fullSelect)); }
  list(cid: string) {
    const rows = this.db.prepare(fullSelect + ' WHERE i.conversation_id=? ORDER BY c.rowid').all(cid) as unknown as ContractRow[];
    return rows.map(row => this.expand(row));
  }
}
