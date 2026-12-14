import type {RuntimeEvent, RuntimeRequest} from '../../shared/collaboration.js';
import type {ExecutionLifecycle} from '../../shared/execution-lifecycle.js';
import type {LifecycleClock} from './execution-lifecycle.js';

const clock:LifecycleClock = {
  now: () => performance.now(),
  setTimeout: (run,ms) => setTimeout(run,ms).unref(),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};
const minute = 60_000, warnAfter = 3*minute, checkAfter = 5*minute, observeFor = 3*minute;
const repeating = new WeakSet<AbortSignal>();
const correction = '同一操作已多次失败。请核对原回执并调整策略，结果未知时不要重复提交。';

export function progressCorrectionHint(request:Pick<RuntimeRequest,'signal'>) {
  if (repeating.has(request.signal)) return correction;
}

type Wait = 'interaction'|'tool';
type Stage = 'idle'|'checking'|'recovered'|'stalled'|'repeating'|'waiting';
const messages:Record<Stage,string> = {
  idle:'暂未收到新的有效进展，继续观察。',
  checking:'已核查运行记录，仍缺少新进展，进入观察期。',
  recovered:'已收到新的进展，继续执行。',
  stalled:'核查后仍未收到新的有效进展，已请求停止，等待确认退出。',
  repeating:correction,
  waiting:'正在等待受管操作，按该操作的期限跟踪。',
};

// These platform calls already have their own deadlines. A review may need
// to wait for the author's lease before its separate npm/test timer starts.
const managedTests = new Set(['project_npm_test','project_review_test','project_environment_check']);

