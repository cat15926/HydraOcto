// Leave enough time for the last carrier to exit and for its receipt to be committed.
export function nativeValidationBudget({maxCalls, deadline, perProcessMs, settlementMs, now = Date.now}) {
  const reserved = new Set();
  const lastStart = deadline - perProcessMs - settlementMs;
  function limit() {
    if (now() >= lastStart) return 'time';
    if (reserved.size >= maxCalls) return 'calls';
  }
  return {
    reserve(id) {
      if (now() >= lastStart) return false;
      if (reserved.has(id)) return true;
      if (reserved.size >= maxCalls) return false;
      reserved.add(id);
      return true;
    },
    checkpoint(runs, calls) {
      const reason = limit();
      if (!reason) return;
      const byId = new Map(runs.map(run => [run.id, run]));
      const unsettled = new Set(runs.filter(run => run.status === 'running' || run.status === 'cancel_requested' ||
        run.status === 'prepared' && (run.dispatchStarted || reason === 'calls' && reserved.has(run.id))).map(run => run.id));
      for (const call of calls) {
        const run = byId.get(call.id);
        if (!call.end || !call.exit || !run || !['succeeded','failed'].includes(run.status) ||
            run.teardown !== 'confirmed' || run.acceptance !== 'accepted') unsettled.add(call.id);
      }
      return {reason, drained: unsettled.size === 0, unsettled: [...unsettled]};
    },
  };
}
