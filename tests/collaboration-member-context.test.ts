import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { memberContextTool, memberContextToolAllowed, runtimeMemberContextMode, validateMemberContext } from '../server/collaboration/member-context.js';
import { createCollaborationRuntime } from '../server/collaboration/runtime.js';
import { executeTool, runtimeTools } from '../server/collaboration/runtime-common.js';
import type { Carrier, RuntimeEvent, RuntimeRequest } from '../shared/collaboration.js';

test('ordinary turns keep their contract; a public speaker sees approved wording without any personal factor handle', () => {
  const owner = new Store(':memory:');
  try {
    const store = new CollaborationStore(owner);
    const room = store.create({title:'记录核验', memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    const send = (content:string, publicStatementFor?:string) => {
      store.send(room,{requestId:randomUUID(),content,publicStatementFor});
      const run = store.admitNext()!.invocations[0]!;
      store.startInvocation(run.id);
      store.recordEvidence(run.id,{kind:'accepted',detail:{source:'protocol-fixture'}});
      return run.id;
    };
    const ordinary = send('@Claude 请回答');
    assert.equal(store.contract(ordinary).memberContext,undefined);
    store.recordEvidence(ordinary,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(ordinary,'succeeded','答复');
    const fact = {memberId:'claude',requestId:randomUUID(),content:'private-observation-marker',publicExpression:'I suggest another discussion.'};
    const {factorId,expressionId} = store.factors.issue(room,fact);
    const id = send('@Claude 请谈谈你的观点','claude');
    const record = memberContextTool(store,id,'member_context_read',{},'read');
    assert.deepEqual(record,{factors:[{kind:'expression',content:fact.publicExpression}],obligations:[]});
    assert.throws(()=>memberContextTool(store,id,'member_note_write',{content:'bad'},'bad-note'));
    const visible = JSON.stringify([store.prompt(id), store.input(id)!.manifest,record]);
    assert.ok(visible.includes(fact.publicExpression));
    for (const hidden of [fact.content,factorId,expressionId!]) assert.ok(!visible.includes(hidden));
    store.factors.revoke(room,{requestId:randomUUID(),factorId});
    assert.throws(()=>memberContextTool(store,id,'member_context_read',{},'after-revoke'),/授权/);
  } finally {owner.close();}
});

test('only the private actor may choose from its frozen authorized wording; open discussion exposes just the selected option', () => {
  const owner = new Store(':memory:');
  try {
    const store = new CollaborationStore(owner);
    const room = store.create({title:'审批用语', memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    const begin = (privateTurn:boolean) => {
      store.send(room,{requestId:randomUUID(), content:'@Claude 请给出你的判断', ...(privateTurn ? {privateTo:['claude']} : {publicStatementFor:'claude'})});
      const {id} = store.admitNext()!.invocations[0]!;
      store.startInvocation(id);
      store.recordEvidence(id,{kind:'accepted',detail:{source:'protocol-fixture'}});
      return id;
    };
    const options = ['No conclusion yet.','Review candidate B.'];
    const {factorId} = store.factors.issue(room,{memberId:'claude',requestId:'grant',content:'secret-observation',expressionOptions:options});
    const id = begin(true);
    assert.ok(store.prompt(id).includes(JSON.stringify(options)));
    assert.throws(()=>memberContextTool(store,id,'member_expression_select',{observationId:factorId,choice:3},'out-of-range'));
    assert.throws(()=>memberContextTool(store,id,'member_expression_select',{observationId:factorId,choice:1,content:'leak'},'injected'));
    const selection = memberContextTool(store,id,'member_expression_select',{observationId:factorId,choice:2},'select');
    assert.ok('expressionId' in selection);
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded','secret-observation');
    const preparation = begin(false);
    assert.equal(store.contract(preparation).memberContext!.mode,'private');
    memberContextTool(store,preparation,'member_expression_select',{observationId:factorId,choice:2},'for-this-invitation');
    store.recordEvidence(preparation,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(preparation,'succeeded','secret-observation');
    const next=store.admitNext()!.invocations[0]!.id;
    store.startInvocation(next);
    store.recordEvidence(next,{kind:'accepted',detail:{}});

    assert.throws(()=>memberContextTool(store,next,'member_expression_select',{observationId:factorId,choice:1},'public'));
    const projection = JSON.stringify([store.prompt(next), memberContextTool(store,next,'member_context_read',{},'opened')]);
    assert(store.prompt(next).includes('本次在公开会话发言'));
    assert(!store.prompt(next).includes('本次发言的接收成员为'));
    assert.ok(projection.includes(options[1]!));
    for (const marker of [options[0]!, 'secret-observation',factorId,selection.expressionId]) assert.ok(!projection.includes(marker));
  } finally {owner.close();}
});

test('an oversized personal record fails before sending or storing a truncated prompt', () => {
  const owner = new Store(':memory:');
  try {
    const store = new CollaborationStore(owner);
    const room = store.create({title:'资料预算',memberIds:['claude'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    for (let i=0; i<35; i++) {
      store.factors.issue(room,{memberId:'claude',requestId:'obs-'+i,content:'z'.repeat(3960)});
    }
    store.send(room,{requestId:'check', privateTo:['claude'],content:'请核对全部材料。'});
    const id = store.admitNext()!.invocations[0]!.id;
    assert.throws(()=>store.prepareInput(id),/必须完整提供的成员资料超出上下文预算/);
    assert.ok(!store.input(id));
  } finally {owner.close();}
});

test('a fresh SQLite connection reconstructs the current instance’s pending promise and wait condition only', () => {
  const dir = mkdtempSync(join(tmpdir(),'member-record-'));
  const database = join(dir,'state.sqlite');
  let owner = new Store(database);
  try {
    let store = new CollaborationStore(owner);
    const room = (title:string) => store.create({title,memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    const first = room('一号房间'), second = room('二号房间');
    const begin = (roomId:string, member:string) => {
      store.send(roomId,{requestId:randomUUID(),content:'@'+member+' 核实待办'});
      const run = store.admitNext()!.invocations[0]!;
      store.startInvocation(run.id);
      store.recordEvidence(run.id,{kind:'accepted',detail:{source:'protocol-fixture'}});
      return run;
    };
    const finish = (id:string) => {
      store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
      store.finish(id,'succeeded','等待后续确认。');
    };
    const promise = (roomId:string, member:string, goal:string) => {
      const run = begin(roomId,member);
      const {obligation} = store.obligations.tool(run.id,'obligation_open',{goal},randomUUID()) as {obligation:{id:string}};
      const condition = goal+'-condition';
      store.obligations.tool(run.id,'obligation_wait',{obligationId:obligation.id,condition, deadline:new Date(Date.now()+3_600_000).toISOString()},randomUUID());
      finish(run.id);
      return {id:obligation.id,condition,instanceId:run.roomMember!.id};
    };
    const own = promise(first,'Claude','第一项承诺');
    promise(first,'Codex','其他人的承诺');
    promise(second,'Claude','另一个房间的承诺');
    owner.close();
    owner = new Store(database);
    store = new CollaborationStore(owner);
    const resumed = begin(first,'Claude');
    assert.equal(resumed.roomMember!.id,own.instanceId);
    const record = memberContextTool(store,resumed.id,'member_context_read',{},'read');
    assert.ok('obligations' in record);
    assert.deepEqual(record.obligations.map(o=>[o.id,o.goal,o.state,o.wait]), [[own.id,'第一项承诺','waiting',own.condition]]);
    assert.ok(record.obligations[0]!.revision>1);
    finish(resumed.id);
  } finally {
    owner.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('holding approved wording never takes over normal requests, tracked delegation, consultation or an overdue wake', () => {
  const owner = new Store(':memory:');
  let time = Date.now();
  try {
    const store = new CollaborationStore(owner,{clock:()=>time});
    const expression = 'restricted-expression-marker';
    const room = () => {
      const cid = store.create({title:'协作兼容性',memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
      store.factors.issue(cid,{memberId:'claude',requestId:'grant',content:'private-raw-marker',publicExpression:expression});
      return cid;
    };
    const begin = () => {
      const id = store.admitNext()!.invocations[0]!.id;
      store.startInvocation(id);
      store.recordEvidence(id,{kind:'accepted',detail:{source:'protocol-fixture'}});
      return id;
    };
    const finish = (id:string, text:string) => {
      store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
      store.finish(id,'succeeded',text);
    };
    const check = (id:string, kind:string, name:string) => {
      const contract = store.contract(id);
      assert.equal(store.visibility.primary(id).kind,kind);
      const mode = runtimeMemberContextMode(contract.memberContext);
      assert.notEqual(mode,'writing');
      assert.ok(memberContextToolAllowed(mode,name));
      assert.ok(runtimeTools({...contract,memberContextMode:mode}).some(t=>t.name===name));
      assert.doesNotThrow(()=>validateMemberContext(store,contract));
      assert.ok(!store.prompt(id).includes(expression));
    };
    const cid = room();
    store.send(cid,{requestId:'request',content:'@Claude 稍后提醒我'});
    const id = begin();
    check(id,'user','collaboration_request');
    const root = store.obligations.tool(id,'obligation_open',{goal:'稍后报告'},'open').obligation;
    store.obligations.tool(id,'obligation_wait',{obligationId:root.id,kind:'timer',condition:'到时恢复',deadline:new Date(time+60000).toISOString()},'wait');
    finish(id,'已安排');
    time+=60005;
    store.obligations.reconcile();
    const wake = begin();
    check(wake,'job_result','obligation_deliver');
    store.obligations.tool(wake,'obligation_deliver',{obligationId:root.id,summary:'到时交付。'},'deliver');
    finish(wake,'到时交付。');
    assert.equal(store.obligations.list(cid).find(o=>o.id===root.id)?.state,'delivered');

    const next = room();
    store.send(next,{requestId:'peer-request',content:'@Codex 请找人复核'});
    const author = begin();
    const task = store.obligations.tool(author,'obligation_open',{goal:'复核材料'},'open').obligation;
    store.requestCollaboration(author,'delegate',{targets:['claude'],content:'检查',delivery:{obligationId:task.id,acceptance:'检查通过',version:'v2'}});
    finish(author,'已委托。');
    const peer = begin();
    check(peer,'a2a','obligation_report');
    const child = store.obligations.list(next).find(o=>o.parentId===task.id)!;
    store.obligations.tool(peer,'obligation_report',{obligationId:child.id,version:'v2',outcome:'passed',summary:'核对通过。'},'report');
    finish(peer,'核对通过。');
    const back = begin();
    store.obligations.tool(back,'obligation_review_report',{obligationId:task.id,childId:child.id,reportRevision:1,decision:'accept',reason:'核对报告完整。'},'review');
    store.obligations.tool(back,'obligation_deliver',{obligationId:task.id,summary:'已完成。'},'deliver');
    finish(back,'已完成。');

    const discussion = room();
    store.cooperation.createGroup(discussion,{requestId:'group',targets:['claude','codex'],question:'核对材料'});
    const response = store.admitNext()!.invocations.find(i=>i.memberId==='claude')!;
    check(response.id,'multi_mention','conversation_read');
  } finally {owner.close();}
});

function privateRequest(carrier:Carrier, events:RuntimeEvent[]) {
  const request:RuntimeRequest = {
    invocationId:randomUUID(), conversationId:'fixture-room',cwd:process.cwd(),signal:new AbortController().signal,
    member:{id:'actor',name:'Actor',enabled:true,carrier,accountId:'acc',instructions:''},
    account:{id:'acc',provider:'claude',auth:'cli',name:'Fixture'}, prompt:'private-runtime-marker',
    visibility:{kind:'private',memberIds:['actor']}, memberContextMode:'private',
    onEvent:e=>events.push(e), onToolCall:async()=>{throw new Error('unexpected platform call');},
  };
  return request;
}

test('only an eligible ordinary invocation advertises an independent statement request and cannot mix it with a tracked handoff', async () => {
  const req = privateRequest('claude-cli',[]);
  delete req.memberContextMode;
  delete req.visibility;
  req.toolPolicyVersion = 'cross-action-v1';
  req.obligationPolicy = true;
  req.continuationPolicy = 'durable-v1';
  const args = {targets:[req.member.id],content:'给出公开意见。',publicStatement:true};
  const schema = () => runtimeTools(req).find(t=>t.name==='collaboration_request')!.inputSchema.properties;
  assert.ok(!schema().publicStatement);
  await assert.rejects(executeTool(req,'collaboration_request',args,'old-policy'),/authorized source/);
  req.mayRequestPublicStatement = true;
  assert.deepEqual(schema().publicStatement,{type:'boolean'});
  req.onToolCall = async (_name,input) => input;
  assert.deepEqual(await executeTool(req,'collaboration_request',args,'accepted'),args);
  for (const change of [{targets:['a','b']},{delivery:{}},{projectReview:{}},{publicStatement:'yes'}]) {
    await assert.rejects(executeTool(req,'collaboration_request',{...args,...change},'bad'),/authorized source/);
  }
});

test('private work denies native/host tools and cannot be submitted to an unisolated carrier or a resumed CLI', async () => {
  const runtime = createCollaborationRuntime();
  for (const carrier of ['codex-app-server','hermes-agent','claude-cli'] as const) {
    const events:RuntimeEvent[] = [], request = privateRequest(carrier,events);
    assert.deepEqual(runtimeTools(request).map(t=>t.name),['member_context_read','member_note_write','member_expression_select']);
    await assert.rejects(executeTool(request,'workspace_read',{path:'any'},'bad'));
    await assert.rejects(runtime.invoke(request),/私密工作范围/);
    assert.deepEqual(events.map(e=>e.kind),['not_accepted','transport_settled']);
    assert.ok(!JSON.stringify(events).includes(request.prompt));
  }
  const events:RuntimeEvent[] = [], req = privateRequest('claude-cli',events);
  req.account.auth='api';
  for (const altered of [{nativeSessionId:'old-session'},{projectWork:true},{visibility:{kind:'private' as const,memberIds:['actor','other']}}]) {
    await assert.rejects(runtime.invoke({...req,...altered,invocationId:randomUUID()}),/私密工作范围/);
  }
  assert.ok(events.every(e=>e.kind==='not_accepted'||e.kind==='transport_settled'));
  const writing:RuntimeRequest = {...req, invocationId:randomUUID(), visibility:undefined, memberContextMode:'writing'};
  assert.deepEqual(runtimeTools(writing).map(t=>t.name),['member_context_read']);
  await assert.rejects(executeTool(writing,'collaboration_request',{targets:['other'],content:'test'},'no-forward'));
  await assert.rejects(runtime.invoke({...writing,nativeSessionId:'old-public-session'}),/受限发言/);
});

test('five successive invitations isolate stance, style, receipts and drafts across reopen',()=>{
  const dir=mkdtempSync(join(tmpdir(),'statement-reopen-')),path=join(dir,'state.sqlite');
  let db=new Store(path), store=new CollaborationStore(db);
  try{
    const actor=store.members().find(m=>m.id==='claude')!;
    store.saveMember({...actor,instructions:'INTERNAL-IDENTITY-MARK',publicStyle:'先提问，再陈述结论'});
    const room=store.create({title:'辩论',memberIds:['claude','codex'],defaultMemberId:'claude',requestId:'room'}).conversation.id;
    const raw='备稿-'+randomUUID(),opts=['建议采用方案甲','建议采用方案乙'];
    const {factorId}=store.factors.issue(room,{requestId:'grant',memberId:'claude',content:raw,expressionOptions:opts});
    const begin=()=>{
      const run=store.admitNext()!.invocations[0]!;
      store.startInvocation(run.id);
      store.recordEvidence(run.id,{kind:'accepted',detail:{}});
      return run.id;
    };
    const end=(id:string,content:string)=>{
      store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true}});
      store.finish(id,'succeeded',content);
    };
    let previous='';
    for(let round=1;round<=5;round++){
      const request={requestId:'round-'+round,content:'请陈述第'+round+'轮观点',publicStatementFor:'claude'};
      const invite=store.send(room,request).source.id;
      const decision=begin();
      assert(store.prompt(decision).includes(raw));
      const choice=round%2+1;
      memberContextTool(store,decision,'member_expression_select',{observationId:factorId,choice},'select');
      assert.throws(()=>memberContextTool(store,decision,'member_expression_select',{observationId:factorId,choice:3-choice},'conflict'));
      end(decision,raw);
      if(round===2){db.close();db=new Store(path);store=new CollaborationStore(db);}
      const writer=begin(),record=memberContextTool(store,writer,'member_context_read',{},'read');
      assert.deepEqual(record,{factors:[{kind:'expression',content:opts[choice-1]}],obligations:[]});
      const prompt=store.prompt(writer);
      assert(prompt.includes('先提问，再陈述结论'));
      assert(!prompt.includes('INTERNAL-IDENTITY-MARK') && !prompt.includes(raw) && !prompt.includes(factorId));
      if(previous)assert(prompt.includes(previous));
      previous='第'+round+'轮原话：'+opts[choice-1];
      store.recordEvidence(writer,{kind:'text',detail:{text:'未发布草稿'}});
      end(writer,previous);
      const receipt=store.factors.statementReceipt(invite)!;
      assert.equal(store.visibility.observer(room).messages.find(m=>m.id===receipt.message_id)?.content,previous);
      store.finish(writer,'succeeded',previous);
      assert.equal(store.send(room,request).source.id,invite);
      assert.equal(store.admitNext(),undefined);
    }
    const exposed=JSON.stringify([store.visibility.observer(room),store.detail(room).evidence]);
    for(const marker of [raw,factorId,'未发布草稿'])assert(!exposed.includes(marker));
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM cc_statement_receipts').get()!.n,5);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('a recipient-limited engineering conclusion cannot be published to the room, and revocation fences a running writer',()=>{
  const db=new Store(':memory:');
  try{
    const s=new CollaborationStore(db);
    const room=s.create({title:'缺陷复核',memberIds:['claude','codex'],defaultMemberId:'claude',requestId:'room'}).conversation.id;
    const claim='只向研发披露的测试结果',raw='客户原始日志-'+randomUUID();
    const {factorId}=s.factors.issue(room,{requestId:'grant',memberId:'claude',content:raw,publicExpression:claim,disclosureTo:['claude','codex']});
    const begin=(restricted:boolean)=>{
      s.send(room,{requestId:randomUUID(),content:'汇报测试结论',publicStatementFor:'claude',...(restricted && {privateTo:['claude','codex']})});
      const {id}=s.admitNext()!.invocations[0]!;
      s.startInvocation(id);s.recordEvidence(id,{kind:'accepted',detail:{}});
      return id;
    };
    const finish=(id:string,text:string)=>{s.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true}});s.finish(id,'succeeded',text);};
    const scoped=begin(true);
    assert(s.prompt(scoped).includes(claim));assert(!s.prompt(scoped).includes(raw));
    finish(scoped,claim);
    const publicId=begin(false);
    assert(!s.prompt(publicId).includes(claim));finish(publicId,'暂不披露');
    assert(!JSON.stringify(s.visibility.observer(room)).includes(claim));
    const revoked=begin(true);s.factors.revoke(room,{requestId:'revoke',factorId});
    assert.throws(()=>finish(revoked,claim),/授权/);
    assert.equal(s.factors.statementReceipt(s.visibility.primary(revoked).id),undefined);
  }finally{db.close();}
});

test('a failed speaker retries the same invitation after restart; the callback survives a second restart',()=>{
 const directory=mkdtempSync(join(tmpdir(),'statement-retry-')),path=join(directory,'state.sqlite');
 let db=new Store(path),s=new CollaborationStore(db);
 const restart=()=>{db.close();db=new Store(path);s=new CollaborationStore(db);};
 try{
  const cid=s.create({title:'日志复核',memberIds:['claude','codex'],defaultMemberId:'codex',requestId:'room'}).conversation.id;
  const raw='日志-'+randomUUID(),options=['版本 B 通过验证','需要提供新版样本'];
  const {factorId}=s.factors.issue(cid,{requestId:'logs',memberId:'claude',content:raw,expressionOptions:options,disclosureTo:['claude','codex']});
  const begin=()=>{const id=s.admitNext()!.invocations[0]!.id;s.startInvocation(id);s.recordEvidence(id,{kind:'accepted',detail:{}});return id;};
  const finish=(id:string,status:'failed'|'succeeded',text:string)=>{
    s.recordEvidence(id,{kind:'process_exit',detail:{code:status==='failed'?1:0,confirmed:true}});s.finish(id,status,text);
  };
  s.send(cid,{requestId:'issue',content:'请安排测试员复核后向我汇报。'});const owner=begin();
  const obligation=s.obligations.tool(owner,'obligation_open',{goal:'修复并公开交付'},'open').obligation;
  const invite=s.requestCollaboration(owner,'ask',{content:'请只向研发同事报告获准的结论。',targets:['claude'],publicStatement:true,statementTo:['codex','claude']});
  finish(owner,'succeeded','已邀请测试员。');
  const audienceHint = '本次发言的接收成员为 ["claude","codex"]。';
  // Persist a preparation using the previous writer's format before admission.
  const pending = s.db.prepare('SELECT decision_source FROM cc_statement_preparations WHERE invitation=?').get(invite.sourceId)!;
  const readPending = () => String(s.db.prepare('SELECT value FROM cc_sources WHERE id=?').get(pending.decision_source)!.value);
  const source = JSON.parse(readPending());
  assert(source.content.includes(audienceHint));
  source.content = source.content.replace(audienceHint + '限定邀请原文：', '公开邀请原文：');
  s.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),pending.decision_source);
  const saved = readPending(); restart();
  const privateId=begin();assert(s.prompt(privateId).includes(raw));
  const request = JSON.parse(s.prompt(privateId).split('本次准确请求：').at(-1)!);
  assert(request.content.includes(audienceHint));assert(!request.content.includes('公开邀请原文'));
  assert.equal(readPending(),saved);
  memberContextTool(s,privateId,'member_expression_select',{observationId:factorId,choice:1},'choice');
  finish(privateId,'succeeded',raw);restart();
  const first=begin();const writerPrompt=s.prompt(first);
  assert(writerPrompt.includes(audienceHint));assert(!writerPrompt.includes('本次在公开会话发言'));
  assert(!writerPrompt.includes(raw));finish(first,'failed','中断草稿');
  assert.equal(s.factors.statementReceipt(invite.sourceId),undefined);restart();
  const retry=begin();assert.deepEqual(memberContextTool(s,retry,'member_context_read',{},'read'),{factors:[{kind:'expression',content:options[0]}],obligations:[]});
  finish(retry,'succeeded',options[0]!);restart();
  assert(s.factors.statementReceipt(invite.sourceId));
  const callback=begin();assert.equal(s.invocation(callback).memberId,'codex');
  assert(s.prompt(callback).includes(options[0]!) && !s.prompt(callback).includes(raw));
  assert.throws(()=>memberContextTool(s,callback,'member_resume_original',{summary:raw},'bad'));
  memberContextTool(s,callback,'member_resume_original',{},'continue');
  finish(callback,'succeeded','已核对结果');restart();
  const publicReturn=begin();
  const publicPrompt=s.prompt(publicReturn);
  assert(!publicPrompt.includes(raw) && !publicPrompt.includes(options[0]!) && publicPrompt.includes('请安排测试员复核后向我汇报'));
  s.obligations.tool(publicReturn,'obligation_deliver',{obligationId:obligation.id,summary:'原委托已完成。'},'deliver');
  finish(publicReturn,'succeeded','原委托已完成。');
  assert.equal(s.obligations.list(cid)[0]!.state,'delivered');assert(!s.admitNext());
  const detail=s.detail(cid);
  assert.equal(detail.messages.filter(m=>m.responseId && m.content===options[0]).length,1);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM cc_expression_decisions').get()!.n,1);
  assert(!JSON.stringify(s.visibility.observer(cid)).includes(options[0]!));
 }finally{db.close();rmSync(directory,{recursive:true,force:true});}
});
