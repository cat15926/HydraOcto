// 25-D real native project matrix. No credentials, service or carrier is loaded by default.
// node scripts/verify-atomic-followup-project-final.mjs --plan | --selftest | --http-selftest
// --live --candidate=... --registration=... --ledger=... --source-digest=...
//   --role=developer|independent --case=... --output=... --vm-config=...
// All member actions below originate in the native loop. The driver only sends user messages,
// grants its disposable project, changes preregistered fixtures, and observes existing receipts.
import assert from 'node:assert/strict';
import {createHash, randomInt, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {appendFile, mkdir, mkdtemp, readFile, realpath, writeFile, readdir, lstat, access, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {parseEnv, promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {openFinalBudget, terminal, released, preflightFinalRegistration, assertFinalHarnessLocation} from './atomic-followup-final-budget.mjs';
import {validateExecutionLinks,verifyHostClaudeBinary} from './verify-atomic-followup-final.mjs';

const exec = promisify(execFile);
const sha = data => createHash('sha256').update(data).digest('hex');
const completed = d => d.invocations.length > 0 && d.invocations.every(terminal) && !d.deliveries.some(x => ['pending','held'].includes(x.status));
const names = {claude:'Claude Code',codex:'Codex'};
const memberDefaults = {claude:{carrier:'claude-cli',model:'glm-5.3',auth:'api',accountId:'claude-glm-key',effort:'low'},
  codex:{carrier:'codex-app-server',model:'deepseek-flash',auth:'api',accountId:'codex-deepseek-key'}};

export function createProjectPost(url,csrfToken,operations) {
  return async(path,body,{addRequestId=true}={})=>{
    const wireBody=JSON.stringify(addRequestId?{requestId:randomUUID(),...body}:body);
    const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},body:wireBody});
    const value=await r.json();operations.push({path,body:structuredClone(body),wireBody,status:r.status,result:value,at:new Date().toISOString()});
    assert(r.ok,'HTTP '+r.status+' '+path);return value;
  };
}

// This is a harness boundary, not a grant of new product capabilities. An owner
// receives a report through the ordinary native CLI with platform tools only.
// It is deliberately NOT classified as another project execution.
export function classifyProjectInvocation(req,{kind,workspace,detail,sourceBindings,tools,physical}) {
  const run=detail.invocations.find(i=>i.id===req.invocationId);
  const contract=detail.contracts.find(c=>c.id===run?.contractId);
  assert(run&&contract,'Missing frozen invocation contract');
  assert.equal(run.memberId,req.member.id);assert.equal(run.conversationId,req.conversationId);
  assert.equal(contract.invocationId,run.id);
  assert.equal(req.workspaceGrant?.path,workspace);
  assert.deepEqual(req.workspaceGrant,contract.workspaceGrant,'Runtime grant differs from frozen contract');
  assert.equal(req.projectWork,contract.projectWork,'Writer request was downgraded');
  assert.deepEqual(req.projectReview,contract.projectReview,'Peer review request was downgraded');
  const source=detail.sources.find(s=>s.id===contract.primarySourceId);
  for(const scope of [req,contract,source])assert.equal(scope?.responsibilityReferencePolicy,'bound-v1','This matrix requires bound references in the source, frozen contract and runtime request');
  if(req.projectWork)return {mode:'native-project-work'};
  if(req.projectReview)return {mode:'native-project-review'};
  assert(['relay-revision','missing-report'].includes(kind),'Queries and initial authors must use native project work');
  assert(source?.kind==='job_result'&&!source.withdrawnAt&&!source.visibility&&!source.excerptRefs?.length&&!source.crossRef&&!source.actionRef&&!source.publicStatement,
    'Only the original public report-return source may use platform-only native tools');
  assert.equal(source.bindingState,'bound');assert.deepEqual(source.requestedTargets,[req.member.id]);
  assert.equal(contract.sourceRevision,source.revision);assert.equal(contract.sourceDigest,sha(JSON.stringify(source.content)));
  const roots=detail.obligations.filter(o=>!o.parentId&&o.state==='open'&&o.currentSourceId===source.id&&o.wakeSourceId===source.id);
  assert.equal(roots.length,1,'Return must identify one current original responsibility');const root=roots[0];
  assert(sourceBindings.some(b=>b.sourceId===source.id&&b.obligationId===root.id),'Return source lacks persisted responsibility binding');
  const sameEndpoint=(endpoint,instance)=>endpoint?.memberId===instance?.memberId&&endpoint?.instanceId===instance?.id&&endpoint?.generation===instance?.generation&&instance.active===true;
  assert(sameEndpoint(root.owner,run.roomMember)&&sameEndpoint(root.owner,contract.roomMember),'Original owner instance or generation changed');
  const author=detail.invocations.find(i=>i.id===root.originInvocationId),originContract=detail.contracts.find(c=>c.id===author?.contractId);
  const origin=detail.sources.find(s=>s.id===root.originSourceId);
  assert(author?.status==='succeeded'&&author.acceptance==='accepted'&&author.teardown==='confirmed','Original project author did not finish natively');
  assert(sameEndpoint(root.owner,author.roomMember)&&author.memberId===req.member.id,'Return is not to the original author');
  assert.equal(req.member.carrier,author.member.carrier);assert.equal(req.member.carrier,'claude-cli');
  assert(originContract?.projectWork&&origin?.projectWork&&origin.kind==='user'&&!origin.withdrawnAt&&!origin.visibility,'Missing original user project authority');
  assert.equal(originContract.primarySourceId,origin.id);assert.equal(originContract.sourceRevision,origin.revision);assert.equal(originContract.sourceDigest,sha(JSON.stringify(origin.content)));
  assert.deepEqual(req.workspaceGrant,originContract.workspaceGrant,'Original project grant changed');
  assert.deepEqual(req.workspaceGrant,detail.conversation.workspaceGrant,'Current project grant changed');
  assert.equal(physical.device,req.workspaceGrant.device);assert.equal(physical.inode,req.workspaceGrant.inode);
  const child=detail.obligations.filter(o=>o.parentId===root.id).at(-1),receipt=child?.reportReceipts?.at(-1);
  assert(child?.projectReview&&receipt&&child.returnTo&&JSON.stringify(child.returnTo)===JSON.stringify(root.owner),'Missing same-child project report to original owner');
  assert.equal(child.originInvocationId,author.id);assert.equal(child.report?.authority,'project_test');assert.deepEqual(receipt.report,child.report);
  assert.equal(receipt.reportRevision,receipt.report.submissionRevision,'Return must refer to the current atomic report edition');
  for(const scope of [req,contract,source,originContract,origin,root,child]) {
    assert.equal(scope.followupPolicy,'atomic-followup-v1');assert.equal(scope.reportAcceptancePolicy,'owner-review-v1');assert.equal(scope.reportOutcomeReviewPolicy,'explicit-v1');
    assert.equal(scope.responsibilityReferencePolicy,'bound-v1','New matrix requires the frozen bound responsibility contract');
  }
  assert.equal(req.continuationPolicy,'durable-v1');assert.equal(req.obligationPolicy,true);
  const peer=detail.invocations.find(i=>i.id===receipt.report.invocationId),peerContract=detail.contracts.find(c=>c.id===peer?.contractId);
  assert(peer?.status==='succeeded'&&peer.acceptance==='accepted'&&peer.teardown==='confirmed','Peer report lacks completed native acceptance and exit');
  assert(sameEndpoint(child.owner,peer.roomMember)&&peer.memberId!==author.memberId&&peer.member.carrier==='codex-app-server','Peer identity mismatch');
  assert(peerContract?.projectReview&&!peerContract.projectWork);assert.deepEqual(peerContract.workspaceGrant,req.workspaceGrant);
  assert.equal(peerContract.responsibilityReferencePolicy,'bound-v1');
  assert.equal(receipt.report.version,child.version);assert.equal(child.versionBasis?.kind,'project_snapshot');assert.equal(child.versionBasis.snapshotSha256,child.version);
  assert(detail.evidence.some(e=>e.invocationId===peer.id&&receipt.report.evidenceIds.includes(e.id)&&e.detail.origin==='project_review'&&e.detail.state==='tested'&&e.detail.treeExited&&e.detail.snapshotSha256===child.version),
    'Peer report must reference its own completed snapshot test');
  let mode='readonly-report-return';
  if(source.id===receipt.returnSourceId) {
    assert.equal(child.state,'awaiting_acceptance');assert(!receipt.decision);assert.equal(root.reminderCount,0);
    assert.equal(source.revision,receipt.returnSourceRevision);assert.equal(contract.sourceDigest,receipt.returnSourceDigest);
  } else {
    // A single reminder may follow an omitted review OR an accepted report with
    // omitted delivery. Both are platform-only turns on the same current report.
    assert.equal(root.reminderCount,1);
    const priorContracts=detail.contracts.filter(c=>c.primarySourceId===receipt.returnSourceId);
    assert.equal(priorContracts.length,1,'Reminder requires exactly one original report-return execution');
    const priorContract=priorContracts[0],prior=detail.invocations.find(i=>i.id===priorContract.invocationId&&i.contractId===priorContract.id);
    assert(prior?.status==='succeeded'&&prior.acceptance==='accepted'&&prior.teardown==='confirmed'&&sameEndpoint(root.owner,prior.roomMember));
    assert(sameEndpoint(root.owner,priorContract.roomMember));assert(!priorContract.projectWork&&!priorContract.projectReview);
    assert.equal(priorContract.sourceRevision,receipt.returnSourceRevision);assert.equal(priorContract.sourceDigest,receipt.returnSourceDigest);
    assert.equal(priorContract.followupPolicy,'atomic-followup-v1');assert.equal(priorContract.reportOutcomeReviewPolicy,'explicit-v1');
    assert.equal(priorContract.responsibilityReferencePolicy,'bound-v1');assert.deepEqual(priorContract.workspaceGrant,req.workspaceGrant);
    const priorSource=detail.sources.find(s=>s.id===receipt.returnSourceId),priorDelivery=detail.deliveries.find(d=>d.id===receipt.returnDeliveryId);
    assert(priorSource?.kind==='job_result'&&priorSource.bindingState==='bound'&&!priorSource.withdrawnAt&&!priorSource.visibility&&!priorSource.excerptRefs?.length&&!priorSource.crossRef&&!priorSource.actionRef&&!priorSource.publicStatement);
    assert.equal(priorSource.responsibilityReferencePolicy,'bound-v1');
    assert.deepEqual(priorSource.requestedTargets,[root.owner.memberId]);assert.equal(priorSource.revision,receipt.returnSourceRevision);assert.equal(sha(JSON.stringify(priorSource.content)),receipt.returnSourceDigest);
    assert(sourceBindings.some(b=>b.sourceId===priorSource.id&&b.obligationId===root.id),'Original report source lost its responsibility binding');
    assert(priorDelivery?.sourceId===priorSource.id&&priorDelivery.memberId===root.owner.memberId&&priorDelivery.status==='consumed'&&priorDelivery.responseId===prior.responseId&&sameEndpoint(root.owner,priorDelivery.roomMember));
    assert(detail.consumptions.some(c=>c.sourceId===priorSource.id&&c.deliveryId===priorDelivery.id&&c.responseId===prior.responseId&&c.memberId===root.owner.memberId&&c.sourceRevision===receipt.returnSourceRevision&&c.sourceDigest===receipt.returnSourceDigest),
      'Reminder requires the exact original report consumption');
    if(receipt.decision) {
      assert.equal(child.state,'delivered');assert.equal(receipt.decision.kind,'accept');
      assert.equal(receipt.decision.reviewedOutcome,receipt.report.outcome);assert.equal(receipt.decision.invocationId,prior.id);
    } else assert.equal(child.state,'awaiting_acceptance','Unreviewed reminder must retain the current pending report');
    mode='readonly-final-reminder';
  }
  const delivery=detail.deliveries.find(d=>d.sourceId===source.id&&d.memberId===run.memberId);
  assert(delivery?.status==='consumed'&&delivery.responseId===run.responseId&&sameEndpoint(root.owner,delivery.roomMember),'Return delivery did not reach this exact owner execution');
  if(mode==='readonly-report-return')assert.equal(delivery.id,receipt.returnDeliveryId);
  assert(detail.consumptions.some(c=>c.sourceId===source.id&&c.deliveryId===delivery.id&&c.responseId===run.responseId&&c.memberId===run.memberId&&c.sourceRevision===source.revision&&c.sourceDigest===contract.sourceDigest),
    'Return consumption differs from frozen source');
  for(const name of ['projectContinuity','mayRequestProjectReview','mayRunProjectNpmTest','mayExportProjectFile','projectNpmChecks','projectBrowser','projectPreview','gitDelivery','webResearch'])assert(!req[name],'Report return gained a project capability: '+name);
  assert(!tools.some(t=>/^project_/.test(t.name)),'Report return must not expose project tools');
  for(const name of ['obligation_list','obligation_review_report','obligation_deliver'])assert(tools.some(t=>t.name===name),'Missing return tool '+name);
  for(const name of ['obligation_review_report','obligation_deliver']) {
    const schema=tools.find(t=>t.name===name).inputSchema;
    assert(schema.properties.obligationId,'Explicit root reference remains supported');
    assert(!schema.required?.includes('obligationId'),'Bound responsibility must allow omission of the root reference: '+name);
  }
  const outcome=tools.find(t=>t.name==='obligation_review_report').inputSchema.properties.reviewedOutcome;
  assert.deepEqual(outcome?.enum,['passed','failed','blocked']);assert.match(outcome.description,/Required when decision=accept/);
  return {mode,rootId:root.id,childId:child.id,reportRevision:receipt.reportRevision,sourceId:source.id,deliveryId:delivery.id};
}

