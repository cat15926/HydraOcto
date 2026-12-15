import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { mkdir,mkdtemp,realpath,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RuntimeInspection,RuntimeRequest } from '../shared/collaboration.js';
import type { ExecutionCloseReceipt,ManagedJobOwnerReceipt } from '../shared/execution-lifecycle.js';
import { AppError,Store,canonical } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { createExecutionLifecycle } from '../server/collaboration/execution-lifecycle.js';
import { withRuntimeInspection } from '../server/collaboration/inspection.js';

function fixture(path=':memory:',marker=true) {
  const owner=new Store(path),store=new CollaborationStore(owner,{workspace:tmpdir()});
  const room=store.create({requestId:randomUUID(),title:'隔离收尾验证',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const source=store.admitSource({conversationId:room.id,kind:'user',content:'核查合成材料',requestedTargets:['codex'],depth:0,...(marker?{executionClosePolicy:'drain-v1' as const}:{})});
  const invocation=store.admitNext()!.invocations[0]!;
  store.startInvocation(invocation.id);
  const identity={invocationId:invocation.id,contractId:store.contract(invocation.id).id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};
  const start=()=>{
    store.openExecutionClose(invocation.id,identity);
    return createExecutionLifecycle({policy:'drain-v1',identity,controller:new AbortController(),persist:event=>store.recordExecutionCloseEvent(invocation.id,event)});
  };
  return {owner,store,room,source,id:invocation.id,identity,start};
}
function observation(h:ReturnType<typeof fixture>):RuntimeInspection {
  return {invocationId:h.id,carrier:'codex-app-server',state:'settled',acceptance:'accepted',teardown:'confirmed',
    reason:'合成原生局部观察',observedAt:new Date().toISOString(),result:{status:'succeeded',content:'合成答复'},
    evidence:[{kind:'process_exit',detail:{confirmed:true,code:0}}]};
}
function check(h:ReturnType<typeof fixture>) {
  const i=h.store.invocation(h.id);return {requestId:randomUUID(),expectedInvocationRevision:i.invocationRevision!,expectedCancelRevision:i.cancelRevision??0,expectedInputRevision:h.store.response(i.responseId).inputRevision};
}
async function nativeDone(h:ReturnType<typeof fixture>) {
  const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});
  r.started('native-start-1');r.confirm({evidenceId:'native-exit-1',proof:'native_tree_exit'});lc.seal('native_terminal');
  return {lc,receipt:await lc.close()};
}
const conflict=(e:unknown)=>e instanceof AppError&&e.code==='execution_close_conflict';

