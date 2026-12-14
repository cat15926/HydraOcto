import assert from 'node:assert/strict';
import test from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {ConversationDetail,SourceWork,Member} from '../shared/collaboration.js';
import {freezeComposerMessage,sameComposerMessage,isSentDraft,clearSavedSentDraft,readGuardReceipt,readPersistedGuardReceipt,guardUnavailableReason,guardedRecipientsPending,type ComposerSnapshot} from '../web/composer-send.js';
const draft:ComposerSnapshot={draftId:'first',draft:' 核对订单 ',attachmentIds:['a'],privateTo:[],responsibilityGuard:true,replyTo:'message'};
const source={id:'source',conversationId:'room',kind:'user',content:'核对订单',responsibilityGuard:'required-v1',requestedTargets:['claude','codex']} as SourceWork;
const detail={conversation:{id:'room'},sources:[source],deliveries:[{sourceId:'source',memberId:'claude',status:'pending'},{sourceId:'source',memberId:'codex',status:'held',holdReason:'账户暂不可用'}],obligations:[]} as unknown as ConversationDetail;

test('failed-send retry freezes the exact choice, recipients, attachments and reference',()=>{
  const current={...draft,attachmentIds:[...draft.attachmentIds],privateTo:['claude']};
  const frozen=freezeComposerMessage(current,'request','create');
  current.attachmentIds.push('new-file');current.privateTo.push('codex');
  assert.deepEqual(frozen.attachmentIds,['a']);assert.deepEqual(frozen.privateTo,['claude']);
  assert.equal(frozen.responsibilityGuard,true);assert.equal(frozen.replyTo,'message');
  assert.equal(sameComposerMessage(frozen,{...draft,privateTo:['claude']}),true);
  assert.equal(sameComposerMessage(frozen,{...draft,privateTo:['claude'],responsibilityGuard:false}),false);
  assert.equal(sameComposerMessage(frozen,current),false);
  assert.equal(frozen.requestId,'request');assert.equal(frozen.createId,'create');
});
test('late success clears only the sent draft, including after leaving and returning',()=>{
  const original={...draft};const newer={...draft,draftId:'later',responsibilityGuard:false};
  const saved=new Map<string|undefined,ComposerSnapshot>([['original',original],['other',newer]]);
  clearSavedSentDraft(saved,'original','first');assert.equal(saved.has('original'),false);assert.equal(saved.get('other'),newer);
  saved.set('original',newer);clearSavedSentDraft(saved,'original','first');assert.equal(saved.get('original'),newer);
  assert.equal(isSentDraft(newer,'first'),false);assert.equal(isSentDraft(original,'first'),true);
});
test('equal text does not authorize clearing a later attachment, reference or choice edit',()=>{
  for(const change of [{attachmentIds:['later']},{replyTo:'later'},{responsibilityGuard:false},{draft:' 核对订单 '}]) {
    const later={...draft,...change,draftId:'changed'};
    assert.equal(isSentDraft(later,draft.draftId),false);
  }
});
test('only an exact source or project-intent acknowledgement confirms the requirement',()=>{
  assert.deepEqual(readGuardReceipt({source},'room','核对订单'),{kind:'source',id:'source'});
  assert.deepEqual(readGuardReceipt({intent:{...source,id:'intent'}},'room','核对订单'),{kind:'intent',id:'intent'});
  for(const invalid of [{...source,responsibilityGuard:undefined},{...source,conversationId:'other'},{...source,content:'另一条'},{...source,id:''}])
    assert.equal(readGuardReceipt({source:invalid},'room','核对订单'),undefined);
  for(const result of [undefined,{},'ok',{replayed:true},{source:{id:'source'}}])assert.equal(readGuardReceipt(result,'room','核对订单'),undefined);
});
test('unsupported service and scope are explicit; no assumption from an API account',()=>{
  const base={supported:true,privateTo:[],selected:'room',loaded:true,mode:'continuous',content:'请核查'};
  assert.equal(guardUnavailableReason(base),undefined);
  assert.match(guardUnavailableReason({...base,supported:undefined})!,/未提供责任保障/);
  assert.match(guardUnavailableReason({...base,supported:false})!,/保留草稿/);
  assert.match(guardUnavailableReason({...base,privateTo:['claude']})!,/暂不支持私聊/);
  assert.match(guardUnavailableReason({...base,mode:'legacy'})!,/持续协作会话/);
  assert.match(guardUnavailableReason({...base,imported:true})!,/导入会话/);
  assert.match(guardUnavailableReason({...base,content:' '})!,/填写本条任务/);
  assert.match(guardUnavailableReason({...base,loaded:false})!,/读取会话/);
  assert.equal(guardUnavailableReason({...base,selected:undefined,loaded:false,mode:undefined}),undefined);
});
test('pending requirements remain independent per recipient and stop duplicating seeded roots',()=>{
  assert.deepEqual(guardedRecipientsPending(source,detail),[{memberId:'claude',state:'pending',reason:undefined},{memberId:'codex',state:'held',reason:'账户暂不可用'}]);
  const seeded={...detail,obligations:[{id:'root',conversationId:'room',originSourceId:'source',owner:{memberId:'claude'}},{id:'unrelated',conversationId:'room',originSourceId:'other',owner:{memberId:'codex'}}]} as ConversationDetail;
  assert.deepEqual(guardedRecipientsPending(source,seeded),[{memberId:'codex',state:'held',reason:'账户暂不可用'}]);
  seeded.obligations!.push({...seeded.obligations![0]!,id:'codex-root',owner:{...seeded.obligations![0]!.owner,memberId:'codex'}});
  assert.deepEqual(guardedRecipientsPending(source,seeded),[]);
  assert.deepEqual(guardedRecipientsPending({...source,responsibilityGuard:undefined},detail),[]);
  assert.deepEqual(guardedRecipientsPending({...source,kind:'a2a'},detail),[]);
  assert.deepEqual(guardedRecipientsPending({...source,requestedTargets:[]},detail),[{memberId:'',state:'pending',reason:'等待确定可用的接收成员'}]);
});
test('withdrawn guarded sources are never presented as an accepted execution',()=>{
  const rows=guardedRecipientsPending({...source,withdrawnAt:'now'},detail);
  assert.equal(rows.length,2);assert.ok(rows.every(row=>row.state==='withdrawn'));
});
test('compact guard and pending UI keep native keyboard controls and honest queue wording',async()=>{
  const vite=await createServer({server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try{
    const {ResponsibilityGuard,GuardPendingReceipt}=await vite.ssrLoadModule('/ResponsibilityGuard.tsx');
    const html=renderToStaticMarkup(createElement(ResponsibilityGuard,{checked:false,onChange:()=>{}}));
    assert.match(html,/name="responsibilityGuard"/);assert.match(html,/type="checkbox"/);assert.match(html,/aria-label="责任保障说明"/);
    assert.match(html,/平台先登记任务责任/);assert.match(html,/下一轮发送/);assert.doesNotMatch(html,/checked=""/);
    const unavailable=renderToStaticMarkup(createElement(ResponsibilityGuard,{checked:false,unavailable:'未提供责任保障',onChange:()=>{}}));
    assert.match(unavailable,/disabled=""/);
    const selected=renderToStaticMarkup(createElement(ResponsibilityGuard,{checked:true,unavailable:'未提供责任保障',onChange:()=>{}}));
    assert.match(selected,/checked=""/);assert.doesNotMatch(selected,/disabled=""/);
    const members=[{id:'claude',name:'Claude'},{id:'codex',name:'Codex'}] as Member[];
    const pending=renderToStaticMarkup(createElement(GuardPendingReceipt,{source,detail,members,onQueue:()=>{}}));
    assert.match(pending,/责任保障 · 待接单/);assert.match(pending,/暂缓/);assert.match(pending,/账户暂不可用/);assert.match(pending,/查看投递/);
    assert.doesNotMatch(pending,/已接单|已建责|执行成功/);
    const plain=renderToStaticMarkup(createElement(GuardPendingReceipt,{source:{...source,responsibilityGuard:undefined},detail,members,onQueue:()=>{}}));
    assert.equal(plain,'');
  }finally{await vite.close();}
});

test('real store source receipts with uploaded material and quoted messages confirm without duplicate sending',()=>{
  const owner=new Store(':memory:');
  try {
    const store=new CollaborationStore(owner,{atomicFollowup:true});
    const room=store.create({title:'原文与上下文',requestId:'room',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
    store.send(room,{requestId:'reference',content:'用于引用的旧结论'});
    const reference=store.detail(room).messages.find(row=>row.author==='user')!;
    const attachment=store.workbench.upload(room,{requestId:'file',name:'result.txt',mediaType:'text/plain',base64:Buffer.from('测试通过两项，失败一项').toString('base64')}).result;
    for(const [name,extra] of [['attachment',{attachmentIds:[attachment.id]}],['reply',{replyTo:reference.id}],['both',{attachmentIds:[attachment.id],replyTo:reference.id}]] as const) {
      const content='@Codex 核对这份结果 '+name;
      const response=store.send(room,{requestId:name,content,responsibilityGuard:true,...extra});
      assert.notEqual(response.source.content,content);assert.equal(response.source.routingContent,content);
      assert.deepEqual(readGuardReceipt(response,room,content),{kind:'source',id:response.source.id});
      const persisted=store.detail(room);
      assert.deepEqual(readPersistedGuardReceipt(persisted,{source:{id:response.source.id}},room,content),{kind:'source',id:response.source.id});
      assert.equal(readPersistedGuardReceipt({...persisted,messages:persisted.messages.filter(row=>row.sourceId!==response.source.id)},response,room,content),undefined);
      assert.equal(readPersistedGuardReceipt(persisted,response,'other',content),undefined);
      assert.equal(readPersistedGuardReceipt(persisted,response,room,content+'更改'),undefined);
      assert.equal(readGuardReceipt({source:{...response.source,routingContent:'另一请求'}},room,content),undefined);
    }
    assert.equal(store.detail(room).invocations.length,0);
  }finally{owner.close();}
});

test('reused roots suppress pending only for the exact source, room, member and admitted task binding',()=>{
  const root={id:'reused',conversationId:'room',originSourceId:'older-source',currentSourceId:'source',taskId:'task',owner:{memberId:'claude',instanceId:'instance',generation:1}};
  const reused={...detail,obligations:[root]} as unknown as ConversationDetail;
  assert.deepEqual(guardedRecipientsPending(source,reused).map(row=>row.memberId),['codex']);
  const advanced={...reused,obligations:[{...root,currentSourceId:'later-source'}],invocations:[{id:'admitted',conversationId:'room',memberId:'claude',roomMember:{id:'instance',generation:1},taskBindings:[{taskId:'task'}]}],contracts:[{invocationId:'admitted',primarySourceId:'source'}]} as unknown as ConversationDetail;
  assert.deepEqual(guardedRecipientsPending(source,advanced).map(row=>row.memberId),['codex']);
  for(const change of [{conversationId:'other'},{memberId:'codex'},{roomMember:{id:'other-instance',generation:1}},{taskBindings:[{taskId:'unrelated'}]}]) {
    const wrong={...advanced,invocations:[{...advanced.invocations[0]!,...change}]} as ConversationDetail;
    assert.deepEqual(guardedRecipientsPending(source,wrong).map(row=>row.memberId),['claude','codex']);
  }
  assert.deepEqual(guardedRecipientsPending(source,{...advanced,contracts:[]}).map(row=>row.memberId),['claude','codex']);
});