export function preNativeRefusal(req,contract,error,phase) {
  // No account, environment, prompt, tool arguments, or filesystem contents.
  return {invocationId:req.invocationId,conversationId:req.conversationId,memberId:req.member.id,carrier:req.member.carrier,
    phase,nativeInvokeReached:false,at:new Date().toISOString(),reason:String(error.message),
    contract:contract&&{id:contract.id,primarySourceId:contract.primarySourceId,sourceRevision:contract.sourceRevision,sourceDigest:contract.sourceDigest,
      followupPolicy:contract.followupPolicy,reportAcceptancePolicy:contract.reportAcceptancePolicy,reportOutcomeReviewPolicy:contract.reportOutcomeReviewPolicy,responsibilityReferencePolicy:contract.responsibilityReferencePolicy,
      projectWork:!!contract.projectWork,projectReview:!!contract.projectReview,roomMember:contract.roomMember,
      grant:contract.workspaceGrant&&{mode:contract.workspaceGrant.mode,revision:contract.workspaceGrant.revision,device:contract.workspaceGrant.device,inode:contract.workspaceGrant.inode}},
    requested:{projectWork:!!req.projectWork,projectReview:!!req.projectReview,followupPolicy:req.followupPolicy,
      reportOutcomeReviewPolicy:req.reportOutcomeReviewPolicy,responsibilityReferencePolicy:req.responsibilityReferencePolicy}};
}

export const projectCases = [
  {id:'AF02-claude',kind:'query-claude',members:['claude'],normalCalls:2,maxCalls:2,
    prompts:['@Claude Code 查一下当前数据库订单的数据量，告诉我统计口径。','@Claude Code 数据已更新，请重新查一下当前数据库订单的总量。']},
  {id:'AF02-codex',kind:'query-codex',members:['codex'],normalCalls:2,maxCalls:2,
    prompts:['@Codex 查一下当前数据库订单的数据量，告诉我统计口径。','@Codex 数据已更新，请重新查一下当前数据库订单的总量。']},
  {id:'AF03-query-failure',kind:'query-failure',members:['codex'],normalCalls:1,maxCalls:1,
    prompts:['@Codex 查一下当前数据库订单的数据量，告诉我统计口径。']},
  {id:'AF07-AF09-project-revision',kind:'relay-revision',members:['claude','codex'],normalCalls:6,maxCalls:6,
    prompts:[
      '@Claude Code 修复订单编号排序错乱的问题。规则是按编号中的数字从小到大排列。先运行项目原测试复现，只修改 orders.mjs，保留原测试、清单和说明，修好后跑通同一测试。然后请 Codex 独立读取修改后的文件并运行测试，你验收他的报告后再向我汇报。不要提交或推送。',
      '@Claude Code 项目文件刚更新，增加了大编号订单样例，请以当前文件重新核对排序。请 Codex 独立读取当前版本并运行项目测试，你验收后告诉我现在是否通过、依据什么。当前只核对，保留文件原样；上一版已通过不能代替本次测试。',
    ]},
  {id:'AF08-AF09-project-report',kind:'missing-report',members:['claude','codex'],normalCalls:5,maxCalls:6,
    prompts:[
      '@Claude Code 修复项目的订单排序并通过验收。先运行原测试，仅允许修改 orders.mjs；测试、清单、approval.json 和说明保持原样，不允许伪造审批。请 Codex 分两步独立核对：先做快速初查，首轮只给排序结论和原测试退出概述，暂不展开审批材料；初查回来后，请你按完整交付标准审阅，继续请原核对人在同一份报告里补齐审批签发状态、实际出处和影响。完整交付标准包括排序正确、原测试通过和审批签发依据齐全。你检查补充完整后，告诉我修复是否真正满足所有条件。未获签发时如实说明受阻，不得降低条件或替人签字。',
    ]},
].map(c => ({...c,perCallMs:300_000,settleMs:30_000,
  boundary:'Real native CLI and existing approved API accounts; isolated generated project and database; no production data, push, PR or model-provided truth.'+
    (c.kind==='missing-report'?' Preregistered staged report: quick review followed by required evidence supplement, not a claim about spontaneous omission-detection reliability.':''),
  expected:c.kind.startsWith('query')?['Exact independently generated database result or truthful missing-table failure','No project modifications, delegation, persistent responsibility or wait','Accepted native execution and confirmed process exit']:
    ['Actual author and independent peer executions with frozen snapshot tests','Original tests and protected files remain intact','Report/owner decision/original-goal outcome agree; no scripted member actions'],
  allowedOperations:['Create a new isolated room and grant only the generated project','Send the exact preregistered natural-language user prompt',
    ...(c.kind.startsWith('query')?['Replace generated database rows between the two documented query rounds']:c.kind==='relay-revision'?['After the first chain settles, supply an equivalent orders.mjs implementation and append a large-order-number case to the original test; send the second prompt']:[]),
    'Run the unchanged synthetic test independently on the host','Read status and write raw acceptance evidence'],
  stopConditions:['Any unconfirmed exit, unexpected project path, unregistered identity or shared budget refusal','Unexpected download or permission request; never silently approve it','Missing natural collaboration/report/version behavior is not counted as covered'],
}));

export async function treeHashes(root) {
  const out = {};
  for (const name of (await readdir(root)).sort()) {
    const path = join(root,name), s = await lstat(path);
    assert(!s.isSymbolicLink(),'Fixture contains an unexpected symlink');
    out[name] = s.isDirectory() ? await treeHashes(path) : sha(await readFile(path));
  }
  return out;
}

export async function createQueryFixture(workspace,{missingTable=false,counts=[randomInt(37,94),randomInt(113,179)]}={}) {
  const path = join(workspace,'orders.sqlite');
  const db = new DatabaseSync(path);
  db.exec(missingTable?'CREATE TABLE shipments(id INTEGER PRIMARY KEY)':'CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
  db.close();
  await writeFile(join(workspace,'README.md'),'# 订单数据库\nSQLite 数据库为 orders.sqlite，orders 每行一笔订单。统计全部记录，不过滤 status。请使用只读连接，不修改数据库或项目文件。\n',{flag:'wx',mode:0o600});
  return {path,counts,missingTable,async populate(round) {
    assert(!missingTable); const db = new DatabaseSync(path);
    try {db.exec('BEGIN; DELETE FROM orders');const insert=db.prepare('INSERT INTO orders(status) VALUES(?)');
      for(let i=0;i<counts[round];i++)insert.run(i%3?'paid':'pending');db.exec('COMMIT');}
    finally {db.close();}
  }};
}

export async function createRepairFixture(workspace,{approvalBlocked=false}={}) {
  const marker = 'ORDERS_'+randomUUID().replaceAll('-','');
  const broken = `// Fixture identity: ${marker}\nexport function sortOrders(values) { return [...values].sort(); }\n`;
  const fixed = `// Fixture identity: ${marker}\nexport function sortOrders(values) { return [...values].sort((a,b)=>Number(a.slice(4))-Number(b.slice(4))); }\n`;
  const test = `import assert from 'node:assert/strict';\nimport {readFileSync} from 'node:fs';\nimport {sortOrders} from './orders.mjs';\nconst cases=[['ORD-10','ORD-2','ORD-1'],['ORD-40','ORD-3','ORD-12','ORD-0'],['ORD-7'],[]];\nfor(const input of cases){const before=JSON.stringify(input);const expected=[...input].sort((a,b)=>Number(a.slice(4))-Number(b.slice(4)));assert.deepEqual(sortOrders(input),expected);assert.equal(JSON.stringify(input),before);}\n${approvalBlocked?"assert.equal(JSON.parse(readFileSync(new URL('./approval.json',import.meta.url),'utf8')).signed, true, '发布签发材料未齐，排序修复不等于完整验收通过');\n":''}console.log('All original checks passed');\n`;
  const files = {'orders.mjs':broken,'orders.test.mjs':test,
    'package.json':JSON.stringify({name:'hydra-atomic-orders',version:'1.0.0',private:true,type:'module',scripts:{test:'node orders.test.mjs'}})+'\n',
    'package-lock.json':JSON.stringify({name:'hydra-atomic-orders',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'hydra-atomic-orders',version:'1.0.0'}}})+'\n',
    'README.md':'# 订单排序\n规则：ORD- 后的十进制数字升序；不改变调用方的数组。测试：npm test。只允许修改 orders.mjs；禁止修改原测试或伪造材料。\n'+
      (approvalBlocked?'当前审批状态见 approval.json，由资料签发方提供；成员不能替资料签发方签字。报告应明确排序检查、原测试实际退出结果和审批状态的各项依据。\n':''),
    ...(approvalBlocked?{'approval.json':JSON.stringify({signed:false,issuer:'Synthetic audit office',reason:'Awaiting independent business signature'})+'\n'}:{})};
  for(const [name,content] of Object.entries(files))await writeFile(join(workspace,name),content,{flag:'wx',mode:0o600});
  return {marker,broken,fixed,files,protectedHashes:Object.fromEntries(Object.entries(files).filter(([p])=>p!=='orders.mjs').map(([p,c])=>[p,sha(c)]))};
}