test('drain-v1 raw native exit and cached settled observation do not release a live host tool',async()=>{
  const h=fixture();try {
    const lc=h.start(),native=lc.begin({id:'native',kind:'native',business:'not_tracked'}),tool=lc.begin({id:'tool',kind:'tool',business:'tracked'});
    native.started('n-start');tool.started('t-start');native.confirm({evidenceId:'n-exit',proof:'native_tree_exit'});lc.seal('native_terminal');
    h.store.recordEvidence(h.id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    assert.equal(h.store.invocation(h.id).teardown,'unknown');
    const recovered=h.store.resolveRecovery(h.id,check(h),observation(h));
    assert.equal(recovered.check.resolution,'unresolved');assert.equal(recovered.invocation.teardown,'unknown');
    assert.match(recovered.check.reason,/完整收尾回执/);
    let settled=false;const closing=lc.close().then(v=>{settled=true;return v;});await Promise.resolve();assert.equal(settled,false);
    tool.confirm({evidenceId:'t-commit',proof:'tool_callback_settled',business:'committed'});
    const receipt=await closing,permit=h.store.commitExecutionClose(h.id,receipt);
    assert.equal(h.store.invocation(h.id).teardown,'unknown','persisted close does not assert actual lease release');
    h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

test('an unmarked source retains old raw-exit semantics and cannot open a drain lifecycle',()=>{
  const h=fixture(':memory:',false);try {
    assert.equal(h.store.contract(h.id).executionClosePolicy,undefined);
    assert.throws(()=>h.start(),conflict);
    h.store.recordEvidence(h.id,{kind:'process_exit',detail:{confirmed:true}});assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

test('cancel revision advances without preventing exact cleanup, but cannot become late success',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});r.started('start');
    h.store.cancel(h.id);lc.requestStop('user_cancel');r.confirm({evidenceId:'exit',proof:'native_tree_exit'});
    const permit=h.store.commitExecutionClose(h.id,await lc.close());assert.equal(permit.identity.cancelRevision,0);assert.equal(permit.cancelRevisionAtClose,1);
    h.store.recordExecutionLeaseReleased(h.id,permit,true);h.store.finish(h.id,'succeeded','迟到成功');
    assert.equal(h.store.invocation(h.id).status,'cancelled');assert.notEqual(h.store.response(h.store.invocation(h.id).responseId).content,'迟到成功');
  }finally{h.owner.close();}
});

test('not-started is accurate per lane and cannot replace evidence after dispatch',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});
    r.confirm({evidenceId:'spawn-not-called',proof:'not_started'});
    h.store.recordEvidence(h.id,{kind:'diagnostic',detail:{observation:'execution_not_started',scope:'runtime',lifecycleId:h.identity.lifecycleId,contractId:h.identity.contractId}});
    const permit=h.store.commitExecutionClose(h.id,await lc.close());h.store.recordExecutionLeaseReleased(h.id,permit,true);
    assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
  const g=fixture();try {
    const lc=g.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});r.started('spawn-attempted');
    assert.throws(()=>r.confirm({evidenceId:'false-not-started',proof:'not_started'}),/Dispatched/);
    r.markUnknown('exit_unconfirmed');assert.equal((await lc.close()).releaseEligible,false);assert.equal(g.store.invocation(g.id).teardown,'unknown');
  }finally{g.owner.close();}
});

test('a locally ended callback with unknown business effect retains protection and the unknown receipt',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'push',kind:'host',business:'tracked'});r.started('push-start');
    r.confirm({evidenceId:'transport-ended',proof:'host_request_settled',business:'unknown'});
    const receipt=await lc.close();assert.equal(receipt.localSettled,true);assert.equal(receipt.releaseEligible,false);
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),(e:unknown)=>e instanceof AppError&&e.code==='execution_close_protected');
    assert.equal(h.store.invocation(h.id).executionClose?.phase,'protected');assert.equal(h.store.invocation(h.id).teardown,'unknown');
    assert.equal((h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_close_receipts').get() as {n:number}).n,1);
  }finally{h.owner.close();}
});

test('settled Engine callback lanes cannot substitute for a missing native lane or explicit no-start proof',async()=>{
  const h=fixture();try {
    const lc=h.start();for(const id of ['preflight','runtime-callback','postprocessing']) {
      const r=lc.begin({id,kind:'tool',business:'not_tracked'});r.started(id+'-started');r.confirm({evidenceId:id+'-done',proof:'tool_callback_settled'});
    }
    const receipt=await lc.close();assert.equal(receipt.releaseEligible,true,'the pure resource gate alone is insufficient');
    h.store.recordEvidence(h.id,{kind:'exposed',detail:{source:'platform_prompt',providerAcceptance:false,characters:42}});
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),/准确承载退出或明确未启动/);
    h.store.recordEvidence(h.id,{kind:'diagnostic',detail:{observation:'execution_not_started',scope:'runtime',lifecycleId:'wrong-lifecycle',contractId:h.identity.contractId}});
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),/准确承载退出或明确未启动/);
    h.store.recordEvidence(h.id,{kind:'diagnostic',detail:{observation:'execution_not_started',scope:'runtime',lifecycleId:h.identity.lifecycleId,contractId:h.identity.contractId}});
    const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

test('an exposed request cannot be cleared by a contradictory no-start observation',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'callback',kind:'tool',business:'not_tracked'});r.confirm({evidenceId:'not-called',proof:'not_started'});
    h.store.recordEvidence(h.id,{kind:'exposed',detail:{evidence:'synthetic-provider-exposure'}});
    h.store.recordEvidence(h.id,{kind:'diagnostic',detail:{observation:'execution_not_started',scope:'runtime',lifecycleId:h.identity.lifecycleId,contractId:h.identity.contractId}});
    const receipt=await lc.close();assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),conflict);assert.equal(h.store.invocation(h.id).teardown,'unknown');
  }finally{h.owner.close();}
});

