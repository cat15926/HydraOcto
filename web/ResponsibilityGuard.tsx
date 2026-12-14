import {useEffect,useRef,useState} from 'react';
import type {ConversationDetail,Member,SourceWork} from '../shared/collaboration';
import {guardedRecipientsPending} from './composer-send';

export function ResponsibilityGuard({checked,onChange,unavailable,disabled=false}:{checked:boolean;onChange:(checked:boolean)=>void;unavailable?:string;disabled?:boolean}) {
  const [open,setOpen]=useState(false);
  const container=useRef<HTMLDivElement>(null),button=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!open)return;
    const close=(event:MouseEvent)=>{if(!container.current?.contains(event.target as Node))setOpen(false);};
    document.addEventListener('mousedown',close);
    return()=>document.removeEventListener('mousedown',close);
  },[open]);
  return <div className="cc-responsibility-guard" ref={container} onKeyDown={event=>{
    if(open&&event.key==='Escape'){event.preventDefault();event.stopPropagation();setOpen(false);button.current?.focus();}
  }}>
    <label><input name="responsibilityGuard" type="checkbox" checked={checked} disabled={disabled||(!checked&&!!unavailable)}
      aria-describedby="cc-guard-description" onChange={event=>onChange(event.target.checked)}/><span>责任保障</span></label>
    <button ref={button} className="cc-guard-info" type="button" aria-label="责任保障说明" aria-expanded={open} aria-controls="cc-guard-help" onClick={()=>setOpen(!open)}>ⓘ</button>
    <span id="cc-guard-description" className="cc-visually-hidden">平台先登记任务责任；缺少交付或后续安排时，自动提醒一次。本条将在下一轮发送，不追加到正在执行的任务。{unavailable}</span>
    {open&&<div id="cc-guard-help" className="cc-guard-help" role="note"><strong>责任保障</strong><p>平台先登记任务责任；缺少交付或后续安排时，自动提醒一次</p><p>本条将在下一轮发送，不追加到正在执行的任务。</p>{unavailable&&<p className="cc-guard-unavailable">{unavailable}</p>}</div>}
  </div>;
}

export function GuardPendingReceipt({source,detail,members,onQueue}:{source:SourceWork;detail:ConversationDetail;members:Member[];onQueue:()=>void}) {
  const pending=guardedRecipientsPending(source,detail);
  if(!pending.length)return null;
  const withdrawn=pending.every(row=>row.state==='withdrawn'),held=pending.some(row=>row.state==='held');
  return <div className="cc-guard-pending" data-source-id={source.id} role="status">
    <strong>责任保障 · {withdrawn?'已撤回':held?'待接单（暂缓）':'待接单'}</strong>
    <span>{pending.map(row=>members.find(member=>member.id===row.memberId)?.name??'成员').join('、')}</span>
    {pending.filter(row=>row.reason).map(row=><span className="cc-guard-pending-reason" key={row.memberId}>{members.find(member=>member.id===row.memberId)?.name??'成员'}：{row.reason}</span>)}
    {!withdrawn&&<button type="button" onClick={onQueue}>查看投递</button>}
  </div>;
}