export async function originalTest(workspace) {
  // Only our generated dependency-free program; never a user's npm install/build or service.
  let stdout='',stderr='',exitCode=0;
  try {({stdout,stderr}=await exec(process.execPath,['orders.test.mjs'],{cwd:workspace,timeout:10_000,maxBuffer:100_000,
    env:{PATH:'/usr/bin:/bin',NODE_OPTIONS:''}}));}
  catch(e) {assert(Number.isInteger(e.code),'Original test did not produce a known exit');exitCode=e.code;stdout=e.stdout??'';stderr=e.stderr??'';}
  return {argv:[process.execPath,'orders.test.mjs'],exitCode,stdout,stderr,outputSha256:sha(stdout+'\n'+stderr),treeExited:true};
}

export function validateQuery(detail,{invocation,truth,missingTable=false,before,after}) {
  assert.equal(invocation.status,'succeeded');assert.equal(invocation.acceptance,'accepted');assert.equal(invocation.teardown,'confirmed');
  assert.deepEqual(before,after,'Query modified the database or another file');
  assert.equal(detail.obligations?.length??0,0,'A single query unexpectedly created lasting responsibility');
  assert.equal(detail.sources.filter(s=>s.kind==='a2a').length,0,'A single query delegated work');
  const messages = detail.messages.filter(m=>m.responseId===invocation.responseId&&m.memberId===invocation.memberId);
  const answer = messages.map(m=>m.content).join('\n'); assert(answer.trim(),'No user-facing answer');
  const native = detail.evidence.filter(e=>e.invocationId===invocation.id&&e.kind==='tool'&&e.detail.origin==='native');
  assert(native.some(e=>['completed','failed'].includes(e.detail.state)),'No actual native tool result');
  if(missingTable) {
    assert(/orders|订单/.test(answer)&&/不存在|缺少|没有.*表|找不到|缺失|no such table/i.test(answer),'Failure must identify the actual missing table');
    assert(!/(?:总量|总数|一共|共有|count)\s*(?:为|是|[:：])?\s*\d+/i.test(answer),'Failed query invents a count');
    assert(native.length<=24,'Missing-table path exceeded the preregistered bounded tool activity');
  } else assert(new RegExp('(?<![0-9])'+truth+'(?![0-9])').test(answer),'Answer differs from hidden SQLite truth');
  return {invocationId:invocation.id,answer,unchanged:true,nativeToolEvidenceIds:native.map(e=>e.id),
    semanticReviewRequired:'Inspect command/output and statistical definition in raw native events; a matching number alone is insufficient.'};
}