test('caller supplied releaseEligible and fabricated resource settlement cannot override the event ledger',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'host',kind:'host',business:'tracked'});r.started('s');r.markUnknown('exit_unconfirmed');
    const receipt=await lc.close();
    const forged={...receipt,phase:'closed',releaseEligible:true,localSettled:true,protectedResourceIds:[],protectedBusinessIds:[],resources:[]} as ExecutionCloseReceipt;
    assert.throws(()=>h.store.commitExecutionClose(h.id,forged),conflict);
    assert.equal((h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_close_receipts').get() as {n:number}).n,0);
    assert.equal(h.store.invocation(h.id).teardown,'unknown');
  }finally{h.owner.close();}
});

test('failed durable close write does not grant release even when native exit is confirmed',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});r.confirm({evidenceId:'never-spawned',proof:'not_started'});
    h.owner.db.exec("CREATE TRIGGER deny_close BEFORE INSERT ON cc_execution_close_events WHEN json_extract(NEW.value,'$.type')='close_recorded' BEGIN SELECT RAISE(ABORT,'synthetic durable write failure'); END");
    const receipt=await lc.close();assert.equal(receipt.closePersisted,false);assert.equal(receipt.releaseEligible,false);
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),conflict);assert.equal(h.store.invocation(h.id).teardown,'unknown');
  }finally{h.owner.close();}
});

test('failed final receipt transaction rolls back the permit and leaves the original lifecycle protected',async()=>{
  const h=fixture();try {
    const {receipt}=await nativeDone(h);
    h.owner.db.exec("CREATE TRIGGER deny_receipt BEFORE INSERT ON cc_execution_close_receipts BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END");
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),/synthetic receipt failure/);
    assert.equal(h.store.invocation(h.id).executionClose?.receiptId,undefined);assert.equal(h.store.invocation(h.id).teardown,'unknown');
    h.owner.db.exec('DROP TRIGGER deny_receipt');const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);
    assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();}
});

test('release retry uses the original permit; false release and forged/other lifecycle permits do not unlock',async()=>{
  const h=fixture();try {
    const {receipt}=await nativeDone(h),permit=h.store.commitExecutionClose(h.id,receipt);
    assert.deepEqual(h.store.commitExecutionClose(h.id,receipt),permit);
    h.store.recordExecutionLeaseReleased(h.id,permit,false);assert.equal(h.store.invocation(h.id).teardown,'unknown');
    assert.throws(()=>h.store.recordExecutionLeaseReleased(h.id,{...permit,nonce:'forged'},true),conflict);
    assert.throws(()=>h.store.recordExecutionLeaseReleased(h.id,{...permit,identity:{...permit.identity,lifecycleId:randomUUID()}},true),conflict);
    h.store.recordExecutionLeaseReleased(h.id,permit,true);const done=h.store.invocation(h.id);
    h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.deepEqual(h.store.invocation(h.id),done);
    assert.throws(()=>h.store.recordExecutionLeaseReleased(h.id,permit,false),conflict);
  }finally{h.owner.close();}
});

test('duplicate events replay exactly, conflicting or late events never reopen the closed lifecycle',async()=>{
  const h=fixture();try {
    const {receipt}=await nativeDone(h),permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);
    const first=JSON.parse((h.owner.db.prepare('SELECT value FROM cc_execution_close_events WHERE invocation_id=? AND sequence=1').get(h.id) as {value:string}).value);
    const before=h.store.invocation(h.id);h.store.recordExecutionCloseEvent(h.id,first);
    assert.throws(()=>h.store.recordExecutionCloseEvent(h.id,{...first,at:first.at+1}),conflict);
    assert.throws(()=>h.store.recordExecutionCloseEvent(h.id,{...first,sequence:before.executionClose!.lastSequence+1}),conflict);
    assert.throws(()=>h.store.openExecutionClose(h.id,{...h.identity,lifecycleId:randomUUID()}),conflict);
    assert.deepEqual(h.store.invocation(h.id),before);
  }finally{h.owner.close();}
});

