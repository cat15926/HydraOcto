import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { Obligation } from '../shared/obligations.js';

// These are deterministic domain tests with synthetic acceptance/exit evidence,
// not evidence of a real model choosing a tool from a natural request.
function fixture(options: {atomic?:boolean; path?:string; workspace?:string} = {}) {
  const owner = new Store(options.path ?? ':memory:');
  const store = new CollaborationStore(owner, {
    atomicFollowup: options.atomic ?? true, workspace: options.workspace,
    projectWorkAvailability: () => ({available:true}),
  });
  const room = store.create({requestId:randomUUID(),title:'25-A 合成契约验收',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const start = () => {
    const run = store.admitNext()!.invocations[0]!;
    store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_contract_test'}});
    return run.id;
  };
  const ask = (content='@Codex 请同伴核对材料并向我汇报。') => {
    store.send(room.id,{requestId:randomUUID(),content}); return start();
  };
  const finish = (id:string,content='本轮处理结束。') => {
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded',content);
  };
  const tool = (id:string,name:string,args:Record<string,unknown>,callId=randomUUID()) =>
    store.obligations.tool(id,name,name==='obligation_wait' && store.contract(id).waitPresentationPolicy ? {plan:{currentStatus:'已完成当前核对，等待后续材料',resumeAction:'核对最新材料并按原标准汇报',deadlineBasis:'member_checkpoint',deadlineReason:'一分钟后再次核查本次隔离样例'},...args}:args,callId) as {obligation:Obligation; actionId?:string; obligationId?:string;waitId?:string;state?:string};
  const read = (id:string) => store.obligations.list(room.id).find(o=>o.id===id)!;
  return {owner,store,room,start,ask,finish,tool,read};
}

const request = () => ({targets:['claude'],content:'核对材料中的两个日期并回报。',
  delivery:{goal:'交付原始材料核对结论',acceptance:'说明两个日期及是否相符'}});

function snapshot(owner:Store) {
  const tables = owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all();
  return Object.fromEntries(tables.map(row=>{
    const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);
    return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
  }));
}

for (const useTool of [false,true]) test('25-A single-member '+(useTool?'tool use':'answer')+' creates no follow-up or second execution',()=>{
  const h=fixture();
  try {
    const run=h.ask(useTool?'@Codex 查一下订单数量。':'@Codex 解释升序。');
    assert.equal(h.store.contract(run).followupPolicy,'atomic-followup-v1');
    if(useTool)h.store.recordEvidence(run,{kind:'tool',detail:{name:'synthetic_database_read',state:'completed',count:17}});
    h.finish(run,useTool?'查询得到 17 条。':'升序是从小到大。');
    h.store.obligations.reconcile();h.store.obligations.reconcile();
    const d=h.store.detail(h.room.id);
    assert.equal(d.sources.length,1);assert.equal(d.invocations.length,1);
    assert.deepEqual(d.obligations,[]);assert.equal(d.tasks?.length,0);
    assert.equal(h.store.admitNext(),undefined);
  } finally {h.owner.close();}
});

test('25-A one collaboration call atomically records the root, child, task and exact source',()=>{
  const h=fixture();
  try {
    const run=h.ask(), receipt=h.store.requestCollaboration(run,'one-action',request());
    const roots=h.store.obligations.list(h.room.id).filter(o=>!o.parentId);
    assert.equal(roots.length,1);const root=roots[0]!;
    const child=h.store.obligations.list(h.room.id).find(o=>o.parentId===root.id)!;
    assert.ok(child);assert.equal(receipt.obligationId,root.id);assert.equal(receipt.childId,child.id);
    assert.ok(receipt.actionId);assert.equal(receipt.sourceId,child.originSourceId);
    assert.equal(root.originSourceId,h.store.contract(run).primarySourceId);
    assert.equal(child.originInvocationId,run);assert.deepEqual(child.returnTo,root.owner);
    assert.equal(root.state,'delegated');assert.equal(root.goal,request().delivery.goal);
    assert.equal(h.store.tasks.getTask(root.taskId!).ownerMemberId,'codex');
    const d=h.store.detail(h.room.id), source=d.sources.find(s=>s.id===receipt.sourceId)!;
    assert.equal(source.kind,'a2a');assert.equal(source.parentInvocationId,run);
    assert.deepEqual(source.requestedTargets,['claude']);assert.equal(source.authorMemberId,'codex');
    assert.equal(d.deliveries.filter(x=>x.sourceId===source.id).length,1);
    assert.equal(d.messages.filter(x=>x.sourceId===source.id).length,1);
    assert.deepEqual(child.versionBasis,{kind:'request',sourceId:source.id,revision:source.revision,digest:h.store.sourceDigest(source)});
    assert.ok(child.version);assert.notEqual(child.versionBasis?.kind,'project_snapshot');
    // Recover the acknowledged action after a hypothetical lost tool response.
    const listed=h.store.obligations.tool(run,'obligation_list',{},'recover-action') as {actions:Record<string,unknown>[]};
    const recovered=listed.actions.find(a=>a.actionId===receipt.actionId)!;
    assert.ok(recovered);assert.equal(recovered.obligationId,root.id);assert.equal(recovered.childId,child.id);
    assert.equal(recovered.sourceId,source.id);assert.equal(recovered.version,child.version);
    assert.deepEqual(recovered.versionBasis,child.versionBasis);
  } finally {h.owner.close();}
});

test('25-A exact replay returns the original receipt; another call cannot duplicate outstanding work',()=>{
  const h=fixture();
  try {
    const run=h.ask(), args=request(), first=h.store.requestCollaboration(run,'same-call',args), saved=snapshot(h.owner);
    const again=h.store.requestCollaboration(run,'same-call',args);
    assert.equal(first.replayed,false);assert.equal(again.replayed,true);
    assert.equal(again.actionId,first.actionId);assert.equal(again.childId,first.childId);
    assert.deepEqual(snapshot(h.owner),saved);
    assert.throws(()=>h.store.requestCollaboration(run,'same-call',{...args,content:'不同的工作。'}));
    assert.throws(()=>h.store.requestCollaboration(run,'different-call',args));
    assert.deepEqual(snapshot(h.owner),saved);
  } finally {h.owner.close();}
});

test('25-A an existing root is selected only through the current source and keeps its goal',()=>{
  const h=fixture();
  try {
    const run=h.ask(), root=h.tool(run,'obligation_open',{goal:'保持原目标'}).obligation;
    const before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'rewrite-goal',request()));
    assert.deepEqual(snapshot(h.owner),before);
    const args={...request(),delivery:{acceptance:'核对日期',version:'材料 V1'}};
    const receipt=h.store.requestCollaboration(run,'select-existing',args);
    assert.equal(receipt.obligationId,root.id);
    assert.equal(h.read(root.id).goal,'保持原目标');
    assert.equal(h.store.obligations.list(h.room.id).filter(o=>!o.parentId).length,1);
    assert.equal(h.read(receipt.childId!).version,'材料 V1');
    assert.equal(h.read(receipt.childId!).versionBasis?.kind,'member');
  } finally {h.owner.close();}
});

