import { applyChatChanges, chatChangesPath } from './chat-changes';
import type { ChatChanges, CollaborationBootstrap, ConversationDetail } from '../shared/collaboration';

type Stamp = Pick<CollaborationBootstrap, 'csrfToken' | 'eventCursor' | 'configurationRevision' | 'observationsRevision'>;
type Probe = Pick<CollaborationBootstrap, 'runtimes'> & { failed?: boolean };
export type RuntimeCheck = 'pending' | 'ready' | 'failed';

interface WorkbenchSync {
  read<T>(path: string, signal: AbortSignal): Promise<T>;
  snapshot(value: CollaborationBootstrap): void;
  selection(): string | undefined;
  chat?(): { detail: ConversationDetail; replace(next: ConversationDetail): void } | undefined;
  reload(value: CollaborationBootstrap): Promise<void>;
  retryDetail(): boolean;
  online(value: boolean): void;
  runtimeCheck(state: RuntimeCheck): void;
  error(message: string): void;
}

const endpoint = '/api/collaboration';
const sameGeneration = (a: Stamp, b: Stamp) => a.csrfToken === b.csrfToken &&
  a.configurationRevision === b.configurationRevision && a.observationsRevision === b.observationsRevision;

// The SSE cursor describes notifications received. Only a persisted read covers a
// change, including when a command response overtakes the corresponding event.
export function startWorkbenchSync(ui: WorkbenchSync) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let latest: CollaborationBootstrap | undefined;
  let stream: EventSource | undefined;
  let probe: AbortController | undefined;
  let probeFailed = false;
  let probeRevision = 0;
  let progressRead: AbortController | undefined;
  let received = 0, detailChanged = 0, invalidated = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  function background(task: Promise<void>) {
    void task.then(() => { if (!signal.aborted) ui.error(''); }, cause => {
      if (!signal.aborted) ui.error(cause instanceof Error ? cause.message : '同步失败，稍后自动重试。');
    });
  }

  // Detection never holds up reading the conversation. A configuration change
  // invalidates the in-flight request, even when the new result is already cached.
  async function checkRuntimes(force = true) {
    // Ordinary traffic must not turn a failure into a tight retry loop.
    if (signal.aborted || !latest || probe || (!force && probeFailed)) return;
    const request = probe = new AbortController();
    ui.runtimeCheck('pending');
    let result: Probe | undefined;
    try {
      result = await ui.read<Probe>(endpoint + '/runtimes' + (force ? '?refresh=1' : ''), request.signal);
    } catch { /* A failed read is unknown, not evidence that a CLI is absent. */ }
    if (request.signal.aborted) return;
    probe = undefined;
    probeRevision++;
    probeFailed = !result || !!result.failed;
    latest = { ...latest, runtimes: result && !result.failed ? result.runtimes : [], runtimesPending: false };
    ui.snapshot(latest);
    ui.runtimeCheck(probeFailed ? 'failed' : 'ready');
  }

  function connect() {
    if (!latest || signal.aborted || (stream && stream.readyState !== EventSource.CLOSED)) return;
    const source = stream = new EventSource(endpoint + '/events?after=' + latest.eventCursor);
    let opened = false;
    source.onopen = () => {
      if (stream !== source) return;
      ui.online(true);
      // EventSource automatically sends Last-Event-ID. A restarted service
      // can also have a new CSRF token without emitting any new events.
      if (opened) background(check());
      opened = true;
    };
    source.onerror = () => { if (stream === source) ui.online(false); };
    source.addEventListener('collaboration-event', (event: MessageEvent<string>) => {
      if (stream !== source) return;
      const id = Number(event.lastEventId);
      if (!Number.isSafeInteger(id) || id <= received) return;
      let progressRoom: string | undefined;
      try {
        const row = JSON.parse(event.data);
        if (id === received + 1 && row.id === id && row.type === 'invocation.evidence' &&
            typeof row.conversationId === 'string' && row.conversationId) progressRoom = row.conversationId;
      } catch { /* Invalidate on malformed events or cursor gaps. */ }
      if (!progressRoom) invalidated = id;
      if (!progressRoom || progressRoom === ui.selection()) detailChanged = id;
      received = id;
      debounce ??= setTimeout(() => { debounce = undefined; background(queue(false)); }, 160);
    });
  }

  // Advance the subscription only through events actually seen in order.
  // A change response may run ahead of SSE; later notifications must still
  // invalidate the right window (including a subsequent room selection).
  async function progress(base: CollaborationBootstrap, through: number) {
    if (!ui.chat || invalidated > base.eventCursor || ui.retryDetail()) return false;
    if (detailChanged > base.eventCursor) {
      const window = ui.chat();
      if (!window || window.detail.conversation.id !== ui.selection()) return false;
      const { detail } = window;
      if ((detail.chatPage?.eventCursor ?? -1) < through) {
        const path = chatChangesPath(detail);
        if (!path) return false;
        const controller = progressRead = new AbortController();
        try {
          const update = await ui.read<ChatChanges & { stamp: Stamp }>(path, controller.signal);
          if (controller.signal.aborted || !latest || !sameGeneration(update.stamp, latest) ||
              invalidated > base.eventCursor || ui.chat()?.detail !== detail ||
              ui.selection() !== detail.conversation.id) return false;
          const next = applyChatChanges(detail, update, through);
          if (!next || update.stamp.eventCursor !== next.chatPage.eventCursor) return false;
          window.replace(next);
        } catch {
          // A stale, failed or unsupported incremental request is recoverable.
          return false;
        } finally {
          progressRead = undefined;
        }
      }
    }
    // No list/configuration data changed. Keep the existing bootstrap object
    // in React so unrelated progress doesn't refresh drafts or the library.
    latest = { ...latest!, eventCursor: through };
    return true;
  }

  async function snapshot(force: boolean) {
    if (signal.aborted || (!force && latest && latest.eventCursor >= received)) return;
    if (!force && latest && await progress(latest, received)) return;
    if (signal.aborted) return;
    const before = probeRevision;
    const value = await ui.read<CollaborationBootstrap>(endpoint + '/bootstrap?deferRuntimes=1', signal);
    if (signal.aborted) return;
    const reset = !latest || value.csrfToken !== latest.csrfToken || value.eventCursor < latest.eventCursor;
    const generationChanged = !latest || !sameGeneration(value, latest);
    const reload = force || reset || generationChanged || ui.retryDetail() ||
      value.eventCursor > received || detailChanged > (latest?.eventCursor ?? 0);
    if (reset) {
      stream?.close();
      stream = undefined;
      invalidated = detailChanged = 0;
      received = value.eventCursor;
    }
    if (reset || generationChanged) {
      probe?.abort();
      probe = undefined;
      probeFailed = false;
    } else if (latest && (before !== probeRevision || (probeFailed && value.runtimesPending))) {
      // A delayed bootstrap must not replace a newer explicit check.
      value.runtimes = latest.runtimes;
      value.runtimesPending = false;
    } else if (!value.runtimesPending) probeFailed = false;
    received = Math.max(received, value.eventCursor);
    latest = value;
    ui.snapshot(value);
    if (value.runtimesPending) void checkRuntimes(false);
    else if (!probe && !probeFailed) ui.runtimeCheck('ready');
    connect();
    if (reload) await ui.reload(value);
  }

  // Commands must wait for a read that *starts after* their write. They may
  // share one trailing read, but must not reuse the already running one.
  let serial = Promise.resolve(), pending: Promise<void> | undefined;
  let required = false, refreshing = false;
  function queue(force: boolean) {
    required ||= force;
    if (!pending) {
      pending = serial.then(async () => {
        pending = undefined;
        const full = required;
        required = false;
        refreshing = true;
        try { await snapshot(full); } finally { refreshing = false; }
      });
      serial = pending.catch(() => {});
    }
    return pending;
  }

  let checking = false;
  async function check() {
    if (checking || refreshing || pending || signal.aborted) return;
    checking = true;
    try {
      const base = latest;
      if (!base) return await queue(true);
      const stamp = await ui.read<Stamp>(endpoint + '/sync', signal);
      if (signal.aborted || latest !== base || refreshing || pending) return;
      if (!sameGeneration(stamp, base) || stamp.eventCursor !== base.eventCursor) return await queue(true);
      connect();
      if (ui.retryDetail()) await ui.reload(base);
    } finally {
      checking = false;
    }
  }

  background(queue(true));
  const poll = setInterval(() => background(check()), 5000);
  return {
    refresh: () => queue(true),
    cancelProgress: () => progressRead?.abort(),
    recheck: () => { void checkRuntimes(); },
    dispose() {
      lifetime.abort();
      progressRead?.abort();
      probe?.abort();
      stream?.close();
      stream = undefined;
      if (debounce) clearTimeout(debounce);
      clearInterval(poll);
    },
  };
}