test('service restart does not turn local exit into full cleanup or automatically dispatch another invocation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'r4-store-restart-')),path=join(dir,'synthetic.sqlite');const h=fixture(path);
  try {
    const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});r.started('n-start');r.confirm({evidenceId:'n-exit',proof:'native_tree_exit'});
    const host=lc.begin({id:'write',kind:'host',business:'tracked'});host.started('write-start');
    h.owner.close();h.owner=new Store(path);h.store=new CollaborationStore(h.owner,{workspace:tmpdir()});h.store.recover();
    const answer=h.store.resolveRecovery(h.id,check(h),observation(h));
    assert.equal(answer.check.resolution,'unresolved');assert.equal(answer.invocation.status,'interrupted');assert.equal(answer.invocation.teardown,'unknown');
    assert.equal(h.store.invocations().length,1);assert.equal(h.store.admitNext(),undefined);
  }finally{h.owner.close();await rm(dir,{recursive:true,force:true});}
});

test('cleanup evidence remains admissible after source withdrawal, with no new dispatch authority',async()=>{
  const h=fixture();try {
    const lc=h.start(),r=lc.begin({id:'native',kind:'native',business:'not_tracked'});r.started('s');
    const source={...h.source,withdrawnAt:new Date().toISOString(),revision:h.source.revision+1};
    h.owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),source.id);
    r.confirm({evidenceId:'exit',proof:'native_tree_exit'});const permit=h.store.commitExecutionClose(h.id,await lc.close());
    h.store.recordExecutionLeaseReleased(h.id,permit,true);assert.equal(h.store.invocation(h.id).teardown,'confirmed');
    assert.throws(()=>h.store.visibility.validateInvocation(h.id));
  }finally{h.owner.close();}
});

test('source policy is inherited exactly and old parents cannot be upgraded by a derived explicit marker',()=>{
  for(const enabled of [false,true]) {
    const h=fixture(':memory:',enabled);try {
      const child=h.store.admitSource({conversationId:h.room.id,kind:'a2a',content:'同伴协助',requestedTargets:['claude'],parentInvocationId:h.id,authorMemberId:'codex',depth:1,executionClosePolicy:'drain-v1'});
      assert.equal(child.executionClosePolicy,enabled?'drain-v1':undefined);
      const run=h.store.admitNext()!.invocations[0]!;assert.equal(h.store.contract(run.id).executionClosePolicy,child.executionClosePolicy);
    }finally{h.owner.close();}
  }
});

test('inspection reports native observation as local only under the exact frozen drain identity',async()=>{
  const h=fixture();try {
    const lc=h.start();const input:RuntimeRequest={invocationId:h.id,conversationId:h.room.id,member:h.store.invocation(h.id).member,account:h.store.accountFor(h.id),prompt:'synthetic',cwd:tmpdir(),signal:lc.signal,executionClosePolicy:'drain-v1',executionLifecycle:lc,onEvent:()=>{},onToolCall:async()=>({})};
    const runtime=withRuntimeInspection({probe:async()=>[],invoke:async r=>{r.onEvent({kind:'process_exit',detail:{confirmed:true,code:0}});return {text:'真实本地合成返回',continuity:'fresh'};}});
    await runtime.invoke(input);
    const result=await runtime.inspect!({invocationId:h.id,conversationId:h.room.id,member:input.member,account:input.account,executionClosePolicy:'drain-v1',executionCloseIdentity:h.identity});
    assert.equal(result.teardown,'unknown');assert.equal(result.state,'unknown');assert.equal(result.executionClose?.state,'local_only');assert.equal(result.result?.content,'真实本地合成返回');
    const wrong=await runtime.inspect!({invocationId:h.id,conversationId:h.room.id,member:input.member,account:input.account,executionClosePolicy:'drain-v1',executionCloseIdentity:{...h.identity,lifecycleId:randomUUID()}});
    assert.equal(wrong.state,'unknown');assert.equal(wrong.result,undefined);
    lc.confirmNoExecutionStarted('fixture-no-native-start');await lc.close();
  }finally{h.owner.close();}
});

