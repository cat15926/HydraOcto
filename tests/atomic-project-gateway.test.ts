import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import type {RuntimeRequest} from '../shared/collaboration.js';
import {AppError, Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {createProjectGateway} from '../server/collaboration/project-vm-gateway.js';

// This is the actual guest JSON-RPC gateway with synthetic domain evidence. It
// does not launch a VM, CLI, npm process or model and is not business R evidence.
const fallback = 'Platform tool request failed. Inspect this invocation before retrying.';
const atomic = {obligationPolicy:true, continuationPolicy:'durable-v1' as const,
  reportAcceptancePolicy:'owner-review-v1' as const, followupPolicy:'atomic-followup-v1' as const};
async function fixture(t: TestContext) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'atomic-project-gateway-')));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  await writeFile(join(cwd,'sample.txt'),'synthetic review material\n');
  const st=await stat(cwd),controller=new AbortController();
  const envName='SYNTHETIC_GATEWAY_'+randomUUID().replaceAll('-','').toUpperCase();
  const key='synthetic-'+randomUUID(); process.env[envName]=key;
  t.after(() => {delete process.env[envName];});
  const req:RuntimeRequest={...atomic,invocationId:'fixture-run',conversationId:'fixture-room',cwd,
    member:{id:'claude',name:'Claude',carrier:'claude-cli',accountId:'fixture-api',model:'fixture-model',enabled:true,instructions:''},
    account:{id:'fixture-api',name:'Synthetic API',provider:'claude',auth:'api',apiKeyEnv:envName,baseUrl:'https://example.invalid'},
    prompt:'检查合成资料并向我汇报。',signal:controller.signal,projectWork:true,mayRequestProjectReview:true,
    workspaceGrant:{path:cwd,device:st.dev,inode:st.ino,mode:'project-work',authorizedAt:new Date().toISOString(),revision:1,conversationId:'fixture-room',memberIds:['claude']},
    toolPolicyVersion:'cross-action-v1',onEvent:()=>{},onToolCall:async()=>({ok:true})};
  return {req,key,controller};
}
async function connect(req:RuntimeRequest) {
  const send=createProjectGateway(req);
  const rpc=async(method:string,params?:unknown,id?:string)=>{
    const response=await send({id:randomUUID(),path:'/mcp',bodyBase64:Buffer.from(JSON.stringify({jsonrpc:'2.0',method,params,id})).toString('base64')});
    return {status:response.status,body:response.bodyBase64?JSON.parse(Buffer.from(response.bodyBase64,'base64').toString('utf8')):undefined};
  };
  assert.equal((await rpc('initialize',{protocolVersion:'2025-06-18'},'init')).status,200);
  assert.equal((await rpc('notifications/initialized')).status,202);
  return {rpc,call:(name:string,args:unknown,id=randomUUID() as string)=>rpc('tools/call',{name,arguments:args},id)};
}
const message=(reply:Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['call']>>)=>reply.body.result.content[0].text as string;
function snapshot(owner:Store) {
  return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(row=>{
    const name=String(row.name);assert.match(name,/^cc_[a-z_]+$/);
    return [name,owner.db.prepare('SELECT * FROM '+name+' ORDER BY rowid').all()];
  }));
}