for (const [name,bad] of [
  ['missing first goal',{targets:['claude'],content:'核对日期',delivery:{acceptance:'两个日期'}}],
  ['missing acceptance',{targets:['claude'],content:'核对日期',delivery:{goal:'完成核对'}}],
  ['missing delivery',{targets:['claude'],content:'核对日期'}],
  ['unknown recipient',{...request(),targets:['not-a-member']}],
  ['self delegation',{...request(),targets:['codex']}],
  ['multiple recipients',{...request(),targets:['claude','codex']}],
  ['forged return identity',{...request(),delivery:{...request().delivery,returnTo:'other'}}],
] as const) test('25-A invalid '+name+' leaves every collaboration table unchanged',()=>{
  const h=fixture();
  try {
    const run=h.ask(), before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'invalid',bad as any));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

test('25-A a failure at the final collaboration message rolls back the already-created root and child',()=>{
  const h=fixture();
  try {
    const run=h.ask(), before=snapshot(h.owner);
    h.owner.db.exec("CREATE TEMP TRIGGER atomic_tail_failure BEFORE INSERT ON cc_messages WHEN json_extract(NEW.value,'$.author')='member' BEGIN SELECT RAISE(ABORT,'injected atomic tail failure'); END");
    assert.throws(()=>h.store.requestCollaboration(run,'tail',request()),/injected atomic tail failure/);
    assert.deepEqual(snapshot(h.owner),before);
    h.owner.db.exec('DROP TRIGGER atomic_tail_failure');
    const receipt=h.store.requestCollaboration(run,'tail',request());
    assert.equal(receipt.replayed,false);assert.ok(receipt.childId);
  } finally {h.owner.close();}
});

test('25-A an unrelated request cannot borrow a waiting root or select it as the latest room task',()=>{
  const h=fixture();
  try {
    const run=h.ask(), waiting=h.tool(run,'obligation_wait',{goal:'等待原材料',condition:'materials:one',deadline:new Date(Date.now()+60000).toISOString()}).obligation;
    h.finish(run,'等待原材料。');
    const next=h.ask('@Codex 请同伴核对另一份材料。'), before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(next,'borrow',{...request(),delivery:{obligationId:waiting.id,acceptance:'核对',version:'v1'}}));
    assert.deepEqual(snapshot(h.owner),before);
    const receipt=h.store.requestCollaboration(next,'new-root',request());
    assert.notEqual(receipt.obligationId,waiting.id);
    assert.equal(h.read(waiting.id).state,'waiting');
    assert.equal(h.store.obligations.list(h.room.id).filter(o=>!o.parentId).length,2);
  } finally {h.owner.close();}
});