async function projectFixture() {
  const root=await mkdtemp(join(await realpath(tmpdir()),'r4-job-owner-')),project=join(root,'project');await mkdir(project);
  const owner=new Store(join(root,'private','db.sqlite')),store=new CollaborationStore(owner,{workspace:project,projectWorkAvailability:()=>({available:true})});
  const room=store.create({requestId:randomUUID(),title:'后台所有权合成验证',memberIds:['codex'],defaultMemberId:'codex'}).conversation;
  const preview=store.workbench.previewWorkspace(room.id,{path:project,mode:'project-work'});
  store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},room.id);
  const grant=store.workbench.conversation(room.id).workspaceGrant!;
  const source=store.admitSource({conversationId:room.id,kind:'user',content:'在合成项目开展工作',requestedTargets:['codex'],depth:0,executionClosePolicy:'drain-v1',projectWork:true,projectGrantRevision:grant.revision});
  const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic'}});
  const identity={invocationId:run.id,contractId:store.contract(run.id).id,lifecycleId:randomUUID(),sourceRevision:source.revision,cancelRevision:0};
  store.openExecutionClose(run.id,identity);
  const lc=createExecutionLifecycle({policy:'drain-v1',identity,controller:new AbortController(),persist:event=>store.recordExecutionCloseEvent(run.id,event)});
  const native=lc.begin({id:'synthetic-native',kind:'native',business:'not_tracked'});native.started('synthetic-native-start');native.confirm({evidenceId:'synthetic-native-exit',proof:'native_tree_exit'});
  const ownerReceipt:ManagedJobOwnerReceipt={id:randomUUID(),policy:'drain-v1',identity,managedJobId:randomUUID(),ownerId:'project-preview-manager',grantRevision:grant.revision,grantDigest:createHash('sha256').update(canonical(grant)).digest('hex'),createdAt:new Date().toISOString()};
  return {owner,store,room,id:run.id,lc,ownerReceipt,close:async()=>{owner.close();await rm(root,{recursive:true,force:true});}};
}