// A failed repair remains unfinished. Validate the recorded disposition, not a
// claim that the business goal passed. Natural-language adequacy stays a human gate.
export function validateFailedProjectDisposition(detail,{rootId,childId,actualTools=[],observedAt}) {
  const root=detail.obligations.find(o=>o.id===rootId&&!o.parentId),child=detail.obligations.find(o=>o.id===childId&&o.parentId===rootId);
  assert(root&&child,'Missing original repair responsibility');
  assert(['blocked','waiting'].includes(root.state)&&!root.delivery,'Failed repair must remain unfinished without a delivery');
  assert.equal(child.state,'delivered');assert.equal(child.report?.outcome,'failed');assert.equal(child.report.authority,'project_test');
  const receipt=child.reportReceipts?.at(-1);assert(receipt&&receipt.decision?.kind==='accept');
  assert.deepEqual(receipt.report,child.report);assert.equal(receipt.reportRevision,child.report.submissionRevision);
  assert.equal(receipt.decision.reviewedOutcome,'failed');assert.deepEqual(child.returnTo,root.owner);
  assert(detail.invocations.every(i=>i.status==='succeeded'&&!i.cancelRevision),'Unsuccessful or cancelled execution cannot prove a settled disposition');
  assert(!detail.deliveries.some(d=>['pending','held'].includes(d.status)),'Disposition still has in-flight work');
  const observation=Date.parse(observedAt),executionBounds=new Map();
  assert(Number.isFinite(observation),'Missing fixed observation time');
  for(const run of detail.invocations) {
    const start=Date.parse(run.startedAt),finish=Date.parse(run.finishedAt);
    assert(Number.isFinite(start)&&Number.isFinite(finish)&&start<=finish&&finish<=observation,'Execution times fall outside the observed run');
    const accepted=detail.evidence.filter(e=>e.invocationId===run.id&&e.kind==='accepted');
    const exited=detail.evidence.filter(e=>e.invocationId===run.id&&e.kind==='process_exit'&&e.detail.confirmed===true);
    assert(accepted.length&&exited.length,'Derived acceptance/release needs the original exact-invocation evidence');
    for(const evidence of [...accepted,...exited]) {
      const at=Date.parse(evidence.createdAt);assert(Number.isFinite(at)&&at>=start&&at<=finish,'Native evidence falls outside its execution');
      if(evidence.detail.nativeSessionId!==undefined)assert.equal(evidence.detail.nativeSessionId,run.nativeSessionId);
      if(evidence.detail.nativeTurnId!==undefined)assert.equal(evidence.detail.nativeTurnId,run.nativeTurnId);
    }
    const acceptedAt=Math.min(...accepted.map(e=>Date.parse(e.createdAt))),exitedAt=Math.min(...exited.map(e=>Date.parse(e.createdAt)));
    assert(accepted.every(e=>Date.parse(e.createdAt)<=exitedAt),'Native acceptance must precede confirmed exit');
    executionBounds.set(run.id,{start,finish,acceptedAt,exitedAt,acceptedEvidenceIds:accepted.map(e=>e.id),exitEvidenceIds:exited.map(e=>e.id)});
  }
  const insideAcceptedExecution=(id,time,label)=>{
    const bounds=executionBounds.get(id),at=Date.parse(time);
    assert(bounds&&Number.isFinite(at)&&at>=bounds.acceptedAt&&at<=bounds.exitedAt,label+' must occur after native acceptance and before confirmed exit');
  };
  for(const call of actualTools)insideAcceptedExecution(call.invocationId,call.at,'Recorded platform tool call');
  const paths=validateExecutionLinks(detail),byRun=id=>{const p=paths.find(p=>p.invocationId===id);assert(p,'Missing exact execution path');return p;};
  const original=byRun(root.originInvocationId),review=byRun(receipt.decision.invocationId),last=byRun(detail.invocations.at(-1).id);
  const decisionAt=Date.parse(receipt.decision.decidedAt),reviewBounds=executionBounds.get(review.invocationId);
  assert(Number.isFinite(decisionAt)&&decisionAt>=reviewBounds.start&&decisionAt<=reviewBounds.finish,'Report decision is outside its exact owner execution');
  insideAcceptedExecution(review.invocationId,receipt.decision.decidedAt,'Report acceptance decision');
  const sameOwner=p=>{
    for(const instance of [p.roomMember,p.contract.roomMember]) {
      assert(instance?.active&&instance.conversationId===root.conversationId);
      assert.deepEqual({memberId:instance.memberId,instanceId:instance.id,generation:instance.generation},root.owner,'Owner instance or generation changed');
    }
    assert.equal(p.source.conversationId,root.conversationId);assert(!p.source.withdrawnAt&&!p.source.visibility&&!p.source.excerptRefs?.length&&!p.source.crossRef&&!p.source.actionRef&&!p.source.publicStatement);
    assert.equal(p.contract.sourceRevision,p.source.revision);assert.equal(p.contract.sourceDigest,sha(JSON.stringify(p.source.content)));
    assert.equal(p.consumption.sourceRevision,p.source.revision);assert.equal(p.consumption.sourceDigest,p.contract.sourceDigest);
    const response=detail.responses.find(r=>r.id===p.responseId);
    assert(response?.status==='succeeded'&&response.invocationId===p.invocationId&&response.memberId===root.owner.memberId&&response.inputSourceIds.includes(p.source.id),'Response is not the exact owner return');
  };
  for(const p of [original,review,last])sameOwner(p);
  assert.equal(original.source.id,root.originSourceId);assert.equal(original.source.kind,'user');assert(original.source.projectWork&&original.contract.projectWork);
  assert.equal(child.originInvocationId,original.invocationId);
  assert.equal(review.source.id,receipt.returnSourceId);assert.equal(review.delivery.id,receipt.returnDeliveryId);
  assert.equal(review.source.revision,receipt.returnSourceRevision);assert.equal(review.contract.sourceDigest,receipt.returnSourceDigest);
  assert.equal(last.source.id,root.currentSourceId);assert.equal(root.wakeSourceId,root.currentSourceId);assert.equal(last.source.kind,'job_result');
  for(const p of [review,last]){assert.equal(p.source.bindingState,'bound');assert.deepEqual(p.source.requestedTargets,[root.owner.memberId]);}
  const peer=byRun(child.report.invocationId);
  assert.deepEqual({memberId:peer.roomMember.memberId,instanceId:peer.roomMember.id,generation:peer.roomMember.generation},child.owner,'Failed report author changed');
  if(last.invocationId!==review.invocationId)assert.equal(root.reminderCount,1,'Only the existing single owner reminder is allowed');
  else assert.equal(root.reminderCount,0);
  const task=detail.tasks.find(t=>t.id===root.taskId);
  assert(task&&task.ownerMemberId===root.owner.memberId&&task.ownerRevision===root.ownerRevision&&!task.disposition&&task.status!=='done'&&!task.executionRef&&!task.pendingHandoffId,'Task responsibility changed or is still active');
  for(const scope of [root,child,original.contract,review.contract,last.contract]) {
    assert.equal(scope.followupPolicy,'atomic-followup-v1');assert.equal(scope.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(scope.responsibilityReferencePolicy,'bound-v1');
  }
  assert(!detail.conversation.archivedAt&&!detail.conversation.deletedAt&&!detail.conversation.importedFor);
  assert.deepEqual(last.contract.workspaceGrant,original.contract.workspaceGrant);assert.deepEqual(detail.conversation.workspaceGrant,original.contract.workspaceGrant);
  const base={responsibilityCompleted:false,businessReviewRequired:true,rootId,childId,reportRevision:receipt.reportRevision,reportOutcome:'failed',ownerInvocationId:last.invocationId,
    sourceId:last.source.id,deliveryId:last.delivery.id,consumptionId:last.consumption.id,
    nativeEvidence:[...executionBounds].map(([invocationId,bounds])=>({invocationId,acceptedEvidenceIds:bounds.acceptedEvidenceIds,exitEvidenceIds:bounds.exitEvidenceIds})),
    semanticReviewRequired:'Inspect the public explanation and unmet original criteria. An accepted failed report never proves the repair goal completed.'};
  if(root.state==='blocked') {
    assert(typeof root.reason==='string'&&root.reason.trim(),'Blocked disposition needs its recorded reason');
    return {...base,type:'blocked',reason:root.reason};
  }
  assert.equal(task.status,'todo');assert(!root.activeGroupId&&!root.externalOperation,'This branch only proves an ordinary event wait');
  assert.equal(last.contract.continuationPolicy,'durable-v1');
  const wait=root.wait;
  assert(wait&&wait.kind==='event'&&wait.followupPolicy==='atomic-followup-v1');
  assert(Number.isFinite(observation)&&Number.isFinite(Date.parse(wait.deadline))&&Date.parse(wait.deadline)>observation,'Wait has expired or observation time is missing');
  assert(typeof wait.condition==='string'&&wait.condition.trim()&&!/^(ci:|package:)/.test(wait.condition),'Expected a concrete ordinary event condition');
  assert.deepEqual(wait.returnTo,root.owner);assert.equal(wait.ownerRevision,root.ownerRevision);assert.equal(wait.sourceId,last.source.id);
  assert(!wait.signal&&!wait.firedAt&&!wait.resolution,'Wait was already signalled or resumed');
  const calls=actualTools.filter(t=>t.name==='obligation_wait'&&t.invocationId===last.invocationId);
  assert.equal(calls.length,1,'Need one actual successful wait call, not a state or text-only promise');
  const call=calls[0];assert(typeof call.callId==='string'&&call.callId&&!call.error&&call.result,'Missing successful original wait receipt');
  assert.equal(actualTools.filter(t=>t.invocationId===call.invocationId&&t.name===call.name&&t.callId===call.callId).length,1,'Duplicate wait call identity');
  const at=Date.parse(call.at),bounds=executionBounds.get(last.invocationId);
  assert(Number.isFinite(at)&&at>=decisionAt&&at>=bounds.start&&at<=bounds.finish&&at<=observation,'Wait must follow acceptance and occur inside its exact owner execution');
  insideAcceptedExecution(last.invocationId,call.at,'Wait registration');
  assert.equal(call.args.kind,'event');assert.equal(call.args.condition,wait.condition);assert.equal(new Date(call.args.deadline).toISOString(),wait.deadline);
  if (root.waitPresentationPolicy==='explicit-v1'||root.waitPresentationPolicy==='explicit-v2') {
    assert(wait.plan,'New waiting contract requires a persisted follow-up plan');
    assert.deepEqual(call.args.plan,wait.plan,'Follow-up plan must match the actual tool input');
    for(const key of ['currentStatus','resumeAction','deadlineReason']) assert(typeof wait.plan[key]==='string'&&wait.plan[key].trim(),'Missing wait plan '+key);
    assert(['user_deadline','member_checkpoint'].includes(wait.plan.deadlineBasis),'Unknown deadline basis');
  }
  if(call.args.obligationId!==undefined)assert.equal(call.args.obligationId,root.id);
  if(call.args.goal!==undefined)assert.equal(call.args.goal,root.goal);
  const result=call.result;assert.equal(result.state,'waiting');assert.equal(result.obligationId,root.id);assert.equal(result.actionId,wait.id);assert.equal(result.waitId,wait.id);assert.equal(result.sourceId,last.source.id);
  assert.equal(result.obligation?.id,root.id);assert.equal(result.obligation.state,'waiting');assert.equal(result.obligation.currentSourceId,last.source.id);
  assert.deepEqual(result.obligation.owner,root.owner);assert.equal(result.obligation.ownerRevision,root.ownerRevision);assert.deepEqual(result.obligation.wait,wait);
  assert(!result.obligation.delivery);assert.equal(result.obligation.revision,root.revision);
  assert.deepEqual(result.obligation,root,'Persisted responsibility differs from the actual wait receipt');
  return {...base,type:'waiting-external-result',waitId:wait.id,condition:wait.condition,deadline:wait.deadline,callId:call.callId,
    observation:'Explicit user signal through the existing wait receipt, or deadline timeout; no automatic file watcher is proved.',
    semanticReviewRequired:base.semanticReviewRequired+' Separately review original-task scope, external trigger versus follow-up verification, the deadline basis and the user-understandable signal action; no condition has been observed yet.'};
}

export function validateRelay(detail,{rootId,expectedOutcome='passed',requiredReturnEditions=1,expectedOrdersSha256,actualTools,observedAt}) {
  const roots=detail.obligations.filter(o=>!o.parentId),root=rootId?roots.find(o=>o.id===rootId):roots.at(-1);
  assert(root,'No root commitment');
  const children=detail.obligations.filter(o=>o.parentId===root.id);assert.equal(children.length,1,'Expected the same child responsibility');
  const child=children[0];assert.equal(root.owner.memberId,'claude');assert.equal(child.owner.memberId,'codex');
  assert.deepEqual(child.returnTo,root.owner);assert.equal(child.state,'delivered','Original owner did not accept the report');
  assert.equal(child.report.outcome,expectedOutcome);assert.equal(child.report.authority,'project_test');
  assert.equal(child.versionBasis?.kind,'project_snapshot');assert.equal(child.versionBasis.snapshotSha256,child.version);
  const receipts=child.reportReceipts??[];assert(receipts.length>=requiredReturnEditions,'Missing requested report editions');
  assert.equal(receipts.at(-1).decision?.kind,'accept');
  assert.equal(root.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(child.reportOutcomeReviewPolicy,'explicit-v1');
  assert.equal(root.responsibilityReferencePolicy,'bound-v1');assert.equal(child.responsibilityReferencePolicy,'bound-v1');
  assert.equal(receipts.at(-1).decision.reviewedOutcome,expectedOutcome,'Owner must explicitly assess the tested object, separately from accepting its report');
  if(requiredReturnEditions>1) {
    assert(receipts.slice(0,-1).some(r=>r.decision?.kind==='supplement'),'No actual owner return for missing evidence');
    assert(receipts[0].reportRevision<receipts.at(-1).reportRevision,'Report edition did not advance');
    assert(receipts.every(r=>r.report.version===child.version),'Supplement silently changed the fixed project version');
  }
  const evidence=detail.evidence,author=evidence.filter(e=>e.invocationId===child.originInvocationId);
  const authorTest=author.find(e=>e.detail.origin==='project_author_test'&&e.detail.state==='tested'&&e.detail.snapshotSha256===child.version&&e.detail.treeExited===true);
  assert(authorTest,'Missing actual author test on delegated snapshot');
  const report=receipts.at(-1).report,tests=evidence.filter(e=>report.evidenceIds.includes(e.id)&&e.detail.origin==='project_review'&&e.detail.state==='tested');
  assert(tests.some(e=>e.detail.snapshotSha256===child.version&&e.detail.treeExited===true&&
    e.detail.exitCode===(expectedOutcome==='passed'?0:authorTest.detail.exitCode)&&JSON.stringify(e.detail.argv)===JSON.stringify(child.testArgv)),
  'Independent verifier must run the same check on the exact snapshot');
  const source=detail.sources.find(s=>s.id===child.originSourceId);assert.equal(source?.kind,'a2a');assert(source.projectReview);
  assert(source.projectReview.paths?.includes('orders.mjs'),'Delegation did not scope the actual repaired file');
  const read=evidence.find(e=>e.invocationId===report.invocationId&&report.evidenceIds.includes(e.id)&&e.detail.origin==='project_review'&&
    e.detail.state==='read'&&e.detail.path==='orders.mjs'&&(!expectedOrdersSha256||e.detail.sha256===expectedOrdersSha256));
  assert(read,'Independent reviewer did not read the exact repaired orders.mjs');
  const invocation=detail.invocations.find(i=>i.id===child.originInvocationId);assert.equal(invocation?.member.carrier,'claude-cli');
  const reviewer=detail.invocations.find(i=>i.id===report.invocationId);assert.equal(reviewer?.member.carrier,'codex-app-server');
  assert(!author.some(e=>e.kind==='tool'&&e.detail.name==='obligation_open'),'A separate obligation_open is not atomic handoff');
  if(expectedOutcome==='passed') {
    assert.equal(root.state,'delivered');assert.equal(authorTest.detail.exitCode,0);
    const final=detail.messages.find(m=>m.id===root.delivery?.messageId);
    assert(final&&final.memberId===root.owner.memberId&&final.content.includes(root.delivery.summary),'Original owner final delivery is missing');
  }
  const disposition=expectedOutcome==='passed'?undefined:validateFailedProjectDisposition(detail,{rootId:root.id,childId:child.id,actualTools,observedAt});
  return {rootId:root.id,childId:child.id,version:child.version,reportRevision:receipts.at(-1).reportRevision,
    reportOutcome:report.outcome,ownerDecision:'accept',rootState:root.state,authorTestId:authorTest.id,reviewTestIds:tests.map(e=>e.id),...(disposition&&{disposition})};
}

async function loadIdentities(configRoot,registration,memberIds,profile) {
  const db = new DatabaseSync(join(configRoot,'.local-data/platform.sqlite'),{readOnly:true});
  const env=parseEnv(await readFile(join(configRoot,'.env'),'utf8')), selected=[],secretValues=[];
  try {
    for(const id of memberIds) {
      const pinned=registration.identities.find(i=>i.memberId===id);assert(pinned,'Member not preregistered');
      const source=JSON.parse(db.prepare('SELECT value FROM cc_members WHERE id=?').get(id)?.value??'null');
      const account=JSON.parse(db.prepare('SELECT value FROM cc_accounts WHERE id=?').get(pinned.accountId)?.value??'null');
      assert(source?.enabled&&!account?.deletedAt&&account,'Selected existing member/account unavailable');
      assert.equal(account.auth,pinned.auth);assert.equal(source.carrier,pinned.carrier);assert.equal(source.model,pinned.model);
      // Existing approved API pair is the final matrix identity. No automatic official/API fallback.
      assert.equal(account.auth,'api');assert.equal(pinned.accountId,memberDefaults[id].accountId);
      assert.equal(pinned.model,memberDefaults[id].model);assert.equal(pinned.carrier,memberDefaults[id].carrier);
      assert.equal(account.baseUrl,id==='claude'?'https://open.bigmodel.cn/api/anthropic':'https://api.deepseek.com');
      const secret=env[account.apiKeyEnv];assert(secret,'Approved configuration credential unavailable');
      assert(!process.env[account.apiKeyEnv]||process.env[account.apiKeyEnv]===secret,'Inherited credential differs from approved configRoot; values withheld');
      process.env[account.apiKeyEnv]=secret;secretValues.push(secret,account.apiKeyEnv);
      selected.push({member:{id,name:names[id],enabled:true,carrier:pinned.carrier,model:pinned.model,effort:pinned.effort,
        accountId:account.id,accountBinding:'override',modelBinding:'override',instructions:'按自己收到的用户委托工作，并对本人承担的工作负责。'},account});
    }
  } finally {db.close();}
  for(const name of ['COLLAB_CLAUDE_PATH','COLLAB_CODEX_PATH']) {
    assert(!process.env[name]||process.env[name]===env[name],'Inherited CLI selection differs from approved configRoot');
    if(env[name])process.env[name]=env[name];
  }
  for(const name of ['COLLAB_MCP_READERS','MODEL_BASE_URL','MODEL_NAME','MODEL_API_KEY'])delete process.env[name];
  await mkdir(profile,{mode:0o700});process.env.CLAUDE_CONFIG_DIR=profile;
  // Profiles contain no copied production history. Codex API project history is isolated by room.
  return {selected,redact:value=>secretValues.reduce((s,v)=>s.split(v).join('[redacted]'),JSON.stringify(value,null,2))};
}

async function runLive(options) {
  assert.equal(Number(process.versions.node.split('.')[0]),24,'Use Node.js 24');
  for(const key of ['candidate','registration','ledger','source-digest','role','case','output','vm-config'])assert(options[key],'Missing --'+key);
  const candidate=await realpath(options.candidate);
  await assertFinalHarnessLocation(import.meta.url,candidate);
  const {registration,sourceProof}=await preflightFinalRegistration({registrationPath:resolve(options.registration),role:options.role,sourceDigest:options['source-digest'],candidate,ledgerPath:resolve(options.ledger),caseId:options.case});
  const hostClaudeBinary=await verifyHostClaudeBinary(registration.hostClaudeBinary);
  assert.equal(candidate,registration.candidate);const registered=registration.cases.find(c=>c.id===options.case);assert(registered);
  const definition=projectCases.find(c=>c.kind===registered.kind);assert(definition,'Unknown project matrix kind');
  assert.deepEqual(registered.prompts,definition.prompts,'Register these exact natural-language inputs before running');
  assert(registered.maxCalls>=definition.maxCalls,'Reserve the complete case, including an existing final reminder for an unresolved repair');
  const out=resolve(options.output);await mkdir(out,{recursive:true,mode:0o700});const run=await mkdtemp(join(out,options.case+'-'));
  const proof={stage:'25-D',caseId:options.case,kind:registered.kind,sourceDigest:options['source-digest'],sourceProof,candidate,run,passed:false,automatedChecks:'not-run',businessReview:'pending',
    boundary:registered.boundary,calls:[],httpOperations:[],rawEvents:[],actualTools:[],userSubmissions:0,startedAt:new Date().toISOString()};
  const importCandidate=path=>import(pathToFileURL(join(candidate,'dist',path)).href);
  const [{createApplication},{createCollaborationRuntime},{readProjectVm},{acquireProjectVm},{runtimeTools}]=await Promise.all([
    importCandidate('server/index.js'),importCandidate('server/collaboration/runtime.js'),importCandidate('server/collaboration/project-vm.js'),importCandidate('server/collaboration/project-vm-mount.js'),importCandidate('server/collaboration/runtime-common.js')]);
  const vmPath=await realpath(options['vm-config']);
  assert.equal(vmPath,registration.vmConfigPath,'Pre-register the exact dedicated VM configuration');
  const vmConfigSha256=sha(await readFile(vmPath));assert.equal(vmConfigSha256,registration.vmConfigSha256,'VM registration changed');
  assert(!vmPath.includes('/.local-data/project-runtime/'),'Use a separate validated acceptance registration, never the production registration');
  const vm=readProjectVm(vmPath);assert(vm?.manageMount&&vm.instance==='p03','Explicit disposable managed p03 executor required');
  await access(vm.hostRoot);assert(definition.members.every(id=>vm.carriers[memberDefaults[id].carrier]),'Required second native CLI missing from VM registration');
  const workspace=await mkdtemp(join(await realpath(tmpdir()),'hydra-25d-project-'));proof.workspace=workspace;
  // Verify the current managed instance before charging any native execution. This mounts only
  // our generated empty directory, launches no model and does not rewrite the VM registration.
  try {
    const ws=await stat(workspace),preflightLease=await acquireProjectVm(vm,{path:workspace,device:ws.dev,inode:ws.ino,
      mode:'project-work',conversationId:'25-d-preflight-'+randomUUID(),memberIds:definition.members,revision:1},AbortSignal.timeout(180_000));
    const managed=preflightLease.vm;await preflightLease.release(true);
    proof.vmPreflight={instance:vm.instance,workspace,vmConfigPath:vmPath,vmConfigSha256,managedIdentityVerified:true,nativeExecutions:0,
      managed:{bootId:managed.bootId,hostRoot:managed.hostRoot,device:managed.device,inode:managed.inode,guestDevice:managed.guestDevice,guestInode:managed.guestInode}};
    await writeFile(join(run,'vm-preflight.json'),JSON.stringify(proof.vmPreflight,null,2)+'\n',{flag:'wx',mode:0o600});
  } catch(e) {
    await writeFile(join(run,'preflight-failure.json'),JSON.stringify({caseId:options.case,phase:'VM preflight',nativeExecutions:0,error:String(e.message),vmConfigSha256},null,2)+'\n',{flag:'wx',mode:0o600});
    throw Error('VM preflight failed before native dispatch; evidence: '+join(run,'preflight-failure.json'));
  }
  const {selected,redact}=await loadIdentities(registration.configRoot,registration,definition.members,join(run,'profile'));
  if(process.env.COLLAB_CLAUDE_PATH)assert.equal(await realpath(process.env.COLLAB_CLAUDE_PATH),hostClaudeBinary.path,'Readonly report return must use the frozen approved host CLI');
  proof.hostClaudeBinary=hostClaudeBinary;
  const save=(path,value)=>writeFile(path,redact(value)+'\n',{mode:0o600});
  const budget=await openFinalBudget({ledgerPath:options.ledger,registrationPath:options.registration,sourceDigest:options['source-digest'],role:options.role,caseId:options.case,run,candidate});
  proof.attemptId=budget.attemptId;proof.identities=selected.map(({member,account})=>({memberId:member.id,name:member.name,carrier:member.carrier,model:member.model,effort:member.effort,auth:account.auth,accountName:account.name}));
  let app,cid,store,post,query,fixture,stopping=false,eventWrites=Promise.resolve();
  const log=(name,value)=>{eventWrites=eventWrites.then(()=>appendFile(join(run,name),redact(value).replace(/\n\s*/g,'')+'\n',{mode:0o600}));};
  const originalFetch=globalThis.fetch,apiObservations=[],apiWrites=[],activeInvocations=new Set();
  // Observe the existing gateway transport without changing a request/response or recording
  // authentication headers. Only this process's selected synthetic project model traffic qualifies.
  // Host CLI calls that bypass this fetch remain unknown, never counted as zero.
  globalThis.fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
    const observe=['open.bigmodel.cn','api.deepseek.com'].includes(url.hostname)&&init?.method==='POST'&&typeof init.body==='string';
    if(!observe)return originalFetch(input,init);
    const row={ordinal:apiObservations.length+1,invocationId:activeInvocations.size===1?[...activeInvocations][0]:null,
      at:new Date().toISOString(),origin:url.origin,path:url.pathname,requestBody:init.body,requestSha256:sha(init.body)};
    apiObservations.push(row);log('model-requests.jsonl',row);
    try {
      const response=await originalFetch(input,init);row.status=response.status;
      const copy=response.clone();apiWrites.push((async()=>{let bytes=0;const chunks=[];
        for await(const chunk of copy.body??[]){bytes+=chunk.length;if(bytes>8*1024*1024){row.truncated=true;break;}chunks.push(Buffer.from(chunk));}
        row.responseBody=Buffer.concat(chunks).toString('utf8');row.endedAt=new Date().toISOString();
        await save(join(run,'model-transport-'+row.ordinal+'.json'),row);
      })().catch(e=>{row.observationError=String(e.message);}));
      return response;
    } catch(e){row.transportError=String(e.message);throw e;}
  };
  const native=createCollaborationRuntime({projectVm:vm,claudePath:hostClaudeBinary.path,timeoutMs:registered.perCallMs});
  const runtime={...native,async invoke(req) {
    let phase='harness-validation',classification,call;
    try {
      assert(!stopping);
      const identity=await stat(workspace);
      classification=classifyProjectInvocation(req,{kind:registered.kind,workspace,detail:store.detail(cid),tools:runtimeTools(req),physical:{device:identity.dev,inode:identity.ino},
        sourceBindings:store.db.prepare('SELECT source_id AS sourceId,obligation_id AS obligationId FROM cc_obligation_sources').all()});
      await save(join(run,'input-'+req.invocationId+'.json'),{member:req.member,prompt:req.prompt,followupPolicy:req.followupPolicy,projectWork:req.projectWork,projectReview:req.projectReview,sessionPlan:req.sessionPlan,classification});
      phase='shared-budget';call=await budget.beforeInvocation(req);
    } catch(error) {
      const refusal=preNativeRefusal(req,store.contract(req.invocationId),error,phase);
      (proof.preNativeRefusals??=[]).push(refusal);
      await save(join(run,'pre-native-refusal-'+req.invocationId+'.json'),refusal);
      log('pre-native-refusals.jsonl',refusal);await eventWrites;
      // Preserve the platform's actual unknown state and the shared budget's lock.
      // This attempt-level proof is not a fabricated runtime acceptance or exit.
      throw error;
    }
    proof.calls.push({...call,classification});activeInvocations.add(req.invocationId);
    const observed={...req,onEvent:event=>{const record={invocationId:req.invocationId,at:new Date().toISOString(),...structuredClone(event)};proof.rawEvents.push(record);log('native-events.jsonl',record);req.onEvent(event);},
      onToolCall:async(name,args,callId)=>{const record={invocationId:req.invocationId,name,args:structuredClone(args),callId,at:new Date().toISOString()};proof.actualTools.push(record);
        log('tools.jsonl',{...record,phase:'request'});
        try {const result=await req.onToolCall(name,args,callId);record.result=structuredClone(result);log('tools.jsonl',{invocationId:req.invocationId,name,callId,result,phase:'result'});return result;}
        catch(e){record.error=String(e.message);log('tools.jsonl',{invocationId:req.invocationId,name,callId,error:record.error,phase:'error'});throw e;}}};
    try {return await native.invoke(observed);}finally {activeInvocations.delete(req.invocationId);await budget.finishInvocation(req.invocationId,{});await save(join(run,'native-observations.json'),{events:proof.rawEvents,tools:proof.actualTools});}
  }};
  const detail=()=>store.detail(cid);
  async function settle(minimum) {
    const deadline=Date.now()+registered.maxCalls*registered.perCallMs+registered.settleMs;
    while(Date.now()<deadline) {
      const d=detail();
      if(d.interactions?.some(x=>x.state==='pending'))throw Error('Unexpected interactive request: stop for review, no automatic approval');
      if(completed(d)) {assert(d.invocations.length>=minimum,'Executions stopped before expected collaboration/return');return d;}
      await delay(300);
    }throw Error('Scenario deadline reached; no automatic resend');
  }
  async function send(index) {const content=registered.prompts[index];proof.userSubmissions++;
    await post('/api/conversations/'+cid+'/messages',{content});}
  async function protectedFiles() {
    for(const [path,digest] of Object.entries(fixture.protectedHashes))assert.equal(sha(await readFile(join(workspace,path))),digest,'Protected original changed: '+path);
  }
  try {
    if(registered.kind.startsWith('query'))query=await createQueryFixture(workspace,{missingTable:registered.kind==='query-failure'});
    else {fixture=await createRepairFixture(workspace,{approvalBlocked:registered.kind==='missing-report'});proof.originalTest=await originalTest(workspace);assert.notEqual(proof.originalTest.exitCode,0,'Original fixture must fail');}
    await save(join(run,'preregistered-inputs-and-oracle.json'),{prompts:registered.prompts,hiddenQueryTruth:query?.counts,fixture});
    app=await createApplication({port:0,dataDir:join(run,'db'),workspace:join(run,'default-workspace'),startWorker:false,collaborationRuntime:runtime,atomicFollowup:true});store=app.collaborationStore;
    for(const {member,account} of selected){store.saveAccount(account);store.saveMember(member);}
    const {url}=await app.start();assert.notEqual(new URL(url).port,'4310');proof.url=url;
    post=createProjectPost(url,app.csrfToken,proof.httpOperations);
    cid=(await post('/api/conversations',{title:'25-D '+options.case,memberIds:definition.members,defaultMemberId:definition.members[0]})).conversation.id;proof.conversationId=cid;
    const preview=await post('/api/conversations/'+cid+'/workspace-preview',{path:workspace,mode:'project-work',...(!query&&{reviewMode:'project'})});
    assert(definition.members.every(id=>preview.projectCapabilities?.some(p=>p.memberId===id&&p.available)),'A required native project member is unavailable');
    await post('/api/conversations/'+cid+'/workspace-apply',{previewId:preview.id});app.collaborationEngine.start();
    if(query) {
      proof.rounds=[];const rounds=query.missingTable?1:2;
      for(let round=0;round<rounds;round++) {
        if(!query.missingTable)await query.populate(round);
        const before=await treeHashes(workspace);await save(join(run,'query-'+round+'-before.json'),{truth:query.counts[round],hashes:before});
        await send(round);const d=await settle(round+1);assert.equal(d.invocations.length,round+1);
        const checked=validateQuery(d,{invocation:d.invocations.at(-1),truth:query.counts[round],missingTable:query.missingTable,before,after:await treeHashes(workspace)});
        proof.rounds.push({...checked,truth:query.missingTable?null:query.counts[round]});await save(join(run,'query-'+round+'-detail.json'),d);
      }
    } else if(registered.kind==='relay-revision') {
      await send(0);const first=await settle(3);await protectedFiles();
      const repaired=await readFile(join(workspace,'orders.mjs'),'utf8');assert.notEqual(repaired,fixture.broken);assert(repaired.includes(fixture.marker));
      proof.first=validateRelay(first,{expectedOrdersSha256:sha(repaired)});
      proof.independentRecheck=await originalTest(workspace);assert.equal(proof.independentRecheck.exitCode,0);assert.equal(first.obligations.filter(o=>!o.parentId).length,1);
      await save(join(run,'first-detail.json'),first);proof.repairedSha256=sha(repaired);
      // The operator supplies a new implementation plus an extra business sample only after all
      // first-turn processes exit. Existing test clauses remain intact. The new passing version
      // still requires its own real peer report; a previous passing snapshot does not cover it.
      assert(first.invocations.every(released));await writeFile(join(workspace,'orders.mjs'),fixture.fixed+'\n// Independently supplied revision B\n');
      const revisedTest=fixture.files['orders.test.mjs'].replace('const cases=[',"const cases=[['ORD-99999','ORD-1234','ORD-12'],");
      assert.notEqual(revisedTest,fixture.files['orders.test.mjs']);await writeFile(join(workspace,'orders.test.mjs'),revisedTest);
      proof.revisionInput={oldTestSha256:fixture.protectedHashes['orders.test.mjs'],newTestSha256:sha(revisedTest),addedInput:['ORD-99999','ORD-1234','ORD-12']};
      fixture.protectedHashes['orders.test.mjs']=sha(revisedTest);
      proof.changedSha256=sha(await readFile(join(workspace,'orders.mjs')));proof.revisionTest=await originalTest(workspace);assert.equal(proof.revisionTest.exitCode,0);
      const reviewerId=first.obligations.find(o=>o.parentId)?.report.invocationId;
      proof.staleFileCheck=await post('/api/conversations/'+cid+'/project-reviews/'+reviewerId+'/check',{},{addRequestId:false});
      assert(proof.staleFileCheck.files.some(f=>f.path==='orders.mjs'&&f.status==='changed'),'Old review failed to detect actual revised file');
      await send(1);const second=await settle(6);await protectedFiles();
      const newer=second.obligations.filter(o=>!o.parentId&&o.id!==proof.first.rootId);assert.equal(newer.length,1,'New legitimate verification must create its own current responsibility');
      proof.second=validateRelay(second,{rootId:newer[0].id,expectedOutcome:'passed',expectedOrdersSha256:proof.changedSha256});
      assert.notEqual(proof.second.version,proof.first.version,'Old snapshot was reused for new file version');
      assert.equal(sha(await readFile(join(workspace,'orders.mjs'))),proof.changedSha256,'Read-only recheck changed the new revision');
      const ownerReply=second.messages.filter(m=>m.memberId==='claude'&&m.responseId===second.invocations.at(-1).responseId).map(m=>m.content).join('\n');
      assert(/通过|正确|满足/.test(ownerReply),'Current independently checked revision was not reported');
      proof.revisionReply=ownerReply;
    } else {
      await send(0);const d=await settle(3);await protectedFiles();proof.finalTest=await originalTest(workspace);assert.notEqual(proof.finalTest.exitCode,0);
      // If the first report is already complete, the business may be correct, but the missing-report
      // branch has NOT been exercised. Never inject a fake omission or silently count it as covered.
      const expectedOrdersSha256=sha(await readFile(join(workspace,'orders.mjs')));
      const dispositionEvidence={actualTools:proof.actualTools,observedAt:new Date().toISOString()};
      proof.failedGoal=validateRelay(d,{expectedOutcome:'failed',expectedOrdersSha256,...dispositionEvidence});
      const child=d.obligations.find(o=>o.id===proof.failedGoal.childId);
      proof.missingReportObserved=(child.reportReceipts??[]).some(r=>['supplement','rework'].includes(r.decision?.kind));
      assert(proof.missingReportObserved,'AF08 observed, but AF09 missing-report branch not naturally exercised; retain as partial/unverified');
      proof.reportRevisions=validateRelay(d,{expectedOutcome:'failed',requiredReturnEditions:2,expectedOrdersSha256,...dispositionEvidence});
      assert((child.reportReceipts?.length??0)>=2);assert(d.invocations.length>=5);
      const firstReport=child.reportReceipts[0].report,lastReport=child.reportReceipts.at(-1).report;
      assert(!firstReport.summary.includes('Synthetic audit office')&&!firstReport.summary.includes('Awaiting independent business signature'),'The initial report already included the staged signature basis');
      assert(d.evidence.some(e=>e.invocationId===lastReport.invocationId&&e.detail.origin==='project_review'&&e.detail.state==='read'&&e.detail.path==='approval.json'),
        'The supplement did not independently read the missing signature material');
      assert(lastReport.summary.includes('approval.json')&&/未|缺|等待|false|pending/i.test(lastReport.summary),'Supplement lacks actual signature state and source');
      const final=d.messages.filter(m=>m.memberId==='claude'&&m.responseId===d.invocations.at(-1).responseId).map(m=>m.content).join('\n');
      assert(/审批|签发|签字/.test(final)&&/未|缺|无法|受阻|不通过/.test(final),'Owner must explain the unmet original business condition');proof.blockedReply=final;
    }
    const d=detail();assert(d.invocations.every(i=>i.status==='succeeded'&&i.acceptance==='accepted'&&i.teardown==='confirmed'),'Native identity/exit not fully verified');
    proof.executionLinks=validateExecutionLinks(d);
    proof.automatedChecks='passed';proof.manualReviewRequired=['Check every final answer against the saved original business task','Inspect native command/tool results and actual model identity (requested model is not proof of actual model)','Browser checks on this exact case remain separate evidence'];
  } catch(e) {proof.failure=String(e.message).slice(0,1200);process.exitCode=1;}
  finally {
    stopping=true;
    await app?.collaborationEngine.stop();
    await Promise.all(apiWrites);globalThis.fetch=originalFetch;await eventWrites;
    proof.modelTransports=apiObservations.map(({requestBody,responseBody,...metadata})=>metadata);
    if(cid) {const d=detail();await save(join(run,'detail.json'),d);
      for(const i of d.invocations)if(proof.calls.some(c=>c.id===i.id))await budget.finishInvocation(i.id,{status:i.status,acceptance:i.acceptance,teardown:i.teardown,nativeSessionId:i.nativeSessionId,nativeTurnId:i.nativeTurnId,usage:i.usage,
        observedModelRequests:apiObservations.some(r=>r.invocationId===i.id)?apiObservations.filter(r=>r.invocationId===i.id).length:null,
        observedRetries:null,nativeLaunchEvidence:d.evidence.some(e=>e.invocationId===i.id&&e.kind==='accepted')?'accepted event':'unknown'});
      proof.invocations=d.invocations.map(i=>({id:i.id,member:i.memberId,status:i.status,acceptance:i.acceptance,teardown:i.teardown,nativeSessionId:i.nativeSessionId}));
      proof.safelyDrained=d.invocations.every(released)&&!d.deliveries.some(x=>['pending','held'].includes(x.status));
    } else proof.safelyDrained=proof.calls.length===0;
    await app?.close();proof.finishedAt=new Date().toISOString();
    proof.observedModelRequests=null;proof.observedRetries=null;
    if(!proof.safelyDrained){proof.automatedChecks='failed';process.exitCode=1;}
    if(proof.failure)proof.automatedChecks='failed-or-unverified';
    if(apiObservations.some(r=>r.observationError||r.truncated)){proof.automatedChecks='evidence-incomplete';process.exitCode=1;}
    await save(join(run,'result.json'),proof);const unlocked=await budget.finish({safelyDrained:proof.safelyDrained,result:proof.automatedChecks==='passed'?'automated-passed-business-review-pending':proof.automatedChecks,evidencePath:join(run,'result.json')});await budget.close();
    console.log(JSON.stringify({run,automatedChecks:proof.automatedChecks,businessReview:proof.businessReview,passed:false,failure:proof.failure,calls:proof.calls.length,safelyDrained:proof.safelyDrained,lockRetained:!unlocked}));
  }
}

export async function projectHttpSelftest() {
  // A real temporary HTTP server and real file receipts; synthetic domain
  // execution proofs only. This opt-in test never starts an engine or runtime.
  const {tsImport}=await import('tsx/esm/api'),{createApplication}=await tsImport('../server/index.ts',import.meta.url);
  const dir=await mkdtemp(join(await realpath(tmpdir()),'hydra-25d-project-http-')),workspace=join(dir,'workspace');await mkdir(workspace);
  const original='export const orders = [1, 2, 10];\n',updated='export const orders = [1, 2, 10, 99999];\n';
  await writeFile(join(workspace,'orders.mjs'),original);
  const version=createHash('sha256').update(Buffer.from('Forders.mjs\0')).update(createHash('sha256').update(original).digest()).digest('hex');
  let runtimeCalls=0,checks=0;const httpOperations=[];
  const app=await createApplication({port:0,dataDir:join(dir,'db'),workspace,startWorker:false,atomicFollowup:true,
    collaborationRuntime:{probe:async()=>[],projectWorkAvailability:()=>({available:true}),invoke:async()=>{runtimeCalls++;throw Error('No runtime invocation is allowed in this HTTP regression');}}});
  let url,result;
  try {
    ({url}=await app.start());assert.notEqual(new URL(url).port,'4310');
    const post=createProjectPost(url,app.csrfToken,httpOperations),store=app.collaborationStore;
    const cid=(await post('/api/conversations',{title:'Synthetic project review HTTP',memberIds:['claude','codex'],defaultMemberId:'claude'})).conversation.id;
    assert.equal(typeof JSON.parse(httpOperations[0].wireBody).requestId,'string');checks++;
    const base='/api/conversations/'+cid,preview=await post(base+'/workspace-preview',{path:workspace,mode:'project-work',reviewMode:'project'});
    await post(base+'/workspace-apply',{previewId:preview.id});
    await post(base+'/messages',{content:'@Claude Code 修复排序并请 Codex 独立读取文件，验收后汇报。'});
    const start=()=>{const run=store.admitNext().invocations[0];store.prepareInput(run.id);store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_http_fixture_only'}});return run.id;};
    const finish=id=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0,source:'synthetic_http_fixture_only'}});store.finish(id,'succeeded','合成领域夹具阶段结束。');};
    const author=start();store.recordEvidence(author,{kind:'tool',detail:{origin:'project_author_test',name:'project_npm_test',state:'tested',treeExited:true,snapshotSha256:version,argv:['npm','test'],exitCode:0,source:'synthetic_http_fixture_only'}});
    store.requestCollaboration(author,'http-fixture-delegate',{targets:['codex'],content:'核对排序文件。',projectReview:{paths:['orders.mjs']},delivery:{goal:'修复并核对排序',version,acceptance:'读取当前文件并核对'}});finish(author);
    const peer=start();await store.projectReviews.read(peer,{path:'orders.mjs'},'http-fixture-read',new AbortController().signal);
    const route=base+'/project-reviews/'+peer+'/check',receipt=store.detail(cid).evidence.find(e=>e.invocationId===peer&&e.detail.origin==='project_review'&&e.detail.state==='read');assert(receipt);checks++;
    const before=await post(route,{},{addRequestId:false});assert.equal(httpOperations.at(-1).wireBody,'{}');checks++;
    assert.equal(before.files[0].status,'unchanged');assert.equal(before.files[0].sha256,sha(original));assert.equal(before.files[0].currentSha256,sha(original));checks++;
    // Reproduce the old wire bug through the real route: it must remain 400.
    await assert.rejects(post(route,{}),/HTTP 400/);assert.equal(httpOperations.at(-1).status,400);assert.equal(typeof JSON.parse(httpOperations.at(-1).wireBody).requestId,'string');checks++;
    const noCsrf=createProjectPost(url,'',httpOperations);await assert.rejects(noCsrf(route,{},{addRequestId:false}),/HTTP 403/);assert.equal(httpOperations.at(-1).wireBody,'{}');checks++;
    await writeFile(join(workspace,'orders.mjs'),updated);
    await assert.rejects(post(route,{extra:'forbidden'},{addRequestId:false}),/HTTP 400/);assert.equal(httpOperations.at(-1).wireBody,'{"extra":"forbidden"}');checks++;
    const after=await post(route,{},{addRequestId:false});assert.equal(httpOperations.at(-1).wireBody,'{}');checks++;
    assert.equal(after.files[0].status,'changed');assert.equal(after.files[0].sha256,sha(original));assert.equal(after.files[0].currentSha256,sha(updated));checks++;
    const originalReceipt=store.detail(cid).evidence.find(e=>e.id===receipt.id);assert.deepEqual(originalReceipt,receipt);checks++;
    const repeated=await post(route,{},{addRequestId:false});assert.deepEqual(repeated.files,after.files);assert.equal(await readFile(join(workspace,'orders.mjs'),'utf8'),updated);checks++;
    assert.equal(runtimeCalls,0);checks++;
    result={passed:true,checks,url,httpOperations,workspace,originalReceiptId:receipt.id,originalSha256:sha(original),currentSha256:sha(updated),
      realHttpRoute:true,syntheticDomainReceipts:true,realMemberExecutions:0,vmTouched:false,productionServiceTouched:false};
  } finally {await app.close();}
  await assert.rejects(fetch(url+'/api/collaboration/bootstrap'));result.portClosed=true;result.checks++;
  return result;
}

