import type {ConversationDetail, SourceWork} from '../shared/collaboration';

export type ComposerSnapshot = {
  draftId:string; draft:string; attachmentIds:string[]; privateTo:string[]; replyTo?:string; responsibilityGuard:boolean;
};
export type FrozenComposerMessage = {
  content:string; attachmentIds:string[]; privateTo:string[]; replyTo?:string; responsibilityGuard:boolean;
  requestId:string; createId:string;
};
export function freezeComposerMessage(draft:ComposerSnapshot,requestId:string,createId:string):FrozenComposerMessage {
  return {content:draft.draft.trim(),attachmentIds:[...draft.attachmentIds],privateTo:[...draft.privateTo],
    replyTo:draft.replyTo,responsibilityGuard:draft.responsibilityGuard,requestId,createId};
}
export function sameComposerMessage(pending:FrozenComposerMessage,draft:ComposerSnapshot) {
  return pending.content===draft.draft.trim() && pending.replyTo===draft.replyTo && pending.responsibilityGuard===draft.responsibilityGuard &&
    JSON.stringify(pending.attachmentIds)===JSON.stringify(draft.attachmentIds) && JSON.stringify(pending.privateTo)===JSON.stringify(draft.privateTo);
}
/** Text equality is insufficient: a later draft can have exactly the same text. */
export function isSentDraft(current:{draftId:string}|undefined,sentDraftId:string) {return current?.draftId===sentDraftId;}
export function clearSavedSentDraft<T extends {draftId:string}>(saved:Map<string|undefined,T>,room:string,sentDraftId:string) {
  if(isSentDraft(saved.get(room),sentDraftId))saved.delete(room);
}
export function guardUnavailableReason(input:{supported?:boolean;privateTo:string[];selected?:string;mode?:string;loaded:boolean;content:string;imported?:boolean}) {
  if(input.supported!==true)return '当前服务未提供责任保障，无法按此要求发送。请保留草稿，待服务支持后重试。';
  if(input.privateTo.length)return '责任保障暂不支持私聊。请取消本条保障，或由你切换为会话内公开。';
  if(input.imported)return '责任保障暂不支持导入会话，请在新的持续协作会话中发送。';
  if(input.selected && !input.loaded)return '正在读取会话，请稍后发送。';
  if(input.selected && input.mode!=='continuous')return '责任保障仅适用于持续协作会话，请先在协作调度中开启持续跟进委托。';
  if(!input.content.trim())return '请填写本条任务内容，附件可以一并发送。';
  return undefined;
}
export type GuardReceipt = {kind:'source'|'intent';id:string};
export function readGuardReceipt(result:unknown,conversationId:string,content:string):GuardReceipt|undefined {
  if(!result || typeof result!=='object')return;
  for(const kind of ['source','intent'] as const) {
    const value=(result as Record<string,unknown>)[kind];
    if(!value || typeof value!=='object')continue;
    const record=value as Record<string,unknown>;
    // The source contains the composed attachment/reply context; routingContent is
    // the exact user request. Project intents retain the uncomposed request.
    const original=kind==='source'?(record.routingContent??record.content):record.content;
    if(record.responsibilityGuard==='required-v1' && record.conversationId===conversationId && original===content && typeof record.id==='string' && record.id)
      return {kind,id:record.id};
  }
}
export function readPersistedGuardReceipt(detail:ConversationDetail,response:unknown,conversationId:string,content:string):GuardReceipt|undefined {
  if(detail.conversation.id!==conversationId || !response || typeof response!=='object')return;
  const raw=response as {source?:{id?:string};intent?:{id?:string}};
  const source=detail.sources.find(row=>row.id===raw.source?.id);
  if(source) {
    const message=detail.messages.find(row=>row.author==='user' && row.sourceId===source.id && row.conversationId===conversationId && !row.deletedAt && row.content===content);
    if(message)return readGuardReceipt({source},conversationId,content);
  }
  const intent=detail.projectIntents?.find(row=>row.id===raw.intent?.id);
  return readGuardReceipt({intent},conversationId,content);
}
export function guardedRecipientsPending(source:SourceWork,detail:ConversationDetail) {
  if(source.kind!=='user' || source.responsibilityGuard!=='required-v1')return [];
  if(!source.requestedTargets.length)return [{memberId:'',state:source.withdrawnAt?'withdrawn':'pending',reason:'等待确定可用的接收成员'}];
  return source.requestedTargets.filter(memberId=>!detail.obligations?.some(item=>!item.parentId && item.conversationId===source.conversationId && item.owner.memberId===memberId && (
    item.originSourceId===source.id || item.currentSourceId===source.id ||
    // A reused project root can move on to a later source. Its admitted execution
    // keeps the exact source + member + task binding after currentSourceId changes.
    !!item.taskId && (detail.invocations??[]).some(run=>run.conversationId===source.conversationId && run.memberId===memberId &&
      run.roomMember?.id===item.owner.instanceId && run.roomMember?.generation===item.owner.generation &&
      run.taskBindings?.some(binding=>binding.taskId===item.taskId) &&
      (detail.contracts??[]).some(contract=>contract.invocationId===run.id && contract.primarySourceId===source.id))
  )))
    .map(memberId=>{
      const delivery=detail.deliveries.find(row=>row.sourceId===source.id && row.memberId===memberId);
      const state=source.withdrawnAt || delivery?.status==='withdrawn'?'withdrawn':delivery?.status==='held'?'held':delivery?.status==='pending'?'pending':'unknown';
      return {memberId,state,reason:delivery?.holdReason};
    });
}