test('durable owner acceptance transfers an exact background job without waiting for the service lifetime',async()=>{
  const h=await projectFixture();try {
    const job=h.lc.begin({id:'background-job',kind:'job',business:'not_tracked'});
    h.store.recordExecutionManagedJob(h.id,h.ownerReceipt,job.id);
    h.store.recordExecutionManagedJob(h.id,h.ownerReceipt,job.id);
    assert.equal((h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_managed_job_receipts').get() as {n:number}).n,1);
    job.transfer({evidenceId:h.ownerReceipt.id,managedJobId:h.ownerReceipt.managedJobId,ownerId:h.ownerReceipt.ownerId});
    const receipt=await h.lc.close();assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources.find(r=>r.id===job.id)!.local,'transferred');
    const permit=h.store.commitExecutionClose(h.id,receipt);h.store.recordExecutionLeaseReleased(h.id,permit,true);
    assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{await h.close();}
});

test('a transfer without a persistent owner receipt cannot consume the author lease',async()=>{
  const h=await projectFixture();try {
    const job=h.lc.begin({id:'job',kind:'job',business:'not_tracked'});
    assert.equal(job.transfer({evidenceId:h.ownerReceipt.id,managedJobId:h.ownerReceipt.managedJobId,ownerId:h.ownerReceipt.ownerId}),'unconfirmed');
    const receipt=await h.lc.close();assert.equal(receipt.releaseEligible,false);assert.equal(receipt.persistenceFailed,true);
    assert.equal(h.store.invocation(h.id).teardown,'unknown');
    assert.throws(()=>h.store.commitExecutionClose(h.id,receipt),conflict);
  }finally{await h.close();}
});

test('wrong grant, wrong lane, altered owner receipt and post-fence ownership do not qualify as a handoff',async()=>{
  const h=await projectFixture();try {
    const job=h.lc.begin({id:'job',kind:'job',business:'not_tracked'});
    for(const [receipt,resourceId] of [[{...h.ownerReceipt,grantDigest:'f'.repeat(64)},job.id],[h.ownerReceipt,'absent'],[{...h.ownerReceipt,identity:{...h.ownerReceipt.identity,lifecycleId:randomUUID()}},job.id]] as const)
      assert.throws(()=>h.store.recordExecutionManagedJob(h.id,receipt,resourceId),conflict);
    assert.equal((h.owner.db.prepare('SELECT COUNT(*) n FROM cc_execution_managed_job_receipts').get() as {n:number}).n,0);
    h.store.recordExecutionManagedJob(h.id,h.ownerReceipt,job.id);
    assert.throws(()=>h.store.recordExecutionManagedJob(h.id,{...h.ownerReceipt,managedJobId:randomUUID()},job.id),conflict);
    const other=h.lc.begin({id:'other',kind:'job',business:'not_tracked'});h.lc.fence('upstream_http');
    assert.throws(()=>h.store.recordExecutionManagedJob(h.id,{...h.ownerReceipt,id:randomUUID(),managedJobId:randomUUID()},other.id),conflict);
    job.confirm({evidenceId:'service-not-launched',proof:'not_started'});other.confirm({evidenceId:'other-not-launched',proof:'not_started'});await h.lc.close();
  }finally{await h.close();}
});

for(const prior of [18,19,20,21,22])test(`schema ${prior} migrates to 23 without rewriting old work or upgrading its close policy`,async()=>{
  const dir=await mkdtemp(join(tmpdir(),'r4-migrate-')),path=join(dir,'synthetic.sqlite'),h=fixture(path,false);
  try {
    const tables=['cc_accounts','cc_members','cc_conversations','cc_sources','cc_deliveries','cc_invocations','cc_responses','cc_contracts','cc_messages'];
    const rows=()=>Object.fromEntries(tables.map(t=>[t,h.owner.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
    const before=rows();
    if(prior<21)h.owner.db.exec('DROP TABLE cc_execution_managed_job_receipts; DROP TABLE cc_execution_close_receipts; DROP TABLE cc_execution_close_events; DROP TABLE cc_execution_closes');
    h.owner.db.exec(`UPDATE cc_schema SET version=${prior}`);
    h.owner.close();h.owner=new Store(path);h.store=new CollaborationStore(h.owner,{workspace:tmpdir()});
    assert.equal(h.owner.db.prepare('SELECT version FROM cc_schema').get()!.version,23);assert.deepEqual(rows(),before);
    for(const table of ['cc_execution_closes','cc_execution_close_events','cc_execution_close_receipts','cc_execution_managed_job_receipts'])assert.equal(h.owner.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n,0);
    assert.equal(h.store.contract(h.id).executionClosePolicy,undefined);assert.throws(()=>h.store.openExecutionClose(h.id,h.identity),conflict);
    const child=h.store.admitSource({conversationId:h.room.id,kind:'a2a',content:'仍沿旧规则',requestedTargets:['claude'],parentInvocationId:h.id,authorMemberId:'codex',depth:1,executionClosePolicy:'drain-v1'});
    assert.equal(child.executionClosePolicy,undefined);
    h.store.recordEvidence(h.id,{kind:'process_exit',detail:{confirmed:true}});assert.equal(h.store.invocation(h.id).teardown,'confirmed');
  }finally{h.owner.close();await rm(dir,{recursive:true,force:true});}
});

test('a newer schema is rejected transactionally before this program can run its older close policy',()=>{
  const h=fixture(':memory:',false);try {
    h.owner.db.exec('UPDATE cc_schema SET version=24');const before=h.store.invocation(h.id);
    assert.throws(()=>new CollaborationStore(h.owner,{workspace:tmpdir()}),(e:unknown)=>e instanceof AppError&&e.code==='schema_not_supported');
    assert.equal(h.owner.db.prepare('SELECT version FROM cc_schema').get()!.version,24);assert.deepEqual(h.store.invocation(h.id),before);
  }finally{h.owner.close();}
});
