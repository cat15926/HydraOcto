import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type Ref, type RefObject } from 'react';
import type { ConversationMessage } from '../shared/collaboration';

const threshold = 150, windowSize = 48, overscan = 12;
const idOf = (article: Element) => article.id.slice('message-'.length);

export interface MessageWindowHandle {
  reveal(id: string, focus?: boolean): void;
  retain(anchor: HTMLElement): void;
}

interface Props {
  ref: Ref<MessageWindowHandle>;
  pane: RefObject<HTMLDivElement | null>;
  messages: ConversationMessage[];
  live: { responseId: string }[];
  onReference(id: string): void;
  children: (message: ConversationMessage) => ReactElement;
}

type Position = { id: string; top: number } | { id: string; focus: boolean } | { edge: 'start' | 'end' };

// Spacers represent only the rows outside the viewport. Measure the actual
// article just before it leaves, including images and user-opened disclosures.
export function MessageWindow({ ref, pane, messages, live, onReference, children }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const [range, setRange] = useState<{ center?: string; keep: string[] }>({ keep: [] });
  const position = useRef<Position | undefined>(undefined);
  const indices = useMemo(() => new Map(messages.map((m,i) => [m.id, i])), [messages]);
  const virtual = messages.length > threshold;
  const center = indices.get(range.center ?? '') ?? messages.length - 1;
  const start = virtual ? Math.max(0, Math.min(center - windowSize / 2, messages.length - windowSize)) : 0;
  const end = virtual ? start + windowSize : messages.length;

  function move(id: string, anchor?: Position) {
    const keep: string[] = [];
    for (const row of root.current?.querySelectorAll<HTMLElement>(':scope > article') ?? []) {
      const height = row.getBoundingClientRect().height;
      if (height) heights.current.set(idOf(row), height);
      // Inactive share dialogs also contain a form. Keep only live editors,
      // open popovers and the focused row, so scrolling cannot discard work.
      if (row.contains(document.activeElement) ||
        row.querySelector('details[open], dialog[open], form:not(dialog form), [aria-busy=true], [role=alert]'))
        keep.push(idOf(row));
    }
    position.current = anchor;
    setRange({ center: id, keep });
  }

  useImperativeHandle(ref, () => ({
    reveal(id, focus = true) { if (indices.has(id)) move(id, {id, focus}); },
    retain(anchor) { move(idOf(anchor)); },
  }));

  useLayoutEffect(() => {
    const log = pane.current, target = position.current;
    position.current = undefined;
    if (!log || !target) return;
    if ('edge' in target) { log.scrollTop = target.edge === 'start' ? 0 : log.scrollHeight; return; }
    const article = document.getElementById('message-' + target.id);
    if (!article || !root.current?.contains(article)) return;
    const rect = article.getBoundingClientRect();
    const top = 'top' in target ? target.top : Math.max(0, (log.clientHeight - rect.height) / 2);
    log.scrollTop += rect.top - log.getBoundingClientRect().top - top;
    if ('focus' in target && target.focus) article.focus({ preventScroll: true });
  }, [range, pane]);

  useLayoutEffect(() => {
    const log = pane.current, list = root.current;
    if (!virtual || !log || !list) return;
    const scroll = () => {
      if (!log.clientHeight || position.current) return;
      const top = log.getBoundingClientRect().top;
      const middle = top + log.clientHeight / 2;
      // A scrollbar drag can land inside a spacer thousands of messages away.
      // Map its relative offset to an estimated row, then correct it after mount.
      const node = Array.from(list.children).find(child => child.getBoundingClientRect().bottom > middle) ?? list.lastElementChild;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      let index = indices.get(idOf(node)), offset = rect.top - top;
      if (node.hasAttribute('data-gap')) {
        const first = Number(node.getAttribute('data-gap')), count = Number(node.getAttribute('data-count'));
        const step = rect.height / count;
        index = first + Math.min(count - 1, Math.max(0, Math.floor((middle - rect.top) / step)));
        offset += (index - first) * step;
      }
      if (index === undefined || ((start === 0 || index >= start + overscan) &&
        (end === messages.length || index < end - overscan))) return;
      const id = messages[index]!.id;
      move(id, log.scrollTop < 2 ? {edge:'start'} :
        log.scrollHeight - log.scrollTop - log.clientHeight < 2 ? {edge:'end'} : {id, top:offset});
    };
    log.addEventListener('scroll', scroll);
    const observer = new ResizeObserver(scroll);
    observer.observe(log);
    return () => { observer.disconnect(); log.removeEventListener('scroll', scroll); };
  }, [virtual, pane, start, end, indices, messages]);

  const rows: ReactElement[] = [];
  const pinned = new Set(range.keep);
  const active = new Set(live.map(run => run.responseId));
  let first = 0, height = 0;
  function gap(until: number) {
    if (!height) return;
    rows.push(<div key={'gap-' + first} className="cc-message-spacer" aria-hidden="true"
      data-gap={first} data-count={until - first} style={{height}} />);
    height = 0;
  }
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if ((i >= start && i < end) || pinned.has(m.id) || (m.responseId && active.has(m.responseId))) {
      gap(i);
      rows.push(children(m));
    } else {
      if (!height) first = i;
      height += heights.current.get(m.id) ?? 160;
    }
  }
  gap(messages.length);
  // Some historical receipt links only have a fragment destination.
  return <div ref={root} className="cc-message-window" onClick={event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href^="#message-"]');
    if (link && link.hash.length > '#message-'.length) {
      event.preventDefault();
      onReference(link.hash.slice('#message-'.length));
    }
  }}>{rows}</div>;
}
