import { useEffect, useLayoutEffect, useRef, useState, type RefObject, type KeyboardEvent } from 'react';
import type { Member } from '../shared/collaboration';

type Range = {start:number; end:number; query:string};
const searchable = (member: Member, query: string) => member.name.toLocaleLowerCase().includes(query.toLocaleLowerCase());

export function useComposerMention(input: RefObject<HTMLTextAreaElement|null>, draft:string, update:(v:string)=>void, members:Member[]) {
  const [range,setRange] = useState<Range|null>(null);
  const [index,setIndex] = useState(0);
  const composing = useRef(false), nextCaret = useRef<number|null>(null);
  const options = range ? members.filter(m=>searchable(m,range.query)) : [];
  const current = Math.max(0,Math.min(index,options.length-1));
  function close() {setRange(null);}
  function scan(el: HTMLTextAreaElement) {
    if (composing.current || el.selectionStart!==el.selectionEnd) return close();
    const end=el.selectionStart, prefix=el.value.slice(0,end);
    const start=Math.max(prefix.lastIndexOf('@'),prefix.lastIndexOf('＠'));
    if(start<0 || /[a-z\d._%+-]/i.test(prefix.charAt(start-1))) return close();
    const query=prefix.slice(start+1);
    if (/[\r\n]/.test(query) || /\s/.test(query) && !members.some(m=>searchable(m,query))) return close();
    setRange({start,end,query});setIndex(0);
  }
  function select(member:Member) {
    if(!range || !input.current || input.current.disabled) return;
    const before=draft.slice(0,range.start), after=draft.slice(range.end);
    const inserted='@'+member.name+' ';
    if(before.length+inserted.length+after.length>input.current.maxLength) return;
    nextCaret.current=before.length+inserted.length;
    update(before+inserted+after);close();input.current.focus({preventScroll:true});
  }
  useLayoutEffect(()=>{
    if(nextCaret.current!==null) {
      input.current?.setSelectionRange(nextCaret.current,nextCaret.current);
      nextCaret.current=null;
    }
  });
  useEffect(()=>{
    if(!range)return;
    document.getElementById('cc-mention-option-'+current)?.scrollIntoView({block:'nearest'});
    function outside(e:PointerEvent) {
      if(e.target instanceof Element && !e.target.closest('.cc-mention-menu,.cc-mention-button,#cc-message-input'))setRange(null);
    }
    document.addEventListener('pointerdown',outside);
    return ()=>document.removeEventListener('pointerdown',outside);
  },[range,current]);
  function toolbar() {
    if(range)return close();
    const el=input.current;
    if(!el || el.disabled)return;
    setRange({start:el.selectionStart,end:el.selectionEnd,query:''});setIndex(0);el.focus({preventScroll:true});
  }
  function handleKey(e:KeyboardEvent<HTMLTextAreaElement>) {
    if(composing.current || e.nativeEvent.isComposing || e.keyCode===229)return true;
    if(!range)return false;
    if(e.key==='Escape'){e.preventDefault();close();return true;}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();if(options.length)setIndex((current+(e.key==='ArrowDown'?1:-1)+options.length)%options.length);
      return true;
    }
    if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();if(options[current])select(options[current]);return true;}
    return false;
  }
  return {range,options,current,composing,scan,select,close,toolbar,handleKey};
}
