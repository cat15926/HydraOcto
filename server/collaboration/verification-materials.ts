import {createHash} from 'node:crypto';
import type {ConversationMessage, SourceWork} from '../../shared/collaboration.js';
import type {VerificationAssessmentInput, VerificationMaterial, VerificationMaterialSet} from '../../shared/verification.js';
import {AppError, canonical} from '../store.js';
import type {CollaborationStore} from './store.js';

const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const unavailable=():never=>{throw new AppError(409,'核验材料尚未完整绑定。请用 obligation_list 选择已提供的公开文本；文件、图片、私密材料和工具结果尚不支持此核验契约。','verification_material_unavailable');};
const stale=():never=>{throw new AppError(409,'原核验材料已变化或不可访问，请按当前获准材料重新委托。','verification_material_changed');};

/** Resolves captured input, never reads room-wide content, files or network. */
export class VerificationMaterials {
  constructor(private readonly store:CollaborationStore){}
  private row<T>(table:'cc_sources'|'cc_messages',id:string):T|undefined{
    const row=this.store.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}|undefined;
    return row?JSON.parse(row.value) as T:undefined;
  }
  private source(s:SourceWork|undefined,cid:string):s is SourceWork{
    return !!s&&s.conversationId===cid&&!s.withdrawnAt&&!s.visibility&&!s.crossRef&&!s.actionRef&&!s.excerptRefs?.length&&!s.replyTo&&!s.publicStatement&&!s.roomRuleTurn;
  }
  private plainMessage(m:ConversationMessage|undefined,cid:string):m is ConversationMessage{
    if(!m||m.conversationId!==cid||m.deletedAt||m.visibility||m.attachmentIds?.length||m.replyTo||m.importedOrigin||m.branchOrigin||m.excerptConversationId||m.excerptRefs?.length||this.store.visibility.messageScope(m))return false;
    if(m.sourceId){const s=this.row<SourceWork>('cc_sources',m.sourceId);if(!this.source(s,cid)||s.attachmentIds?.length)return false;}
    return true;
  }
  private candidates(id:string){
    const c=this.store.contract(id),run=this.store.invocation(id),input=this.store.input(id);
    if(c.verificationPolicy!=='verification-v1'||c.visibility||c.projectWork||c.projectReview||!input)return [];
    this.store.visibility.validateInvocation(id);
    const primary=this.store.visibility.primary(id),items: {handle:string; material:VerificationMaterial}[]=[];
    const captured=input.manifest.items;
    if(primary.kind==='user'&&this.source(primary,run.conversationId)&&!input.manifest.images?.length&&captured.some(item=>
      item.kind==='request'&&item.reference===`source:${primary.id}@${primary.revision}`&&item.representation==='full'&&item.complete)){
      const content=this.store.visibility.sourceContent(primary);
      items.push({handle:'current_request',material:{kind:'source',id:primary.id,revision:primary.revision,digest:digest(content),content}});
    }
    for(const m of c.historySnapshot??[]){
      if(!captured.some(item=>item.kind==='background'&&item.reference===`message:${m.id}`&&item.representation==='full'&&item.complete)||!this.plainMessage(m,run.conversationId))continue;
      const live=this.row<ConversationMessage>('cc_messages',m.id);
      if(!this.plainMessage(live,run.conversationId)||live.content!==m.content||(live.revision??1)!==(m.revision??1))continue;
      items.push({handle:'material_'+digest({id:m.id,revision:m.revision??1,content:m.content}).slice(0,16),material:{kind:'message',id:m.id,revision:m.revision??1,digest:digest(m.content),content:m.content}});
    }
    return items;
  }
  catalog(id:string){return this.candidates(id).map(({handle,material:m})=>({handle,kind:m.kind,id:m.id,revision:m.revision,preview:m.content.slice(0,120)}));}
  freeze(id:string,handles:unknown,targetMemberId:string):VerificationMaterialSet{
    const run=this.store.invocation(id),c=this.store.contract(id),input=this.store.input(id);
    if(!input||c.projectWork||c.projectReview)return unavailable();
    this.store.visibility.assertConversation(run.conversationId,targetMemberId);
    const requested=handles===undefined?['current_request']:handles;
    if(!Array.isArray(requested)||!requested.length||requested.length>8||requested.some(x=>typeof x!=='string')||new Set(requested).size!==requested.length)return unavailable();
    const choices=this.candidates(id),items=requested.map(handle=>{const item=choices.find(c=>c.handle===handle);if(!item)return unavailable();return item.material;});
    if(items.reduce((n,m)=>n+Buffer.byteLength(m.content),0)>24000)throw new AppError(409,'所选核验材料超过本轮完整传送上限，请拆分明确的核验委托。','verification_material_budget');
    const sorted=items.sort((a,b)=>(a.kind+':'+a.id).localeCompare(b.kind+':'+b.id));
    return {policy:'public-text-v1',conversationId:run.conversationId,capturedInvocationId:id,manifestId:input.manifest.id,items:sorted,digest:digest(sorted.map(({content:_content,...m})=>m))};
  }
  validate(set:VerificationMaterialSet,cid:string,memberId:string){
    this.store.visibility.assertConversation(cid,memberId);
    if(set.policy!=='public-text-v1'||set.conversationId!==cid||set.digest!==digest(set.items.map(({content:_content,...m})=>m)))stale();
    for(const m of set.items){
      if(digest(m.content)!==m.digest)stale();
      if(m.kind==='source'){
        const s=this.row<SourceWork>('cc_sources',m.id);
        if(!this.source(s,cid)||s.revision!==m.revision||digest(this.store.visibility.sourceContent(s))!==m.digest)stale();
      }else{
        const live=this.row<ConversationMessage>('cc_messages',m.id);
        if(!this.plainMessage(live,cid)||(live.revision??1)!==m.revision||digest(live.content)!==m.digest)stale();
      }
    }
  }
  evidence(set:VerificationMaterialSet,input:VerificationAssessmentInput){
    // Citation meaning is the member's judgement. Existence, exact version and
    // readability are platform checks; an arbitrary valid database ID is not proof.
    if(!input||!Array.isArray(input.items))return;
    for(const item of input.items){
      if(!item||!Array.isArray(item.evidenceRefs))continue;
      for(const ref of item.evidenceRefs){
        const material=set.items.find(m=>ref&&ref.kind===m.kind&&ref.id===m.id);
        if(!material||ref.locator!==undefined&&(typeof ref.locator!=='string'||!ref.locator.trim()||!material.content.includes(ref.locator)))
          throw new AppError(409,'引用不属于本次完整提供的核验材料，或所引原文不在该版本中。','verification_evidence_unavailable');
      }
    }
  }
}
