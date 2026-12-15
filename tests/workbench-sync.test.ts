import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { applyChatChanges } from '../web/chat-changes.js';
import type { ChatChanges, ConversationDetail, CollaborationBootstrap } from '../shared/collaboration.js';
import { startWorkbenchSync, type RuntimeCheck } from '../web/workbench-sync.js';

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const tick = async (ms = 0) => { t.mock.timers.tick(ms); await setImmediate(); };
  const streams: Feed[] = [];
  class Feed extends EventTarget {
    static CLOSED = 2;
    readyState = 0;
    onopen?: () => void;
    onerror?: () => void;
    constructor(readonly url: string) { super(); streams.push(this); }
    open() { this.readyState = 1; this.onopen?.(); }
    close() { this.readyState = Feed.CLOSED; }
    emit(id: number, conversationId = 'current', type = 'invocation.evidence') {
      this.dispatchEvent(new MessageEvent('collaboration-event', {
        lastEventId: String(id), data: JSON.stringify({ id, type, conversationId }),
      }));
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Feed });
  const server: CollaborationBootstrap = {
    version: 'test', workspace: '', csrfToken: 'one', configurationRevision: 1,
    observationsRevision: 0, eventCursor: 9106, members: [], accounts: [], conversations: [], runtimes: [],
  };
  const reads: string[] = [], checks: RuntimeCheck[] = [], errors: string[] = [];
  const gates = {
    bootstrap: undefined as Promise<void> | undefined,
    probe: undefined as Promise<unknown> | undefined,
    detail: undefined as Promise<void> | undefined,
  };
  let latest: CollaborationBootstrap | undefined;
  let reloads = 0, retry = false;
  const delta: { window?: ConversationDetail; response?: ChatChanges; wait?: Promise<void> } = {};
  const client = startWorkbenchSync({
    chat() {
      if (delta.window) return { detail: delta.window, replace(next) { delta.window = next; } };
    },
    async read<T>(url: string) {
      const copy = structuredClone(server);
      reads.push(url);
      if (url.includes('/chat/changes?')) {
        await delta.wait;
        return { ...delta.response, stamp: copy } as T;
      }
      if (url.startsWith('/api/collaboration/runtimes')) return await gates.probe as T;
      if (url === '/api/collaboration/bootstrap?deferRuntimes=1') await gates.bootstrap;
      return copy as T;
    },
    snapshot(value) { latest = value; },
    selection: () => 'current',
    async reload() {
      reloads++;
      retry = false;
      try { await gates.detail; } catch (e) { retry = true; throw e; }
    },
    retryDetail: () => retry,
    online() {},
    runtimeCheck(value) { checks.push(value); },
    error(message) { if (message) errors.push(message); },
  });
  t.after(() => {
    client.dispose();
    if (original) Object.defineProperty(globalThis, 'EventSource', original);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
  return {
    server, reads, streams, tick, checks, client, errors, gates, delta,
    get latest() { return latest; }, get reloads() { return reloads; },
    count(path: string) { return reads.filter(r => r.startsWith('/api/collaboration/' + path)).length; },
  };
}

test('boot, reconnect and 60 idle seconds read one snapshot and one room, starting at the snapshot cursor', async t => {
  const h = harness(t);
  await h.tick();
  const feed = h.streams[0]!;
  assert.equal(feed.url, '/api/collaboration/events?after=9106');
  feed.open(); feed.emit(9105); feed.emit(9106);
  await h.tick(200);
  assert.deepEqual(h.reads, ['/api/collaboration/bootstrap?deferRuntimes=1']);
  feed.onerror?.(); feed.open(); await h.tick();
  for (let i = 0; i < 12; i++) await h.tick(5000);
  assert.equal(h.count('sync'), 13);
  assert.equal(h.count('bootstrap'), 1);
  assert.equal(h.reloads, 1);
  assert.equal(h.streams.length, 1);
});

test('changes between snapshot and subscription arrive once, remote progress cannot mask cross-room changes or gaps', async t => {
  const h = harness(t);
  const first = Promise.withResolvers<void>();
  h.gates.bootstrap = first.promise;
  await h.tick(1);
  h.server.eventCursor += 2;
  first.resolve(); await h.tick();
  const feed = h.streams[0]!;
  feed.open(); feed.emit(9107); feed.emit(9108); feed.emit(9108);
  await h.tick(160);
  assert.equal(h.reloads, 2);
  feed.emit(++h.server.eventCursor, 'other');
  await h.tick(160);
  assert.equal(h.reloads, 2);
  feed.emit(++h.server.eventCursor, 'other', 'cross.grant_received');
  await h.tick(160);
  assert.equal(h.reloads, 3);
  h.server.eventCursor += 2;
  feed.emit(h.server.eventCursor, 'other');
  await h.tick(160);
  assert.equal(h.reloads, 4);
});

test('light check recovers missed events, configuration, account observation and token rotation even when cursor shrinks', async t => {
  const h = harness(t);
  await h.tick();
  h.server.eventCursor++; await h.tick(5000);
  h.server.configurationRevision = 2; await h.tick(5000);
  h.server.observationsRevision = 1; await h.tick(5000);
  assert.equal(h.reloads, 4);
  h.server.csrfToken = 'two'; h.server.eventCursor = 2;
  await h.tick(5000);
  assert.equal(h.latest?.csrfToken, 'two');
  assert.equal(h.streams[0]?.readyState, 2);
  assert.equal(h.streams[1]?.url, '/api/collaboration/events?after=2');
  h.streams[0]!.emit(9999);
  await h.tick(160);
  assert.equal(h.reloads, 5);
});

test('slow startup shares no stale read with later writes, and a failed detail retries without another bootstrap', async t => {
  const h = harness(t);
  const first = Promise.withResolvers<void>();
  h.gates.bootstrap = first.promise;
  await h.tick();
  await h.tick(5000);
  assert.equal(h.count('bootstrap'), 1);
  const a = h.client.refresh(), b = h.client.refresh();
  h.server.eventCursor++;
  first.resolve(); await Promise.all([a,b]);
  assert.equal(h.count('bootstrap'), 2);
  assert.equal(h.latest?.eventCursor, h.server.eventCursor);
  const failed = Promise.withResolvers<void>();
  h.gates.detail = failed.promise;
  const update = h.client.refresh();
  await h.tick();
  failed.reject(new Error('detail read failed'));
  await assert.rejects(update, /detail read failed/);
  h.gates.detail = undefined;
  await h.tick(5000);
  assert.equal(h.count('bootstrap'), 3);
  assert.equal(h.reloads, 4);
});

test('cold detection does not block reads, failed checks require explicit retry, stale results cannot cross configurations', async t => {
  const h = harness(t);
  const initial = Promise.withResolvers<unknown>();
  h.server.runtimesPending = true;
  h.gates.probe = initial.promise;
  await h.tick();
  assert.equal(h.reloads, 1);
  assert.equal(h.checks.at(-1), 'pending');
  await h.client.refresh();
  assert.equal(h.count('runtimes'), 1);
  initial.resolve({ failed: true, runtimes: [] });
  await h.tick();
  assert.equal(h.checks.at(-1), 'failed');
  await h.client.refresh();
  assert.equal(h.count('runtimes'), 1);
  const manual = Promise.withResolvers<unknown>();
  h.gates.probe = manual.promise;
  h.client.recheck(); h.client.recheck();
  assert.equal(h.count('runtimes?refresh=1'), 1);
  h.server.configurationRevision = 2;
  h.gates.probe = Promise.resolve({ runtimes: [{ version: 'new' }] });
  await h.client.refresh();
  manual.resolve({ runtimes: [{ version: 'old' }] });
  await h.tick();
  assert.equal(h.checks.at(-1), 'ready');
  assert.equal(h.latest?.runtimes[0]?.version, 'new');
});

test('disposing before first effect delivery avoids duplicate development requests', async t => {
  const h = harness(t);
  h.client.dispose();
  await h.tick(5000);
  assert.deepEqual(h.reads, []);
});

function progressWindow() {
  return {
    conversation: { id: 'current' }, chatPage: { from: 1, unread: 1, eventCursor: 9106 },
    invocations: [{ id: 'a', conversationId: 'current', status: 'running', contractId: 'c', responseId: 'r', invocationRevision: 4 }],
    responses: [{ id: 'r' }], contracts: [{ id: 'c', invocationId: 'a' }],
    evidence: [{ id: 'first', kind: 'text', invocationId: 'a', detail: { text: 'A' }, createdAt: 't0' }],
  } as unknown as ConversationDetail;
}

function batch(d: ConversationDetail) {
  const after = d.chatPage!.eventCursor;
  return { reset:false as const, conversationId: 'current', after, eventCursor: after + 1,
    invocations: [{ ...d.invocations[0]!, invocationRevision: d.invocations[0]!.invocationRevision!+1 }],
    evidence: [{ id:'second', invocationId:'a', kind:'text' as const, detail:{text:'B'}, createdAt:'t1' }] };
}

test('each run merges only adjacent text, preserving order, original snapshots and other objects', () => {
  const d = progressWindow(), change = batch(d);
  const other = { ...change.evidence[0]!, id:'other', invocationId:'b' };
  d.evidence.push(other);
  const next = applyChatChanges(d, change, 9107)!;
  assert.equal(next.evidence[0]!.id, 'first');
  assert.equal(next.evidence[0]!.detail.text, 'AB');
  assert.equal(next.evidence[0]!.createdAt, 't1');
  assert.equal(next.evidence[1], other);
  assert.equal(d.evidence[0]!.detail.text, 'A');
  assert.equal(next.responses, d.responses);
  assert.equal(next.invocations[0]!.invocationRevision, 5);
  assert.equal(applyChatChanges(next, change, 9107), undefined);
  assert.equal(applyChatChanges(d, change, 9108), undefined);
  assert.equal(applyChatChanges(d, {...change, conversationId:'foreign'}, 9107), undefined);
  assert.equal(applyChatChanges(d, {...change, invocations:d.invocations}, 9107), undefined);
  assert.equal(applyChatChanges(d, {...change, evidence:[other]}, 9107), undefined);
});

test('incremental progress skips bootstrap and list updates, unrelated fragments need no request', async t => {
  const h = harness(t);
  await h.tick();
  const d = h.delta.window = progressWindow();
  h.delta.response = batch(d);
  const feed = h.streams[0]!;
  feed.emit(++h.server.eventCursor);
  await h.tick(160);
  assert.equal(h.delta.window.evidence[0]!.detail.text, 'AB');
  assert.equal(h.reads[1], '/api/conversations/current/chat/changes?after=9106&active=a%3A4');
  feed.emit(++h.server.eventCursor, 'other');
  await h.tick(160);
  assert.equal(h.reads.length, 2);
  await h.tick(5000);
  assert.equal(h.count('bootstrap'), 1);
  assert.equal(h.reloads, 1);
  feed.emit(++h.server.eventCursor, 'other', 'grant.revoked');
  await h.tick(160);
  assert.equal(h.reloads, 2);
});

test('a new chat window, a permission change or a rotated token invalidates in-flight progress', async t => {
  const h = harness(t);
  await h.tick();
  const feed = h.streams[0]!;
  for (const reason of ['page','grant','reset','failure','gap','token']) {
    const d = h.delta.window = progressWindow();
    d.chatPage!.eventCursor = h.server.eventCursor;
    h.delta.response = reason === 'reset' ? { reset:true } : batch(d);
    const gate = Promise.withResolvers<void>();
    h.delta.wait = gate.promise;
    const count = h.reloads;
    if (reason === 'token') h.server.csrfToken = 'two';
    if (reason === 'gap') ++h.server.eventCursor;
    feed.emit(++h.server.eventCursor);
    await h.tick(160);
    if (reason === 'page') h.delta.window = { ...d, chatPage:{...d.chatPage!, from:17} };
    if (reason === 'grant') feed.emit(++h.server.eventCursor, 'other', 'grant.revoked');
    if (reason === 'failure') gate.reject(new Error('offline'));
    else gate.resolve();
    await h.tick();
    assert.equal(h.delta.window.evidence[0]!.detail.text, 'A', reason);
    assert.equal(h.reloads, count+1, reason);
    assert.equal(h.errors.length, 0);
  }
});