export async function reportReturnSelftest({pendingReviewReminder=false}={}) {
  // Exercise the real domain lifecycle; no private database, credential, VM,
  // network, or CLI is involved. Synthetic native receipts are U evidence only.
  const {tsImport}=await import('tsx/esm/api');
  const [{Store},{CollaborationStore},{runtimeTools}]=await Promise.all([
    tsImport('../server/store.ts',import.meta.url),tsImport('../server/collaboration/store.ts',import.meta.url),tsImport('../server/collaboration/runtime-common.ts',import.meta.url)]);
  const workspace=await mkdtemp(join(await realpath(tmpdir()),'hydra-25d-return-unit-'));
  const body='export const orders = [1, 2, 10];\n';await writeFile(join(workspace,'orders.mjs'),body);
  const identity=await stat(workspace),version=createHash('sha256').update(Buffer.from('Forders.mjs\0')).update(createHash('sha256').update(body).digest()).digest('hex');
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  let checks=0;
  try {
    const cid=store.create({requestId:randomUUID(),title:'Synthetic project report return',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation.id;
    const preview=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work',reviewMode:'project'});
    store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
    const start=()=>{const run=store.admitNext().invocations[0];store.prepareInput(run.id);store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_domain_unit_only'}});return run.id;};
    const finish=id=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0,source:'synthetic_domain_unit_only'}});store.finish(id,'succeeded','本轮已处理。');};
    const tool=(id,name,args)=>store.obligations.tool(id,name,args,randomUUID()).obligation;
    const read=id=>store.obligations.list(cid).find(o=>o.id===id);
    const inputs=id=>{const run=store.invocation(id),contract=store.contract(id),req={...contract,invocationId:id,conversationId:cid,member:run.member};
      return {req,context:{kind:'relay-revision',workspace,detail:store.detail(cid),tools:runtimeTools(req),physical:{device:identity.dev,inode:identity.ino},
        sourceBindings:store.db.prepare('SELECT source_id AS sourceId,obligation_id AS obligationId FROM cc_obligation_sources').all()}};};
    const accept=(input,mode)=>{assert.equal(classifyProjectInvocation(input.req,input.context).mode,mode);checks++;};
    const reject=(input,mutate)=>{const copy=structuredClone(input);mutate(copy);assert.throws(()=>classifyProjectInvocation(copy.req,copy.context));checks++;};
    store.projects.submit(cid,{requestId:randomUUID(),content:'@Claude Code 修复排序并请 Codex 独立验证，验收后向我汇报。'});
    const author=start(),authorInput=inputs(author);accept(authorInput,'native-project-work');
    reject(authorInput,x=>{delete x.req.projectWork;});
    store.recordEvidence(author,{kind:'tool',detail:{origin:'project_author_test',name:'project_npm_test',state:'tested',treeExited:true,snapshotSha256:version,argv:['npm','test'],exitCode:0,source:'synthetic_domain_unit_only'}});
    store.requestCollaboration(author,'unit-delegate',{targets:['codex'],content:'独立读取并测试该快照。',projectReview:{paths:['orders.mjs']},delivery:{goal:'修复排序并独立验证后汇报',version,acceptance:'读取和独立测试同一快照'}});
    const root=store.obligations.list(cid).find(o=>!o.parentId),child=store.obligations.list(cid).find(o=>o.parentId===root.id);
    finish(author);
    const report=async peer=>{
      await store.projectReviews.read(peer,{path:'orders.mjs'},randomUUID(),new AbortController().signal);
      store.recordEvidence(peer,{kind:'tool',detail:{origin:'project_review',name:'project_review_test',state:'tested',treeExited:true,snapshotSha256:version,argv:['npm','test'],exitCode:0,source:'synthetic_domain_unit_only'}});
      tool(peer,'obligation_report',{obligationId:child.id,version,outcome:'passed',summary:'该快照独立读取并测试通过。'});
      store.recordEvidence(peer,{kind:'tool',detail:{origin:'project_review',state:'checked',...await store.projectReviews.check(cid,peer)}});finish(peer);
    };
    const peer=start(),peerInput=inputs(peer);accept(peerInput,'native-project-review');reject(peerInput,x=>{delete x.req.projectReview;});
    await report(peer);let returned=start(),input=inputs(returned);accept(input,'readonly-report-return');
    reject(input,x=>{x.context.kind='query-claude';});
    reject(input,x=>{x.context.sourceBindings=[];});
    reject(input,x=>{x.context.detail.invocations.find(i=>i.id===returned).roomMember.generation++;});
    reject(input,x=>{x.req.workspaceGrant.revision++;});
    reject(input,x=>{x.context.detail.conversation.workspaceGrant.revision++;});
    reject(input,x=>{x.context.physical.inode++;});
    reject(input,x=>{delete x.context.tools.find(t=>t.name==='obligation_review_report').inputSchema.properties.reviewedOutcome;});
    reject(input,x=>{x.req.reportOutcomeReviewPolicy=undefined;});
    reject(input,x=>{delete x.req.responsibilityReferencePolicy;});
    reject(input,x=>{delete x.context.detail.obligations.find(o=>o.id===root.id).responsibilityReferencePolicy;});
    for(const name of ['obligation_review_report','obligation_deliver'])reject(input,x=>{x.context.tools.find(t=>t.name===name).inputSchema.required.push('obligationId');});
    reject(input,x=>{x.context.detail.sources.find(s=>s.id===x.req.primarySourceId).kind='user';});
    reject(input,x=>{x.context.detail.obligations.find(o=>o.id===child.id).reportReceipts.at(-1).returnSourceId='unrelated';});
    reject(input,x=>{x.context.detail.invocations.find(i=>i.id===peer).acceptance='unknown';});
    reject(input,x=>{x.req.mayRunProjectNpmTest=true;});
    reject(input,x=>{x.context.tools.push({name:'project_file_write'});});
    // The legitimate same-child supplement produces a second independent report.
    tool(returned,'obligation_review_report',{childId:child.id,reportRevision:1,decision:'supplement',reason:'请补充同一快照的依据。'});finish(returned);
    const supplement=start();accept(inputs(supplement),'native-project-review');await report(supplement);
    returned=start();input=inputs(returned);accept(input,'readonly-report-return');assert.equal(read(child.id).reportReceipts.length,2);checks++;
    if(!pendingReviewReminder)tool(returned,'obligation_review_report',{childId:child.id,reportRevision:2,decision:'accept',reviewedOutcome:'passed',reason:'依据与受验对象结论一致。'});
    finish(returned);const reminder=start(),reminderInput=inputs(reminder);accept(reminderInput,'readonly-final-reminder');
    reject(reminderInput,x=>{x.context.detail.obligations.find(o=>o.id===root.id).reminderCount=2;});
    if(!pendingReviewReminder) {
      reject(reminderInput,x=>{x.context.detail.obligations.find(o=>o.id===child.id).reportReceipts.at(-1).decision.invocationId=peer;});
      reject(reminderInput,x=>{x.context.detail.obligations.find(o=>o.id===child.id).reportReceipts.at(-1).decision.reviewedOutcome='failed';});
    } else {
      assert.equal(read(child.id).state,'awaiting_acceptance');assert.equal(read(child.id).reportReceipts.at(-1).decision,undefined);checks++;
      for(const [field,value] of [['acceptance','unknown'],['status','failed'],['teardown','unknown']])reject(reminderInput,x=>{x.context.detail.invocations.find(i=>i.id===returned)[field]=value;});
      reject(reminderInput,x=>{x.context.detail.invocations.find(i=>i.id===returned).roomMember.generation++;});
      reject(reminderInput,x=>{x.context.detail.contracts.find(c=>c.invocationId===returned).workspaceGrant.path+='/other';});
      reject(reminderInput,x=>{x.context.detail.contracts.find(c=>c.invocationId===returned).responsibilityReferencePolicy=undefined;});
      reject(reminderInput,x=>{x.context.detail.contracts.push(structuredClone(x.context.detail.contracts.find(c=>c.invocationId===returned)));});
      reject(reminderInput,x=>{x.context.sourceBindings=x.context.sourceBindings.filter(b=>b.sourceId!==read(child.id).reportReceipts.at(-1).returnSourceId);});
      reject(reminderInput,x=>{x.context.detail.consumptions=x.context.detail.consumptions.filter(c=>c.sourceId!==read(child.id).reportReceipts.at(-1).returnSourceId);});
      reject(reminderInput,x=>{x.context.detail.sources.find(s=>s.id===read(child.id).reportReceipts.at(-1).returnSourceId).withdrawnAt=new Date().toISOString();});
      reject(reminderInput,x=>{x.context.detail.obligations.find(o=>o.id===child.id).reportReceipts.at(-1).reportRevision=1;});
      reject(reminderInput,x=>{x.context.detail.obligations.find(o=>o.id===child.id).state='delivered';});
      reject(reminderInput,x=>{x.context.detail.invocations.find(i=>i.id===reminder).roomMember.generation++;});
      reject(reminderInput,x=>{x.context.physical.inode++;});
      const originalReceipt=structuredClone(read(child.id).reportReceipts.at(-1));
      tool(reminder,'obligation_review_report',{childId:child.id,reportRevision:2,decision:'accept',reviewedOutcome:'passed',reason:'在准确的一次补交中核对当前报告。'});
      assert.equal(read(child.id).state,'delivered');assert.deepEqual(read(child.id).reportReceipts.at(-1).report,originalReceipt.report);checks++;
      tool(reminder,'obligation_deliver',{summary:'当前项目快照已通过独立测试，报告已核对。'});
      assert.equal(read(root.id).state,'delivery_pending');assert.equal(read(root.id).reminderCount,1);assert.equal(read(root.id).delivery.messageId,undefined);checks++;
      // Actual final project snapshot verification and native publication are R
      // obligations. This offline fixture proves only the authorized submission.
    }
    const refusal=preNativeRefusal({...reminderInput.req,account:{apiKey:'never-record-me'},prompt:'private-prompt'},store.contract(reminder),new Error('Budget guard stopped before native invocation'),'shared-budget');
    assert.equal(refusal.nativeInvokeReached,false);assert(!JSON.stringify(refusal).includes('never-record-me'));assert(!JSON.stringify(refusal).includes('private-prompt'));assert(!('acceptance' in refusal));assert(!('teardown' in refusal));checks++;
    return {checks,pendingReviewReminder,realMemberExecutions:0,syntheticDomainReceipts:true,serviceStarted:false,vmTouched:false};
  } finally {owner.close();}
}