/** One watch per live invocation. Never infers acceptance, teardown or business success. */
export function watchProgress(request:RuntimeRequest, lifecycle:ExecutionLifecycle, time = clock) {
  if (lifecycle.signal!==request.signal || lifecycle.identity.invocationId!==request.invocationId)
    throw new Error('Progress watch requires the active invocation.');
  const {signal} = request;
  let disposed = false, timer:unknown, lastProgress = time.now(), lastActivity = lastProgress;
  let stage:'watching'|'waiting'|'idle'|'checking' = 'watching';
  let checkedAt = 0, accepted = false, previousUpdate = '', needsEvidence = false;
  const providerCharacters = new Map<number,number>();
  const pending = new Map<string,string>(), completed = new Set<string>();
  const failures = new Map<string,number>();
  const waits = new Map<symbol,Wait>();

  function dispose() {
    if (disposed) return;
    disposed = true;
    time.clearTimeout(timer);
    signal.removeEventListener('abort',dispose);
    repeating.delete(signal);
  }
  function publish(state:Stage, extra:Record<string,unknown> = {}) {
    if (disposed) return;
    const now = time.now();
    const idleMs = Math.floor(now-lastProgress), activityAgeMs = Math.floor(now-lastActivity);
    request.onEvent({kind:'diagnostic',detail:{observation:'progress_watch',state,message:messages[state],
      idleMs,activityAgeMs,pendingTools:pending.size,...extra}});
  }
  function schedule(at:number) {
    if (disposed) return;
    time.clearTimeout(timer);
    timer = time.setTimeout(tick,Math.max(1,Math.ceil(at-time.now())));
  }
  function tick() {
    if (disposed) return;
    try {
      // Check the exact engine-owned close scope. Started, unsettled resources
      // can explain a wait, but are not proof of useful work or a live process.
      const health = lifecycle.snapshot();
      if (health.phase!=='active') return dispose();
      const now = time.now();
      if (now-lastProgress < warnAfter) return schedule(lastProgress+warnAfter);
      if (waits.size) {
        if (stage!=='waiting') {
          stage = 'waiting';
          publish('waiting',{wait:[...waits.values()].includes('interaction')?'interaction':'tool'});
        }
        return schedule(now+minute);
      }
      if (now-lastProgress < checkAfter) {
        stage = 'idle';
        publish('idle');
        return schedule(lastProgress+checkAfter);
      }
      if (stage!=='checking') {
        stage = 'checking';
        checkedAt = now;
        const active = health.resources.filter(r=>r.local==='active' && r.startedEvidenceId);
        publish('checking',{activeNative:active.filter(r=>r.kind==='native').length,
          activeHosts:active.filter(r=>r.kind==='host').length,accepted,observeMs:observeFor});
        return schedule(checkedAt+observeFor);
      }
      // Even a delayed timer must allow a full grace period after the check.
      if (now-checkedAt < observeFor) return schedule(checkedAt+observeFor);
      publish('stalled');
      if (!disposed && stage==='checking') lifecycle.requestStop('execution_stalled');
    } catch {
      // Timer callbacks have no awaiting caller. Preserve the lifecycle's
      // normal stop/drain path even when the diagnostic sink is unavailable.
      lifecycle.requestStop('persistence_failed');
      lifecycle.quarantine('evidence_unavailable');
    }
  }
  function advance() {
    if (disposed) return;
    needsEvidence = false;
    const recover = stage!=='watching';
    stage = 'watching';
    lastProgress = time.now();
    // A running timer rechecks lastProgress. Avoid churning timers per token.
    if (recover) {
      schedule(lastProgress+warnAfter);
      publish('recovered');
    }
  }
  function failed(operation:string) {
    const count = (failures.get(operation) ?? 0)+1;
    failures.set(operation,count);
    if (count===1) advance();
    if (count>=3) needsEvidence = true;
    if (count===3) {
      repeating.add(signal);
      publish('repeating',{attempts:count});
    }
  }
  function tool(detail:RuntimeEvent['detail']) {
    if (typeof detail.callId!=='string'||!detail.callId||typeof detail.name!=='string'||!detail.name) return;
    const key = JSON.stringify([detail.nativeSessionId,detail.nativeTurnId,detail.callId]);
    if (completed.has(key)) return;
    const operation = pending.get(key) ?? JSON.stringify([detail.name,detail.commandDigest,detail.path]);
    if (detail.state==='started') {
      if (pending.has(key)) return;
      pending.set(key,operation);
      if (detail.name!=='work_progress' && !failures.has(operation)) advance();
      return;
    }
    if (!['completed','failed','succeeded','unknown'].includes(String(detail.state))) return;
    completed.add(key);
    pending.delete(key);
    if (detail.state==='failed'||detail.state==='unknown'||typeof detail.exitCode==='number' && detail.exitCode!==0) {
      failed(operation);
      return;
    }
    if (failures.delete(operation) && ![...failures.values()].some(count=>count>=3)) repeating.delete(signal);
    if (detail.name!=='work_progress') advance();
  }
  function observe({kind,detail}:RuntimeEvent) {
    if (disposed) return;
    lastActivity = time.now();
    if (kind==='accepted' && !accepted) { accepted=true; advance(); }
    if (kind==='tool') tool(detail);
    if (kind==='text' && typeof detail.text==='string' && detail.text.trim()) advance();
    if (kind!=='diagnostic') return;
    if (detail.observation==='native_terminal' && detail.protocol===request.member.carrier) return dispose();
    if (detail.observation==='reasoning_summary' && typeof detail.summary==='string' && detail.summary.trim()) advance();
    if (detail.observation==='work_progress' && typeof detail.message==='string' && detail.message.trim() &&
        previousUpdate!==detail.message.trim()) { previousUpdate=detail.message.trim(); advance(); }
    if (detail.observation==='provider_progress' && typeof detail.characters==='number' &&
        Number.isSafeInteger(detail.characters)) {
      const round=typeof detail.round==='number' && Number.isSafeInteger(detail.round) ? detail.round : 0;
      if (detail.characters>(providerCharacters.get(round) ?? 0)) {
        providerCharacters.set(round,detail.characters);
        // Retried tool arguments also produce fresh stream counters. After a
        // failure loop, require independent evidence of work before renewing.
        if (!needsEvidence) advance();
      }
    }
    if (detail.notification==='error') failed('provider');
  }
  async function managed<T>(kind:Wait,work:()=>Promise<T>) {
    const key = Symbol();
    waits.set(key,kind);
    try { return await work(); }
    finally {
      waits.delete(key);
      if (!waits.size && !disposed) {
        // Count completion events, not rejected attempts to open a wait.
        if (stage==='waiting') schedule(time.now());
      }
    }
  }
  if (signal.aborted) dispose();
  else {
    signal.addEventListener('abort',dispose,{once:true});
    schedule(lastProgress+warnAfter);
  }
  const callbacks:Pick<RuntimeRequest,'onInteraction'|'onToolCall'> = {
    onInteraction:request.onInteraction && (input=>managed('interaction',async()=>{
      const result=await request.onInteraction!(input);
      if (result.state==='answered') advance();
      return result;
    })),
    onToolCall:(name,args,id)=>{
      const work = ()=>request.onToolCall(name,args,id);
      if (name==='user_question' || name==='project_export_request') return managed('interaction',work);
      return managedTests.has(name) ? managed('tool',work) : work();
    },
  };
  return {observe,callbacks,dispose};
}