test('project MCP loop exposes missing fields, preserves rollback, then atomically queues one corrected real-domain delegation',async t=>{
  const f=await fixture(t),owner=new Store(':memory:');t.after(()=>owner.close());
  const store=new CollaborationStore(owner,{atomicFollowup:true,workspace:f.req.cwd,projectWorkAvailability:()=>({available:true})});
  store.saveAccount(f.req.account);
  store.saveMember({...store.members().find(m=>m.id==='claude')!,accountId:f.req.account.id,model:'fixture-model'});
  const cid=store.create({requestId:randomUUID(),title:'Synthetic project gateway loop',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation.id;
  const preview=store.workbench.previewWorkspace(cid,{path:f.req.cwd,mode:'project-work',reviewMode:'project'});
  store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
  const submitted=store.projects.submit(cid,{requestId:randomUUID(),content:'@Claude Code 请核对项目资料，再请同伴独立复核并向我汇报。'});
  assert('source' in submitted && submitted.source.projectWork);
  const invocation=store.admitNext()!.invocations[0]!;
  store.startInvocation(invocation.id);store.recordEvidence(invocation.id,{kind:'accepted',detail:{source:'synthetic_gateway_test'}});
  const contract=store.contract(invocation.id);assert.equal(contract.mayRequestProjectReview,true);assert.equal(contract.followupPolicy,'atomic-followup-v1');
  const version='a'.repeat(64);
  await store.projectReviews.authorNpmTest(invocation.id,{},'synthetic-check',f.controller.signal,async({argv})=>({argv,exitCode:0,output:'synthetic test receipt',truncated:false,treeExited:true,snapshotSha256:version}));
  let callbacks=0;
  const req:RuntimeRequest={...f.req,...contract,invocationId:invocation.id,conversationId:cid,member:invocation.member,
    account:store.accounts().find(a=>a.id===invocation.member.accountId)!,
    onToolCall:async(name,args,id)=>{callbacks++;return name==='collaboration_request'
      ? store.requestCollaboration(invocation.id,id,args as Parameters<CollaborationStore['requestCollaboration']>[2])
      : store.obligations.tool(invocation.id,name,args,id);}};
  const channel=await connect(req);
  const catalog=(await channel.rpc('tools/list',{},'list')).body.result.tools;
  const schema=catalog.find((tool:{name:string})=>tool.name==='collaboration_request');
  assert(schema.inputSchema.properties.projectReview.properties.paths);assert.match(schema.description,/projectReview.paths/);
  assert.match(schema.inputSchema.properties.delivery.properties.goal.description,/original user goal/);
  const base={targets:['codex'],content:'独立核对 sample.txt 的内容和测试结果。'};
  const delivery={goal:'核对当前项目资料，复核后向用户汇报',acceptance:'读取指定文件并说明本次测试结果',version};
  const untouched=snapshot(owner);
  const missingReview=await channel.call('collaboration_request',{...base,delivery},'missing-review');
  assert.equal(missingReview.body.result.isError,true);assert.match(message(missingReview),/projectReview.paths/);
  for(const field of ['delivery.goal','delivery.acceptance','delivery.version'])assert(message(missingReview).includes(field));
  assert.doesNotMatch(message(missingReview),/obligation_open|synthetic-check|fixture-api/);
  assert.deepEqual(snapshot(owner),untouched);
  const missingGoal=await channel.call('collaboration_request',{...base,delivery:{acceptance:delivery.acceptance,version},projectReview:{paths:['sample.txt']}},'missing-goal');
  assert.equal(missingGoal.body.result.isError,true);assert.match(message(missingGoal),/delivery.goal/);assert.deepEqual(snapshot(owner),untouched);
  const missingDelivery=await channel.call('collaboration_request',base,'missing-delivery');
  assert.equal(missingDelivery.body.result.isError,true);assert.match(message(missingDelivery),/delivery.acceptance/);assert.match(message(missingDelivery),/delivery.goal/);
  assert.equal(callbacks,2,'missing delivery is caught before the domain callback');assert.deepEqual(snapshot(owner),untouched);
  const empty=await channel.call('obligation_list',{},'inspect-current-source');
  assert.deepEqual(JSON.parse(message(empty)).obligations,[]);
  const correct={...base,delivery,projectReview:{paths:['sample.txt']}};
  const accepted=await channel.call('collaboration_request',correct,'corrected');
  assert.notEqual(accepted.body.result.isError,true);const receipt=JSON.parse(message(accepted));assert.equal(receipt.state,'queued');
  const d=store.detail(cid),root=d.obligations!.find(o=>o.id===receipt.obligationId)!,child=d.obligations!.find(o=>o.id===receipt.childId)!;
  assert.equal(d.obligations!.length,2);assert.equal(root.goal,delivery.goal);assert.equal(root.originSourceId,contract.primarySourceId);
  assert.equal(child.parentId,root.id);assert.equal(child.version,version);assert.equal(child.projectReview,true);
  assert.equal(d.sources.filter(s=>s.kind==='a2a').length,1);assert.equal(d.deliveries.filter(x=>x.sourceId===receipt.sourceId).length,1);
  assert.deepEqual(d.sources.find(s=>s.id===receipt.sourceId)!.projectReview!.paths,['sample.txt']);
  const after=snapshot(owner),callbackCount=callbacks;
  const duplicate=await channel.call('collaboration_request',correct,'corrected');
  assert.equal(duplicate.body.error.code,-32600);assert.equal(callbacks,callbackCount);assert.deepEqual(snapshot(owner),after);
  const oldFailedId=await channel.call('collaboration_request',correct,'missing-review');
  assert.equal(oldFailedId.body.error.code,-32600);assert.equal(callbacks,callbackCount);assert.deepEqual(snapshot(owner),after);
});

test('project MCP diagnostics are exact allowlist only; unknown, credential, internal and wrong-tool errors stay generic',async t=>{
  const f=await fixture(t);
  let failure:unknown;
  f.req.onToolCall=async()=>{throw failure;};
  const {call}=await connect(f.req);
  const args={targets:['codex'],content:'核对',delivery:{goal:'用户目标',acceptance:'核对结果',version:'a'.repeat(64)}};
  for(const error of [new Error('首次登记的原任务目标无效。'),new AppError(500,'首次登记的原任务目标无效。'),
    new AppError(400,'unlisted internal path /private/synthetic-secret'),new AppError(403,f.key),
    new AppError(409,'首次登记的原任务目标无效。 '+f.key),new Error(f.key)]){
    failure=error;const reply=await call('collaboration_request',args);
    assert.equal(reply.body.result.isError,true);assert.equal(message(reply),fallback);assert(!JSON.stringify(reply).includes(f.key));
  }
  failure=new AppError(400,'首次登记的原任务目标无效。');
  assert.equal(message(await call('task_list',{})),fallback);
  assert.match(message(await call('collaboration_request',args)),/delivery.goal/);
});

test('project MCP does not upgrade legacy follow-up contracts with new diagnostics',async t=>{
  const f=await fixture(t);delete f.req.followupPolicy;
  f.req.onToolCall=async()=>{throw new AppError(409,'项目责任验证需要使用获准的项目评审委托。');};
  const {call}=await connect(f.req);
  const reply=await call('collaboration_request',{targets:['codex'],content:'核对',delivery:{obligationId:'legacy-root',acceptance:'核对结果',version:'a'.repeat(64)}});
  assert.equal(reply.body.result.isError,true);assert.equal(message(reply),fallback);
});

test('project MCP keeps private-scope tools unavailable instead of exposing follow-up diagnostics',async t=>{
  const f=await fixture(t);
  assert.throws(()=>createProjectGateway({...f.req,visibility:{kind:'private',memberIds:['claude'],issuedBy:'claude'} as RuntimeRequest['visibility']}));
});

test('project MCP cancellation during an error keeps the generic response and fences later calls',async t=>{
  const f=await fixture(t);let calls=0;
  f.req.onToolCall=async()=>{calls++;f.controller.abort();throw new AppError(400,'首次登记的原任务目标无效。');};
  const {call}=await connect(f.req),args={targets:['codex'],content:'核对',delivery:{acceptance:'结果',version:'a'.repeat(64)}};
  assert.equal(message(await call('collaboration_request',args)),fallback);
  assert.equal((await call('collaboration_request',args)).status,409);assert.equal(calls,1);
});

test('project MCP protects keys and oversized successful tool outputs after adding diagnostics',async t=>{
  const f=await fixture(t);let output:unknown;
  f.req.onToolCall=async()=>output;
  const {call}=await connect(f.req);
  for(output of [{secret:f.key},{text:'x'.repeat(1024*1024)}]){
    const reply=await call('task_list',{});assert.equal(reply.body.result.isError,true);assert.equal(message(reply),fallback);
  }
  // Even a synthetic credential colliding with a fixed diagnostic must remain hidden.
  process.env[f.req.account.apiKeyEnv!]='delivery.goal';
  f.req.onToolCall=async()=>{throw new AppError(400,'首次登记的原任务目标无效。');};
  const other=await connect(f.req);
  assert.equal(message(await other.call('collaboration_request',{targets:['codex'],content:'核对',delivery:{acceptance:'结果'}})),fallback);
});