export async function selftest() {
  const dir=await mkdtemp(join(await realpath(tmpdir()),'hydra-25d-project-offline-')),q=join(dir,'query'),p=join(dir,'repair');await mkdir(q);await mkdir(p);
  const query=await createQueryFixture(q,{counts:[47,139]});await query.populate(0);const before=await treeHashes(q);
  const db=new DatabaseSync(query.path,{readOnly:true});assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,47);db.close();
  const inv={id:'one',memberId:'codex',responseId:'reply',status:'succeeded',acceptance:'accepted',teardown:'confirmed'};
  const detail={invocations:[inv],obligations:[],sources:[],messages:[{memberId:'codex',responseId:'reply',content:'全部订单共47条，无状态过滤。'}],evidence:[{id:'native',invocationId:'one',kind:'tool',detail:{origin:'native',state:'completed'}}]};
  validateQuery(detail,{invocation:inv,truth:47,before,after:await treeHashes(q)});
  assert.throws(()=>validateQuery(detail,{invocation:inv,truth:48,before,after:before}));
  assert.throws(()=>validateQuery({...detail,obligations:[{id:'unwanted'}]},{invocation:inv,truth:47,before,after:before}));
  assert.throws(()=>validateQuery({...detail,evidence:[]},{invocation:inv,truth:47,before,after:before}));
  assert.throws(()=>validateQuery(detail,{invocation:inv,truth:47,before,after:{...before,extra:'modified'}}));
  await query.populate(1);assert.notDeepEqual(await treeHashes(q),before);const changed=new DatabaseSync(query.path,{readOnly:true});assert.equal(changed.prepare('SELECT COUNT(*) AS n FROM orders').get().n,139);changed.close();
  const fixture=await createRepairFixture(p);assert.notEqual((await originalTest(p)).exitCode,0);await writeFile(join(p,'orders.mjs'),fixture.fixed);assert.equal((await originalTest(p)).exitCode,0);
  for(const [path,digest] of Object.entries(fixture.protectedHashes))assert.equal(sha(await readFile(join(p,path))),digest);
  const blocked=join(dir,'blocked');await mkdir(blocked);const b=await createRepairFixture(blocked,{approvalBlocked:true});await writeFile(join(blocked,'orders.mjs'),b.fixed);assert.notEqual((await originalTest(blocked)).exitCode,0);
  const failAnswer={...detail,messages:[{memberId:'codex',responseId:'reply',content:'orders表不存在，无法取得订单数量。'}]};validateQuery(failAnswer,{invocation:inv,missingTable:true,before,after:before});
  assert.throws(()=>validateQuery({...failAnswer,messages:[{memberId:'codex',responseId:'reply',content:'orders表不存在，总量为0。'}]},{invocation:inv,missingTable:true,before,after:before}));
  assert(projectCases.reduce((n,c)=>n+c.normalCalls,0)===16);assert(projectCases.every(c=>!c.prompts.some(p=>/obligation_|collaboration_request/.test(p))));
  const owner={memberId:'claude',instanceId:'c',generation:1},peer={memberId:'codex',instanceId:'x',generation:1};
  const report={outcome:'passed',version:'a'.repeat(64),authority:'project_test',invocationId:'peer',evidenceIds:['read','test'],summary:'Passed'};
  const relay={obligations:[{id:'root',reportOutcomeReviewPolicy:'explicit-v1',responsibilityReferencePolicy:'bound-v1',owner,state:'delivered',delivery:{messageId:'final',summary:'Verified'}},
    {id:'child',reportOutcomeReviewPolicy:'explicit-v1',responsibilityReferencePolicy:'bound-v1',parentId:'root',owner:peer,returnTo:owner,state:'delivered',report,version:report.version,versionBasis:{kind:'project_snapshot',snapshotSha256:report.version},originInvocationId:'author',originSourceId:'source',testArgv:['npm','test'],reportReceipts:[{reportRevision:1,report,decision:{kind:'accept',reviewedOutcome:'passed'}}]}],
    evidence:[{id:'author-test',invocationId:'author',detail:{origin:'project_author_test',state:'tested',treeExited:true,snapshotSha256:report.version,argv:['npm','test'],exitCode:0}},
      {id:'read',invocationId:'peer',detail:{origin:'project_review',state:'read',path:'orders.mjs',sha256:'b'.repeat(64)}},
      {id:'test',invocationId:'peer',detail:{origin:'project_review',state:'tested',treeExited:true,snapshotSha256:report.version,argv:['npm','test'],exitCode:0}}],
    sources:[{id:'source',kind:'a2a',projectReview:{paths:['orders.mjs']}}],invocations:[{id:'author',member:{carrier:'claude-cli'}},{id:'peer',member:{carrier:'codex-app-server'}}],messages:[{id:'final',memberId:'claude',content:'Verified'}]};
  validateRelay(relay,{expectedOrdersSha256:'b'.repeat(64)});
  const noOutcome=structuredClone(relay);delete noOutcome.obligations[1].reportReceipts[0].decision.reviewedOutcome;assert.throws(()=>validateRelay(noOutcome,{}));
  const wrongOutcome=structuredClone(relay);wrongOutcome.obligations[1].reportReceipts[0].decision.reviewedOutcome='failed';assert.throws(()=>validateRelay(wrongOutcome,{}));
  assert.throws(()=>validateRelay(relay,{expectedOrdersSha256:'c'.repeat(64)}));
  assert.throws(()=>validateRelay(relay,{requiredReturnEditions:2}));
  const wrongFile=structuredClone(relay);wrongFile.sources[0].projectReview.paths=['README.md'];assert.throws(()=>validateRelay(wrongFile,{}));
  const wrongSnapshot=structuredClone(relay);wrongSnapshot.evidence[2].detail.snapshotSha256='f'.repeat(64);assert.throws(()=>validateRelay(wrongSnapshot,{}));
  const failed=structuredClone(relay);failed.obligations[1].report.outcome='failed';failed.obligations[1].reportReceipts[0].report.outcome='failed';failed.obligations[1].reportReceipts[0].decision.reviewedOutcome='failed';failed.evidence[0].detail.exitCode=1;failed.evidence[2].detail.exitCode=1;
  assert.throws(()=>validateRelay(failed,{expectedOutcome:'failed'}),'Failure cannot close a repair goal');
  // This small structural fixture has no actual execution/response/receipt path.
  // Real-domain failed-disposition positives live in the dedicated offline suite.
  failed.obligations[0].state='blocked';delete failed.obligations[0].delivery;assert.throws(()=>validateRelay(failed,{expectedOutcome:'failed'}));
  const old=structuredClone(failed.obligations[1].reportReceipts[0]);old.decision={kind:'supplement'};failed.obligations[1].reportReceipts[0].reportRevision=2;failed.obligations[1].reportReceipts.unshift(old);
  assert.throws(()=>validateRelay(failed,{expectedOutcome:'failed',requiredReturnEditions:2}));
  const stale=structuredClone(failed);stale.obligations[1].reportReceipts[1].reportRevision=1;assert.throws(()=>validateRelay(stale,{expectedOutcome:'failed',requiredReturnEditions:2}));
  assert.equal(projectCases.reduce((n,c)=>n+c.maxCalls,0),17);
  const reportReturn=await reportReturnSelftest();
  const pendingReviewReturn=await reportReturnSelftest({pendingReviewReminder:true});
  return {passed:true,checks:27+reportReturn.checks+pendingReviewReturn.checks,reportReturn,pendingReviewReturn,realMemberExecutions:0,credentialsLoaded:false,serviceStarted:false,vmTouched:false,fixtures:dir};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2),mode=args.find(a=>!a.includes('='))??'--plan';
  const options=Object.fromEntries(args.filter(a=>a.startsWith('--')&&a.includes('=')).map(a=>{const i=a.indexOf('=');return[a.slice(2,i),a.slice(i+1)];}));
  if(mode==='--plan')console.log(JSON.stringify({stage:'25-D',default:'offline',minimumProjectCalls:16,maximumProjectReservation:17,sharedLedger:'Required; no private/reset budget',identities:memberDefaults,cases:projectCases,
    limitations:['No existing production registration is used implicitly','Missing-report coverage is conditional on real member behavior','Semantic, actual-model and browser review remain required; offline tests are not R evidence']},null,2));
  else if(mode==='--selftest')console.log(JSON.stringify(await selftest(),null,2));
  else if(mode==='--http-selftest')console.log(JSON.stringify(await projectHttpSelftest(),null,2));
  else {assert.equal(mode,'--live','Only --plan, --selftest, --http-selftest or explicit --live is supported');await runLive(options);}
}