test('25-A ambiguous source bindings fail closed instead of selecting the first root',()=>{
  const h=fixture();
  try {
    const run=h.ask(), root=h.tool(run,'obligation_open',{goal:'原责任'}).obligation;
    // Deliberately import an inconsistent legacy binding; the resolver must not guess.
    const {taskId:ignored,...other}=root;const copy={...other,id:randomUUID()};
    h.owner.db.prepare('INSERT INTO cc_obligations(id,conversation_id,value) VALUES(?,?,?)').run(copy.id,h.room.id,JSON.stringify(copy));
    h.owner.db.prepare('INSERT INTO cc_obligation_sources(source_id,obligation_id) VALUES(?,?)').run(root.currentSourceId,copy.id);
    const before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'ambiguous',{...request(),delivery:{acceptance:'核对'}}));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

test('25-A an explicit root from another room cannot be borrowed',()=>{
  const h=fixture();
  try {
    const original=h.ask(),root=h.tool(original,'obligation_wait',{goal:'等待原材料',condition:'material:original',deadline:new Date(Date.now()+60000).toISOString()}).obligation;
    h.finish(original);
    const other=h.store.create({requestId:randomUUID(),title:'另一间隔离房间',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
    h.store.send(other.id,{requestId:randomUUID(),content:'@Codex 请同伴核对另一份材料。'});
    const run=h.start(),before=snapshot(h.owner);
    assert.notEqual(h.store.invocation(run).roomMember!.instanceId,root.owner.instanceId);
    assert.throws(()=>h.store.requestCollaboration(run,'cross-room',{...request(),delivery:{obligationId:root.id,acceptance:'核对日期'}}));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

test('25-A a child assignee cannot open a recursive root by changing the declared goal',()=>{
  const h=fixture();
  try {
    const original=h.ask(),receipt=h.store.requestCollaboration(original,'initial',request());
    h.finish(original);const peer=h.start(),before=snapshot(h.owner);
    assert.equal(h.store.invocation(peer).memberId,'claude');
    assert.throws(()=>h.store.requestCollaboration(peer,'recursive',{targets:['codex'],content:'继续帮我核对',delivery:{goal:'伪造另一项主责任',acceptance:'核对日期'}}));
    assert.throws(()=>h.store.requestCollaboration(peer,'borrow-child',{targets:['codex'],content:'继续帮我核对',delivery:{obligationId:receipt.childId,acceptance:'核对日期'}}));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

test('25-A retiring the exact member instance prevents an old invocation from opening responsibility',()=>{
  const h=fixture();
  try {
    const run=h.ask(), original=h.store.invocation(run).roomMember!;
    h.store.roomMembers.sync(h.room.id,['claude']);h.store.roomMembers.sync(h.room.id,['codex','claude']);
    assert.notEqual(h.store.roomMembers.resolve(h.room.id,'codex')!.generation,original.generation);
    const before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'stale-instance',request()));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

for(const personal of [false,true])test('25-A atomic creation preserves the original user acceptance boundary: '+personal,()=>{
  const h=fixture();
  try {
    const run=h.ask(personal?'@Codex 请同伴核对，最终交我亲自验收。':'@Codex 请同伴核对，最后向我汇报。');
    const receipt=h.store.requestCollaboration(run,'approval',request()),root=h.read(receipt.obligationId!);
    assert.equal(root.acceptBy,personal?'user':'delivery');
    assert.equal(!!root.userAcceptance,personal);
  } finally {h.owner.close();}
});

test('25-A a project review cannot substitute a request revision for a real tested snapshot',()=>{
  const dir=mkdtempSync(join(tmpdir(),'atomic-project-')),workspace=join(dir,'work');mkdirSync(workspace);writeFileSync(join(workspace,'sample.txt'),'original');
  const h=fixture({workspace});
  try {
    const p=h.store.workbench.previewWorkspace(h.room.id,{path:workspace,mode:'project-work',reviewMode:'project'});
    h.store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},h.room.id);
    const submitted=h.store.projects.submit(h.room.id,{requestId:randomUUID(),content:'@Codex 修改文件并请同伴评审。'});
    assert.ok('source' in submitted && submitted.source.projectWork);
    const run=h.start(),before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'no-snapshot',{...request(),projectReview:{paths:['sample.txt']}}));
    assert.deepEqual(snapshot(h.owner),before);
    assert.throws(()=>h.store.requestCollaboration(run,'invented-snapshot',{...request(),projectReview:{paths:['sample.txt']},delivery:{...request().delivery,version:'a'.repeat(64)}}));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();rmSync(dir,{recursive:true,force:true});}
});

test('25-A a first wait is atomic and exact replay does not create a second timer',()=>{
  const h=fixture();
  try {
    const run=h.ask('@Codex 稍后提醒我核对材料。'), args={goal:'按时提醒',kind:'timer',condition:'提醒核对',deadline:new Date(Date.now()+60000).toISOString()};
    const first=h.tool(run,'obligation_wait',args,'same-wait'), before=snapshot(h.owner);
    const again=h.tool(run,'obligation_wait',args,'same-wait');
    assert.equal(first.actionId,first.waitId);assert.equal(first.waitId,first.obligation.wait!.id);
    assert.equal(first.obligationId,first.obligation.id);assert.equal(first.state,'waiting');
    assert.deepEqual(again,first);assert.deepEqual(snapshot(h.owner),before);
    assert.throws(()=>h.tool(run,'obligation_wait',{...args,condition:'另一项提醒'},'same-wait'));
    assert.throws(()=>h.tool(run,'obligation_wait',args,'new-call'));
    assert.deepEqual(snapshot(h.owner),before);
    assert.equal(h.store.obligations.list(h.room.id).length,1);
    assert.deepEqual(first.obligation.wait?.returnTo,first.obligation.owner);
    const listed=h.store.obligations.tool(run,'obligation_list',{},'recover-wait') as {actions:Record<string,unknown>[]};
    const recovered=listed.actions.find(a=>a.actionId===first.actionId)!;
    assert.ok(recovered);assert.equal(recovered.waitId,first.waitId);assert.equal(recovered.obligationId,first.obligationId);
    assert.equal(recovered.sourceId,h.store.contract(run).primarySourceId);
    assert.equal(recovered.condition,args.condition);assert.equal(recovered.deadline,args.deadline);
  } finally {h.owner.close();}
});

for(const bad of [
  {goal:'等材料',condition:'result',deadline:'invalid'},
  {goal:'等材料',condition:'result',deadline:new Date(0).toISOString()},
  {goal:'等 CI',condition:'ci:invented',kind:'event',deadline:new Date(Date.now()+60000).toISOString()},
  {condition:'result',deadline:new Date(Date.now()+60000).toISOString()},
])test('25-A rejected first waiting action rolls back any new task and root: '+JSON.stringify(bad),()=>{
  const h=fixture();
  try {
    const run=h.ask(),before=snapshot(h.owner);
    assert.throws(()=>h.tool(run,'obligation_wait',bad));
    assert.deepEqual(snapshot(h.owner),before);
  } finally {h.owner.close();}
});

test('25-A cancelling a registered wait preserves cancellation against a late event',async()=>{
  const h=fixture();
  try {
    const run=h.ask(), waiting=h.tool(run,'obligation_wait',{goal:'跟进材料',condition:'material:receipt',deadline:new Date(Date.now()+60000).toISOString()}).obligation;
    h.finish(run,'等待材料。');
    await h.store.obligations.decide(h.room.id,waiting.id,{requestId:'cancel-root',expectedRevision:waiting.revision,decision:'cancel'});
    assert.throws(()=>h.store.obligations.signal(h.room.id,waiting.id,{requestId:'late-event',expectedRevision:waiting.revision,waitId:waiting.wait!.id,condition:waiting.wait!.condition,summary:'迟到材料'}));
    h.store.obligations.reconcile();
    assert.equal(h.read(waiting.id).state,'cancelled');assert.equal(h.store.admitNext(),undefined);
    assert.equal(h.store.detail(h.room.id).sources.filter(s=>s.kind==='job_result').length,0);
  } finally {h.owner.close();}
});

test('25-A old frozen sources retain the two-step contract even when the feature is enabled',()=>{
  const h=fixture();
  try {
    const {source}=h.store.send(h.room.id,{requestId:'old-source',content:'@Codex 按原约定核对。'});
    delete source.followupPolicy;h.store.visibility.put('cc_sources',source);
    const run=h.start();assert.equal(h.store.contract(run).followupPolicy,undefined);
    const before=snapshot(h.owner);
    assert.throws(()=>h.store.requestCollaboration(run,'new-shape',request()));
    assert.throws(()=>h.tool(run,'obligation_wait',{goal:'旧执行不增权',condition:'ready',deadline:new Date(Date.now()+60000).toISOString()}));
    assert.deepEqual(snapshot(h.owner),before);
    const old=h.store.requestCollaboration(run,'old-a2a',{targets:['claude'],content:'原来的普通请求。'});
    assert.ok(old.sourceId);assert.equal(old.childId,undefined);assert.equal(h.store.obligations.list(h.room.id).length,0);
    const listed=h.store.obligations.tool(run,'obligation_list',{},'old-list') as Record<string,unknown>;
    assert.equal('actions' in listed,false);
  } finally {h.owner.close();}
});

test('25-A a persisted new responsibility keeps its return policy after configuration is disabled',()=>{
  const dir=mkdtempSync(join(tmpdir(),'atomic-restart-')),path=join(dir,'test.sqlite'),h=fixture({path});
  let closed=false;
  try {
    const run=h.ask(),receipt=h.store.requestCollaboration(run,'persist',request());h.finish(run);
    const peer=h.start(),child=h.read(receipt.childId!);
    assert.equal(h.store.contract(peer).followupPolicy,'atomic-followup-v1');
    h.tool(peer,'obligation_report',{obligationId:child.id,version:child.version,outcome:'passed',summary:'两个日期一致。'});h.finish(peer,'已回报。');
    h.owner.close();closed=true;
    const owner=new Store(path),store=new CollaborationStore(owner,{atomicFollowup:false});
    try {
      store.obligations.reconcile();store.obligations.reconcile();
      const returned=store.admitNext()!.invocations[0]!;
      assert.equal(returned.memberId,'codex');assert.equal(store.contract(returned.id).followupPolicy,'atomic-followup-v1');
      assert.equal(store.detail(h.room.id).sources.filter(s=>s.kind==='job_result').length,1);
    } finally {owner.close();}
  } finally {if(!closed)h.owner.close();rmSync(dir,{recursive:true,force:true});}
});
