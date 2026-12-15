import type { CollaborationInvocation } from '../shared/collaboration';
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { elapsed, isRunning, timeOfDay, type ReplyProgress } from './reply-progress';

export function closeDisclosure(event: KeyboardEvent<HTMLDetailsElement>) {
  if (event.key !== 'Escape' || !event.currentTarget.open) return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.open = false;
  event.currentTarget.querySelector('summary')?.focus({preventScroll:true});
}

export function CollaborationRequest({body, recipients, children}: {body:string; recipients:string; children:ReactNode}) {
  if (body.length <= 180 && body.split('\n').length <= 4) return <>{children}</>;
  const chars = Array.from(body.replace(/\s+/g,' ').trim());
  const preview = chars.slice(0,70).join('')+(chars.length>70?'…':'');
  return <details className="cc-request-content" onKeyDown={closeDisclosure}>
    <summary><strong>委托给 {recipients} · 查看全文</strong><span>{preview}</span></summary>
    {children}
  </details>;
}

// An idle SSE stream need not refresh the room to keep this clock moving.
function Elapsed({ since }: { since: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 5000);
    return () => clearInterval(timer);
  }, []);
  return <>{elapsed(since)}</>;
}

export function ReplyProcess({run, progress, preference, onChange}: {
  run:CollaborationInvocation; progress:ReplyProgress; preference?:boolean; onChange:(open:boolean)=>void;
}) {
  const [choice,setChoice] = useState(preference);
  const active = isRunning(run);
  const open = choice ?? active;
  const {rows,recent,lastProgress} = progress;
  const calls = rows.filter(s=>s.kind==='tool').length;
  const failed = run.status === 'failed' || run.status === 'interrupted';
  const visibleSummary = active && recent.label==='公开摘要' ? [...rows].reverse().find(row=>row.kind==='summary')?.body : undefined;
  const problem = failed ? [...rows].reverse().find(row=>row.kind==='failure') : undefined;
  const hint = run.teardown !== 'confirmed' && !active ? '先核查原执行是否退出，避免重复操作' :
    failed ? problem?.next ?? '查看执行记录，核对最后一次回执' : recent.next;
  const change = (next:boolean) => {setChoice(next);onChange(next);};
  return <>
    {(active || failed) && <div className="cc-run-activity" data-activity-run={run.id} data-attention={failed||recent.attention}>
      <strong>{failed ? problem?.label ?? '执行未完成' : recent.label}</strong>
      {visibleSummary && <span className="cc-activity-excerpt">{visibleSummary}</span>}
      <small>最近活动 {timeOfDay(recent.time)}{failed && recent.label!==problem?.label && ' · '+recent.label}
        {active && <> · {lastProgress ? '距上次进展 ' : '已等待 '}<Elapsed since={lastProgress ?? run.createdAt} /></>}</small>
      {hint && <span>下一步 · {hint}</span>}
    </div>}
    {rows.length > 0 && <details className="cc-reply-process" open={open} onKeyDown={e=>{
      if (e.key==='Escape' && open) { closeDisclosure(e); change(false); }
    }}><summary onClick={e=>{
      e.preventDefault(); change(!open);
    }}>执行过程{calls ? ' · '+calls+' 次工具调用' : ' · '+rows.length+' 条记录'}</summary>
      <ol>{rows.map(row=><li key={row.key} data-step={row.kind}>
        <time dateTime={row.time}>{timeOfDay(row.time)}</time>
        {row.body && row.kind!=='failure' ? <details onKeyDown={closeDisclosure}>
          <summary>{row.label}{row.kind==='text' && ' · 非正式交付'} <small>{row.state}</small></summary>
          <p>{row.body}</p>
        </details> : <span>{row.label} <small>{row.state}</small></span>}
        {row.kind==='failure' && row.body && <small>{row.body}</small>}
        {row.next && <small>当时建议 · {row.next}</small>}
      </li>)}</ol>
    </details>}
  </>;
}
