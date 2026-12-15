import type { AcceptanceEvidence } from './collaboration.js';

/** Chat only. Preserve the position/id of each run's first text fragment and
 * its last timestamp, even if another run interleaves. Never mutate audit rows. */
export function appendChatEvidence(previous: AcceptanceEvidence[], incoming: Iterable<AcceptanceEvidence>) {
  const result = previous.slice();
  const last = new Map<string, number>();
  result.forEach((event, index) => last.set(event.invocationId, index));
  for (const event of incoming) {
    const index = last.get(event.invocationId);
    if (index !== undefined && event.kind === 'text' && typeof event.detail.text === 'string') {
      const prior = result[index]!;
      if (prior.kind === 'text' && typeof prior.detail.text === 'string') {
        result[index] = { ...prior, createdAt: event.createdAt,
          detail: { ...prior.detail, text: prior.detail.text + event.detail.text } };
        continue;
      }
    }
    last.set(event.invocationId, result.length);
    result.push(event);
  }
  return result;
}
