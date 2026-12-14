import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store,AppError} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {runtimeTools,runtimeToolErrorText} from '../server/collaboration/runtime-common.js';
import {sessionFingerprint} from '../server/collaboration/continuity.js';
import {assembleContext,type ContextInput} from '../server/collaboration/context.js';
import {obligationTools,WAIT_PRESENTATION_V2_GUIDANCE} from '../server/collaboration/obligation-tools.js';
import type {RuntimeRequest,NativeSessionIdentity} from '../shared/collaboration.js';
import type {Obligation,ObligationWaitPlan} from '../shared/obligations.js';

// Synthetic deterministic evidence only; these tests do not claim model judgment.
const plan:ObligationWaitPlan={currentStatus:'排序已修复，原测试因审批缺失未通过',
  resumeAction:'读取最新签发材料，重新运行原测试，再按原标准向用户汇报',
  deadlineBasis:'member_checkpoint',deadlineReason:'十分钟后检查是否有新的材料，未到并不表示审批失败'};
function fixture(legacy:boolean|'explicit-v1'=false) {
  const dir=mkdtempSync(join(tmpdir(),'hydra-wait-plan-')),path=join(dir,'test.sqlite');
  let time=Date.parse('2030-01-01T00:00:00Z'),owner=new Store(path),store=new CollaborationStore(owner,{atomicFollowup:true,clock:()=>time});
  const room=store.create({requestId:randomUUID(),title:'等待交互隔离验收',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const sent=store.send(room.id,{requestId:randomUUID(),content:'修复排序，审批材料补齐后重新验证并向我交付。'});
  // Emulate the previous frozen atomic contract, before this additive policy.
  if(legacy){const old={...sent.source};if(legacy==='explicit-v1')old.waitPresentationPolicy='explicit-v1';else delete old.waitPresentationPolicy;
    owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(old),old.id);}
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_wait_presentation'}});return run;};
  const first=start();
  const finish=(id=first.id)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','等待材料变化后继续核查。');};
  const args=()=>({goal:'修复排序且满足原验收条件',condition:'独立业务方签发审批材料',kind:'event',deadline:new Date(time+600000).toISOString(),...((!legacy||legacy==='explicit-v1')&&{plan})});
  const call=(args:Record<string,unknown>,key=randomUUID(),id=first.id)=>store.obligations.tool(id,'obligation_wait',args,key) as {obligation:Obligation;instruction?:string};
  const current=(id:string)=>store.obligations.list(room.id).find(o=>o.id===id)!;
  const signal=(o:Obligation)=>({requestId:randomUUID(),expectedRevision:o.revision,waitId:o.wait!.id,condition:o.wait!.condition,summary:'材料已更新，请重新核查签发者与原测试。'});
  const request=(id=first.id)=>({...store.contract(id),member:store.invocation(id).member}) as unknown as RuntimeRequest;
  return {room,first,start,finish,args,call,current,signal,request,
    get store(){return store;},get owner(){return owner;},advance(){time+=600000;},
    restart(){owner.close();owner=new Store(path);store=new CollaborationStore(owner,{atomicFollowup:false,clock:()=>time});store.recover();},
    close(){owner.close();rmSync(dir,{recursive:true,force:true});}};
}
function snapshot(owner:Store){return ['cc_sources','cc_deliveries','cc_obligations','cc_obligation_sources','cc_ordinary_tasks','cc_commands']
  .map(table=>owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());}

function protocol(waitPresentationPolicy?:'explicit-v1'|'explicit-v2') {
  const base={obligationPolicy:true,continuationPolicy:'durable-v1' as const,
    reportAcceptancePolicy:'owner-review-v1' as const,followupPolicy:'atomic-followup-v1' as const,
    toolPolicyVersion:'cross-action-v1' as const};
  const member={id:'claude',name:'Claude',instructions:'按当前任务工作',carrier:'claude-cli',model:'fixture',accountId:'fixture',enabled:true};
  const input={invocation:{id:'run',member,memberId:member.id,conversationId:'room',batchId:'batch'},
    source:{id:'source',kind:'user',content:'收到新版资料后请核对',conversationId:'room',requestedTargets:[member.id],bindingState:'bound',revision:1},
    batch:{id:'batch',sourceId:'source',targets:[member.id],historyCutoff:0},roster:[member],history:[],crossPolicy:true,...base,waitPresentationPolicy};
  return {tools:obligationTools({...base,waitPresentationPolicy}),context:assembleContext(input as unknown as ContextInput).prompt};
}
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

test('v1 and absent policy preserve the exact pre-v2 tool schemas, descriptions and context',()=>{
  // Frozen before WX-R02 from the prior explicit-v1 implementation, using the
  // deterministic fixture above. These do not depend on local evidence files.
  for(const [policy,toolsHash,contextHash]of [
    [undefined,'672247533532c7535c961020cbdb2facf497b3286acd90da902ed1101d8947e3','2027045cba6026b6d4050ce9982318beb320b9db6117f4aa1a6aed0532149921'],
    ['explicit-v1','4ed28ec8fbe085a73d62d0b195798a6c2cd383ccde6ad40b795b280c8a3ffb54','b5c30ecd6787776093a93963b6b350dcf1a85a9cb61d0e0403d53d0af7eedc0c'],
  ] as const) {
    const p=protocol(policy);assert.equal(sha(JSON.stringify(p.tools)),toolsHash);assert.equal(sha(p.context),contextHash);
  }
});

test('v2 pairs trigger and later work locally, without the legacy timer instruction',()=>{
  const v1=protocol('explicit-v1'),v2=protocol('explicit-v2');
  const oldWait=v1.tools.find(t=>t.name==='obligation_wait')!,wait=v2.tools.find(t=>t.name==='obligation_wait')!;
  assert.deepEqual(wait.inputSchema.required,oldWait.inputSchema.required);
  assert.match(wait.inputSchema.properties.condition.description!,/plan.resumeAction/);
  const planSchema=wait.inputSchema.properties.plan as {properties:Record<string,{description:string}>};
  assert.match(planSchema.properties.resumeAction!.description,/AFTER condition triggers/);
  assert.equal(oldWait.inputSchema.properties.condition.description,undefined);
  assert.ok(wait.description.includes(WAIT_PRESENTATION_V2_GUIDANCE));assert.ok(v2.context.includes(WAIT_PRESENTATION_V2_GUIDANCE));
  assert.doesNotMatch(v2.context,/condition 说明到时应做什么/);assert.match(v1.context,/condition 说明到时应做什么/);
  assert.doesNotMatch(wait.description,/a reminder in condition/);assert.match(oldWait.description,/a reminder in condition/);
  assert.deepEqual(v2.tools.filter(t=>t.name!=='obligation_wait'),v1.tools.filter(t=>t.name!=='obligation_wait'));
});

test('new wait schema and native identity are frozen separately from old atomic sources',()=>{
  const fresh=fixture(),old=fixture(true);
  try {
    const tool=(f:ReturnType<typeof fixture>)=>runtimeTools(f.request()).find(t=>t.name==='obligation_wait')!;
    assert.deepEqual(tool(fresh).inputSchema.required,['condition','deadline','plan']);
    assert.deepEqual(tool(old).inputSchema.required,['condition','deadline']);
    assert.equal(tool(old).inputSchema.properties.plan,undefined);
    assert.match(tool(fresh).description,/do not automatically monitor files/);
    assert.match(tool(fresh).description,/current assessment can be answered/);
    const c=fresh.store.contract(fresh.first.id),identity={fingerprint:'synthetic'} as NativeSessionIdentity;
    assert.equal(c.waitPresentationPolicy,'explicit-v2');
    assert.notEqual(sessionFingerprint(c,identity),sessionFingerprint({...c,waitPresentationPolicy:undefined},identity));
    assert.notEqual(sessionFingerprint(c,identity),sessionFingerprint({...c,waitPresentationPolicy:'explicit-v1'},identity));
    fresh.store.prepareInput(fresh.first.id);
    const input=fresh.store.input(fresh.first.id);
    assert.match(JSON.stringify(input),/resumeAction/);
    assert.match(JSON.stringify(input),/without inventing a business deadline or defaulting to seven days/);
    assert.match(JSON.stringify(input),/普通事件不会自动监测文件|Generic events do not automatically monitor files/);
  } finally {fresh.close();old.close();}
});

for(const policy of [false,'explicit-v1'] as const)
for(const invalid of [undefined,{},[], {...plan,resumeAction:' '},{...plan,deadlineBasis:'seven_days'},
  {...plan,currentStatus:'x'.repeat(2001)},{...plan,issuer:'model'}, {...plan,deadlineReason:42},{...plan,deadlineBasis:['user_deadline']}])
test((policy||'explicit-v2')+' malformed plan rolls back the first responsibility: '+JSON.stringify(invalid)?.slice(0,80),()=>{
  const f=fixture(policy);try{const before=snapshot(f.owner);
    assert.throws(()=>f.call({...f.args(),plan:invalid}),/plan/);
    assert.deepEqual(snapshot(f.owner),before);
  } finally{f.close();}
});

for(const policy of [false,'explicit-v1'] as const)
test((policy||'explicit-v2')+' manual observation resumes original owner once, without claiming verified approval',()=>{
  const f=fixture(policy);try{
    const args=f.args(),receipt=f.call(args,'same'),o=receipt.obligation;
    assert.deepEqual(f.call(args,'same'),receipt);assert.deepEqual(o.wait!.plan,plan);
    assert.match(receipt.instruction!,/普通事件不会自动监测文件|Generic events do not automatically monitor files/);
    assert.match(receipt.instruction!,/补充实际结果/);
    assert.equal(o.state,'waiting');f.finish();f.restart();
    const observation=f.signal(f.current(o.id));f.store.obligations.signal(f.room.id,o.id,observation);
    f.store.obligations.signal(f.room.id,o.id,observation);
    const active=f.current(o.id),source=f.store.detail(f.room.id).sources.find(s=>s.id===active.currentSourceId)!;
    assert.equal(active.state,'open');assert.equal(active.delivery,undefined);
    assert.equal(active.wait!.signal!.origin,'user_observation');
    assert.equal(active.wait!.signal!.summary,observation.summary);
    assert.match(source.content,/用户补充了观察结果，待你核查/);
    assert.doesNotMatch(source.content,/用户已明确确认条件/);
    assert.ok(source.content.includes(plan.resumeAction));assert.match(source.content,/不凭通知认定审批或任务通过/);
    f.restart();f.store.obligations.reconcile();
    const resumed=f.start();assert.equal(resumed.roomMember!.id,o.owner.instanceId);
    assert.equal(resumed.roomMember!.generation,o.owner.generation);
    const expectedPolicy=policy||'explicit-v2';
    assert.equal(o.waitPresentationPolicy,expectedPolicy);
    assert.equal(source.waitPresentationPolicy,expectedPolicy);
    assert.equal(f.store.contract(resumed.id).waitPresentationPolicy,expectedPolicy);
    assert.equal(f.store.admitNext(),undefined);
    assert.equal(f.owner.db.prepare('SELECT count(*) n FROM cc_obligation_wait_wakes').get()!.n,1);
  }finally{f.close();}
});

for(const kind of ['event','timer'])test(kind+' deadline preserves the follow-up plan and cannot imply business success',()=>{
  const f=fixture();try{
    const o=f.call({...f.args(),kind,plan:{...plan,deadlineBasis:'user_deadline',deadlineReason:'用户要求在这个时刻回报当前结果'}}).obligation;
    f.finish();f.advance();f.store.obligations.reconcile();f.store.obligations.reconcile();
    const active=f.current(o.id),source=f.store.detail(f.room.id).sources.find(s=>s.id===active.currentSourceId)!;
    assert.equal(active.wait!.resolution!.kind,kind==='event'?'timeout':'timer');
    assert.equal(active.wait!.signal,undefined);assert.equal(active.delivery,undefined);
    assert.match(source.content,/resumeAction/);assert.match(source.content,/原目标和验收条件保持不变/);
    assert.equal(f.owner.db.prepare('SELECT count(*) n FROM cc_obligation_wait_wakes').get()!.n,1);
  }finally{f.close();}
});

test('cancelled waiting keeps its history and rejects late observations without new execution',async()=>{
  const f=fixture();try{
    const o=f.call(f.args()).obligation;f.finish();
    await f.store.obligations.decide(f.room.id,o.id,{requestId:randomUUID(),expectedRevision:o.revision,decision:'cancel',reason:'不再跟进'});
    const before=snapshot(f.owner);assert.throws(()=>f.store.obligations.signal(f.room.id,o.id,f.signal(o)));
    assert.deepEqual(snapshot(f.owner),before);f.advance();f.store.obligations.reconcile();
    assert.equal(f.current(o.id).state,'cancelled');assert.deepEqual(f.current(o.id).wait!.plan,plan);
    assert.equal(f.store.admitNext(),undefined);
  }finally{f.close();}
});

test('old atomic waiting keeps its schema and stored data across deployment and wake',()=>{
  const f=fixture(true);try{
    const oldTools=runtimeTools(f.request()).filter(t=>t.name.startsWith('obligation_'));const o=f.call(f.args()).obligation;f.finish();f.restart();
    assert.equal(f.current(o.id).wait!.plan,undefined);f.store.obligations.signal(f.room.id,o.id,f.signal(o));
    const resumed=f.start();assert.equal(f.store.contract(resumed.id).waitPresentationPolicy,undefined);
    assert.deepEqual(runtimeTools(f.request(resumed.id)).filter(t=>t.name.startsWith('obligation_')),oldTools);
    assert.equal(f.current(o.id).wait!.signal!.origin,undefined);
  }finally{f.close();}
});

test('safe actionable plan errors reach only the applicable tool contract',()=>{
  const f=fixture(),old=fixture(true);try{
    let error:unknown;try{f.call({...f.args(),plan:undefined});}catch(e){error=e;}
    assert.ok(error instanceof AppError);
    assert.match(runtimeToolErrorText(f.request(),'obligation_wait',error,'generic'),/plan/);
    assert.equal(runtimeToolErrorText(old.request(),'obligation_wait',error,'generic'),'generic');
    assert.equal(runtimeToolErrorText(f.request(),'obligation_deliver',error,'generic'),'generic');
    assert.equal(runtimeToolErrorText(f.request(),'obligation_wait',new Error('/private/secret'),'generic'),'generic');
  }finally{f.close();}
});

for(const policy of [false,'explicit-v1'] as const)
test((policy||'explicit-v2')+' later collaboration inherits the exact policy without repeating the consumed wait plan',()=>{
  const f=fixture(policy);try{
    const o=f.call(f.args()).obligation;f.finish();f.store.obligations.signal(f.room.id,o.id,f.signal(o));
    const author=f.start();
    f.store.requestCollaboration(author.id,randomUUID(),{targets:['claude'],content:'独立核对新版签发材料',delivery:{acceptance:'说明实际签发依据'}});
    f.finish(author.id);const peer=f.start();
    const child=f.store.obligations.list(f.room.id).find(item=>item.parentId===o.id)!;
    const expectedPolicy=policy||'explicit-v2';
    assert.equal(child.waitPresentationPolicy,expectedPolicy);
    assert.equal(f.store.contract(peer.id).waitPresentationPolicy,expectedPolicy);
    f.store.obligations.tool(peer.id,'obligation_report',{obligationId:child.id,version:child.version,outcome:'failed',summary:'新版材料仍未获得有效签发'},randomUUID());
    f.finish(peer.id);
    const root=f.current(o.id),source=f.store.detail(f.room.id).sources.find(s=>s.id===root.currentSourceId)!;
    assert.equal(source.waitPresentationPolicy,expectedPolicy);
    assert.match(source.content,/报告已送达/);assert.doesNotMatch(source.content,/原等待安排/);
    assert.deepEqual(root.wait!.plan,plan); // Historical evidence is retained.
  }finally{f.close();}
});
