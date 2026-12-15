// Run with Node 24 against an isolated build. Synthetic history, real SQLite, scheduler and HTTP.
// No saved accounts, production data directories, external providers or calls to the member runtime.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApplication } from '../dist/server/index.js';

const samples = 100;
const round = n => Number(n.toFixed(3));
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { samples: values.length, median: at(0.5), p95: at(0.95), max: at(1) };
}

function seed(store, scale) {
  const db = store.db;
  const rooms = Array.from({ length: 17 * scale }, (_, n) => store.create({
    requestId: randomUUID(), title: 'Synthetic room ' + n, memberIds: ['codex'], defaultMemberId: 'codex',
  }).conversation.id);
  // Use normal store transitions for all claims, contracts, inputs, releases and consumption receipts.
  const runs = [];
  for (let n = 0; n < 219 * scale; n++) {
    const cid = rooms[n % rooms.length];
    store.send(cid, { requestId: randomUUID(), content: '@codex synthetic ' + n });
    const run = store.admitNext().invocations[0];
    assert.equal(run.conversationId, cid);
    store.startInvocation(run.id);
    store.recordEvidence(run.id, { kind: 'accepted', detail: { origin: 'scale-fixture' } });
    store.recordEvidence(run.id, { kind: 'process_exit', detail: { confirmed: true, code: 0 } });
    store.finish(run.id, 'succeeded', 'Synthetic reply');
    runs.push(run);
  }
  // Extend the audit history in one transaction. These extra rows model read volume only.
  const count = table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  const extras = 27000 * scale - count('cc_evidence');
  const evidence = db.prepare('INSERT INTO cc_evidence(id,invocation_id,value) VALUES(?,?,?)');
  const event = db.prepare("INSERT INTO cc_events(conversation_id,type,data,created_at) VALUES(?,'invocation.evidence',?,?)");
  db.exec('BEGIN');
  try {
    const createdAt = new Date().toISOString();
    for (let n = 0; n < extras; n++) {
      const { id: invocationId, conversationId } = runs[n % runs.length];
      const id = randomUUID(), kind = 'diagnostic';
      evidence.run(id, invocationId, JSON.stringify({ id, invocationId, kind, createdAt, detail: { sample: n } }));
      event.run(conversationId, JSON.stringify({ invocationId, evidenceId: id, kind }), createdAt);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(count('cc_evidence'), 27000 * scale);
  assert.equal(count('cc_invocations'), runs.length);
  assert.equal(count('cc_deliveries'), runs.length);
  assert.equal(count('cc_consumptions'), runs.length);
  assert.equal(db.prepare("SELECT 1 FROM cc_deliveries WHERE status!='consumed' LIMIT 1").get(), undefined);
  assert.ok(store.invocations().every(i => i.status === 'succeeded' && i.teardown === 'confirmed'));
  return { rooms: rooms.length, invocations: runs.length, evidence: count('cc_evidence'), events: count('cc_events') };
}

// Measure to receipt of the entire response body, excluding client JSON parsing and rendering.
async function sampleReads(url, rooms) {
  const bootstrapMs = [], bootstrapBytes = [], chatMs = [], chatBytes = [];
  async function get(path, times, sizes) {
    const start = performance.now();
    const response = await fetch(url + path, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    assert.equal(response.status, 200);
    const bytes = await response.arrayBuffer();
    times.push(performance.now() - start);
    sizes.push(bytes.byteLength);
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  }
  for (let n = 0; n < samples; n++) {
    const boot = await get('/api/collaboration/bootstrap?deferRuntimes=1', bootstrapMs, bootstrapBytes);
    assert.equal(boot.conversations.length, rooms.length);
    const cid = rooms[n % rooms.length];
    const chat = await get('/api/conversations/' + cid + '/chat', chatMs, chatBytes);
    assert.equal(chat.conversation.id, cid);
    assert.ok(chat.chatPage && chat.messages.length > 0 && chat.messages.length <= 50);
  }
  return { bootstrapMs: stats(bootstrapMs), bootstrapBytes: stats(bootstrapBytes),
    chatMs: stats(chatMs), chatBytes: stats(chatBytes) };
}

async function measure(scale) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'conversation-scale-'));
  let app, modelCalls = 0;
  try {
    const workspace = join(temp.path, 'workspace');
    mkdirSync(workspace);
    app = await createApplication({
      port: 0, dataDir: join(temp.path, 'private'), workspace, atomicFollowup: true,
      startWorker: false, modelBaseUrl: '', modelName: '', modelApiKey: '',
      collaborationRuntime: {
        async probe() { return []; },
        async invoke() { modelCalls++; throw new Error('Unexpected execution in idle benchmark'); },
      },
    });
    const { collaborationStore: store, collaborationEngine: engine } = app;
    const data = seed(store, scale);
    const { url } = await app.start();
    const { db } = store;

    // Count durable changes except the normal lease heartbeat. The temporary trigger adds one
    // change for each lease update, so both changes are discounted from SQLite total_changes().
    db.exec(`CREATE TEMP TABLE lease_updates (n INTEGER);
      INSERT INTO lease_updates VALUES(0);
      CREATE TEMP TRIGGER count_heartbeats AFTER UPDATE ON service_lease
      BEGIN UPDATE lease_updates SET n=n+1; END;`);
    const changes = db.prepare('SELECT total_changes() - 2*n AS n FROM lease_updates');
    const before = changes.get().n;

    let details = 0, admissions = 0, completedScans = 0, inKick = false;
    const detail = store.detail.bind(store), admit = store.admitNext.bind(store);
    store.detail = (...args) => { if (inKick) details++; return detail(...args); };
    store.admitNext = () => {
      const result = admit();
      completedScans++;
      if (result) admissions++;
      return result;
    };
    // kick catches storage/lease exceptions. Require its last operation to return successfully
    // every time so an early exit can never be scored as an unusually fast idle pass.
    const kick = engine.kick.bind(engine);
    engine.kick = () => {
      const previous = completedScans;
      inKick = true;
      try { kick(); } finally { inKick = false; }
      assert.equal(completedScans, previous + 1, 'Idle pass did not finish its admission check');
      assert.equal(details, 0, 'Idle scheduler built a workbench detail');
      assert.equal(admissions, 0, 'Historical work was readmitted');
    };

    const started = performance.now();
    engine.start();
    const engineStartMs = round(performance.now() - started);
    assert.equal(completedScans, 1);
    // Let the fixture allocation settle before sampling, with no HTTP clients or manual kicks.
    await delay(1000);
    globalThis.gc?.();
    const initialScans = completedScans;
    const idleStart = performance.now(), cpuStart = process.cpuUsage();
    await delay(5000);
    const idleCpu = process.cpuUsage(cpuStart), idleMs = performance.now() - idleStart;
    const idleScans = completedScans - initialScans;
    assert.ok(idleScans > 0, 'No scheduled passes observed during idle sample');
    const idleProcessCpuPercentOfOneCore = round(100 * (idleCpu.user + idleCpu.system) / (1000 * idleMs));

    const kicks = [], health = [];
    let cpuMicros = 0;
    for (let n = 0; n < samples; n++) {
      // Queue the local HTTP request before the synchronous scheduler work on the same thread.
      const sent = performance.now();
      const pending = fetch(url + '/health', { signal: AbortSignal.timeout(5000), redirect: 'error' });
      const cpu = process.cpuUsage();
      const t = performance.now();
      engine.kick();
      kicks.push(performance.now() - t);
      const used = process.cpuUsage(cpu);
      cpuMicros += used.user + used.system;
      const res = await pending;
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok', database: 'ok' });
      health.push(performance.now() - sent);
    }
    const reads = await sampleReads(url, store.list().map(room => room.id));
    assert.equal(modelCalls, 0);
    const businessChanges = changes.get().n - before;
    assert.equal(businessChanges, 0, 'Unexpected writes while idle');
    const result = {
      scale, ...data, engineStartMs, kickMs: stats(kicks), healthMs: stats(health),
      // CPU time for the synchronous pass projected at the configured 500 ms cadence.
      estimatedSchedulerCpuPercentOfOneCore: round(100 * cpuMicros / (samples * 500000)),
      idleMs: round(idleMs), idleScans, idleProcessCpuPercentOfOneCore, ...reads,
      completedScans, details, admissions, modelCalls, businessChanges,
    };
    result.withinTarget = result.kickMs.p95 < 50 && result.healthMs.p95 < 100 &&
      result.estimatedSchedulerCpuPercentOfOneCore < 10 && idleProcessCpuPercentOfOneCore < 10 &&
      result.bootstrapMs.p95 < 500 && result.chatMs.p95 < 500;
    return result;
  } finally {
    try { await app?.close(); } finally { temp.remove(); }
  }
}

const results = [];
for (const scale of [1, 5]) results.push(await measure(scale));
console.log(JSON.stringify({ node: process.version, results }, null, 2));
if (!results[0].withinTarget) process.exitCode = 1;
