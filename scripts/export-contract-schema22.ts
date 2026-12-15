// Run with Node 24 against an offline schema 23 database. Only an independently
// validated new file is published. No service is started and no commands run.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { ContractHistory } from '../server/collaboration/contract-history.js';

function checkDatabase(db: DatabaseSync, version: number) {
  const versions = db.prepare('SELECT version FROM cc_schema').all();
  if (versions.length !== 1 || versions[0].version !== version) throw Error('Unexpected database version');
  if (db.prepare('SELECT 1 FROM service_lease LIMIT 1').get()) throw Error('Stop the owning service before exporting');
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw Error('Database integrity check failed');
}

function materialize(db: DatabaseSync) {
  checkDatabase(db, 23);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE');
  const history = new ContractHistory(db);
  const expected = createHash('sha256');
  const rows = db.prepare(`SELECT c.id, c.invocation_id, h.contract_id FROM cc_contracts c
    LEFT JOIN cc_contract_history h ON h.contract_id=c.id ORDER BY c.rowid`).all();
  // Do not discard orphaned snapshot data. An inconsistent source needs inspection.
  if (db.prepare(`SELECT id FROM cc_history_values WHERE id NOT IN (
    SELECT r.value FROM cc_contract_history h JOIN cc_contracts c ON c.id=h.contract_id,
      json_each(c.value,'$.historySnapshot.ids') r
    UNION ALL
    SELECT r.value FROM cc_contract_history h JOIN cc_contracts c ON c.id=h.contract_id,
      json_each(c.value,'$.historySourceSnapshots.ids') r
  ) LIMIT 1`).get()) throw Error('Unreferenced contract history');
  const inline = db.prepare('SELECT value FROM cc_contracts WHERE id=?');
  const update = db.prepare('UPDATE cc_contracts SET value=? WHERE id=?');
  let expanded = 0;
  for (const row of rows) {
    const contract = history.get(String(row.invocation_id));
    let raw: string;
    if (row.contract_id === null) {
      raw = String(inline.get(row.id)!.value);
    } else {
      raw = JSON.stringify(contract);
      if (update.run(raw, row.id).changes !== 1) throw Error('Contract update failed');
      expanded++;
    }
    expected.update(JSON.stringify([row.id, row.invocation_id, raw])).update('\n');
  }
  db.exec('DROP TABLE cc_contract_history; DROP TABLE cc_history_values; UPDATE cc_schema SET version=22; COMMIT');
  const contractDigest = expected.digest('hex');
  const actual = createHash('sha256');
  for (const row of db.prepare('SELECT * FROM cc_contracts ORDER BY rowid').iterate()) {
    actual.update(JSON.stringify([row.id, row.invocation_id, row.value])).update('\n');
  }
  if (actual.digest('hex') !== contractDigest) throw Error('Restored contracts do not match');
  checkDatabase(db, 22);
  return { schema: 22, contracts: rows.length, expanded, contractDigest };
}

function assertNewOutput(path: string) {
  if (['', '-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix))) {
    throw Error('Choose a new output file without SQLite sidecars');
  }
}

async function exportCopy(source: string, output: string) {
  assertNewOutput(output);
  const dir = mkdtempSync(join(dirname(output), '.contract-export-'));
  const staging = join(dir, 'database.sqlite');
  try {
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      if (original.prepare('SELECT 1 FROM service_lease LIMIT 1').get()) throw Error('Stop the owning service before exporting');
      await backup(original, staging);
    } finally {
      original.close();
    }
    chmodSync(staging, 0o600);
    const copy = new DatabaseSync(staging);
    let result;
    try { result = materialize(copy); }
    finally { copy.close(); }
    assertNewOutput(output);
    // A hard link publishes the complete, closed file atomically and fails on EEXIST.
    linkSync(staging, output);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== '--source' || !args[1] || args[2] !== '--output' || !args[3]) {
  throw Error('Usage: node --import tsx scripts/export-contract-schema22.ts --source <offline.sqlite> --output <new.sqlite>');
}
console.log(JSON.stringify(await exportCopy(resolve(args[1]), resolve(args[3]))));
