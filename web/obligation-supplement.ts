import type {ObligationEndpoint} from '../shared/obligations';
import type {DraftAttachment} from './ChatAttachments';

export type ObligationSupplementTarget={conversationId:string;rootId:string;owner:ObligationEndpoint;ownerName:string;replyTo:string};
export type ComposerSelection={start:number;end:number;direction:'forward'|'backward'|'none'};
export type ObligationComposerDraft={draftId:string;draft:string;attachments:DraftAttachment[];privateTo:string[];replyTo?:string;
  responsibilityGuard:boolean;selection?:ComposerSelection;supplement?:ObligationSupplementTarget};

/** In-memory drafts only. This helper never accepts a report or changes a responsibility. */
export class ObligationSupplementDrafts {
  private originals=new Map<string,ObligationComposerDraft>();
  private supplements=new Map<string,ObligationComposerDraft>();
  private key(room:string,root:string){return JSON.stringify([room,root]);}
  begin(room:string,current:ObligationComposerDraft,target:ObligationSupplementTarget,newId:()=>string):ObligationComposerDraft {
    if(target.conversationId!==room)throw Error('补充信息与当前会话不一致。');
    const retarget=(saved:ObligationComposerDraft)=>({...saved,
      ...(JSON.stringify(saved.supplement)!==JSON.stringify(target)&&{draftId:newId()}),supplement:target,replyTo:target.replyTo});
    if(current.supplement?.rootId===target.rootId)return retarget(current);
    if(current.supplement)this.supplements.set(this.key(room,current.supplement.rootId),current);
    else this.originals.set(room,current);
    const saved=this.supplements.get(this.key(room,target.rootId));
    return saved ? retarget(saved) : {draftId:newId(),draft:'',attachments:[],privateTo:[],
      replyTo:target.replyTo,responsibilityGuard:false,selection:{start:0,end:0,direction:'none'},supplement:target};
  }
  cancel(room:string,current:ObligationComposerDraft):ObligationComposerDraft {
    if(!current.supplement)return current;
    this.supplements.set(this.key(room,current.supplement.rootId),current);
    const original=this.originals.get(room);
    if(!original)throw Error('原输入草稿尚未恢复，请保留当前内容。');
    this.originals.delete(room);return original;
  }
  /** Only the exact sent draft can restore the original; a later edit always survives. */
  complete(room:string,sentId:string,current:ObligationComposerDraft):ObligationComposerDraft | undefined {
    if(current.draftId!==sentId || !current.supplement)return;
    const original=this.originals.get(room);
    if(!original)return;
    this.supplements.delete(this.key(room,current.supplement.rootId));this.originals.delete(room);
    return original;
  }
}

export function supplementContent(draft:ObligationComposerDraft) {
  return draft.supplement ? `@${draft.supplement.ownerName} 关于引用任务的补充信息：\n${draft.draft.trim()}` : draft.draft;
}

/** Empty drafts have no preview; non-empty previews use the exact eventual message content. */
export function composerRoutingContent(draft:ObligationComposerDraft) {
  return draft.draft.trim() ? supplementContent(draft).trim() : '';
}
