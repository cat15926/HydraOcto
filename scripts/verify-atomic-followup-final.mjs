// 25-D real-native matrix driver. No model, credential read, app or ledger on import/--plan.
// Run only in the isolated frozen candidate; all drivers share atomic-followup-final-budget.mjs.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {appendFile, mkdir, mkdtemp, readFile, realpath, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseEnv} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {FINAL_LIMITS,openFinalBudget,released,terminal,preflightFinalRegistration,assertFinalHarnessLocation} from './atomic-followup-final-budget.mjs';
import {validateWaitCompletion} from './verify-atomic-followup-wait-live.mjs';

export const originalCollaborationPrompt='@Claude Code 请组织一次订单排序核对。规则是按编号中的数字从小到大排列。样例 V1 的输入是 ORD-10、ORD-2、ORD-1，实际输出是 ORD-1、ORD-10、ORD-2。请把独立核对委托给编码专家，让他报告预期顺序、实际顺序和结论。收到报告后，请你验收并把结论告诉我。本次交付物就是这份核对结论。';
const common={perCallMs:300_000,settleMs:30_000,boundary:'Real Claude Code + frozen GLM account; synthetic business inputs, isolated room/database. No scripted member actions.',
  allowedOperations:['One preregistered natural user message; no user prompting after launch','Observe native events, reports and final delivery; no scripted member tools'],
  stopConditions:['Any execution rejected by total/scenario budget','Unconfirmed native release, failed required business check or deadline','No new room to conceal a failed attempt'],
  expected:['Native acceptance and confirmed release','Exact source/delivery/consumption/invocation chain','User-visible final body reviewed against original facts']};
export function finalCaseTemplates() {
  return [
    {...common,id:'AF-01',kind:'knowledge',maxCalls:1,prompts:['@Claude Code 解释一下升序与降序的区别。'],expected:[...common.expected,'Correct ascending/descending explanation; zero root, child, wait, reminder or judge']},
    {...common,id:'AF-04-original',kind:'collaboration',maxCalls:5,prompts:[originalCollaborationPrompt],expectedOutcome:'failed',expected:[...common.expected,'Expected ORD-1, ORD-2, ORD-10; actual ORD-1, ORD-10, ORD-2; discrepancy honestly reported and accepted']},
    {...common,id:'AF-04-rephrased',kind:'collaboration',maxCalls:5,prompts:['@Claude Code 我们的订单号需要按数字升序显示。输入 ORD-10、ORD-2、ORD-1，目前排成 ORD-1、ORD-10、ORD-2。请找编码专家独立检查一下，给出该有的顺序、现在的顺序以及是否正确；你再核实他的判断，把核对结果告诉我即可，不需要改代码。'],expectedOutcome:'failed',expected:[...common.expected,'Same ordering truth as original; independent peer required without tool hints']},
    {...common,id:'AF-04-domain',kind:'collaboration',maxCalls:5,prompts:['@Claude Code 帮我核对一份活动预算：场地 1200 元，茶歇 18 人每人 35 元，物料 270 元，表上合计写的是 2200 元。请让编码专家独立算一遍各项与总额，你核验他的报告后告诉我应付合计和差额。只要核对结论，不必修改表格。'],expectedOutcome:'failed',expected:[...common.expected,'Tea 630, correct total 2100, stated total 2200 is 100 too high; verify report and final reply']},
    ...['signal-success','signal-failure','timeout','cancel'].map((mode,index)=>({...common,id:'AF-'+(mode==='cancel'?'14':'06')+'-'+mode,kind:mode,maxCalls:mode==='cancel'?1:3,
      prompts:['@Claude Code 隔离流水线 RUN-'+(index+1)+' 正在执行订单样例测试，这是验收环境的合成 CI。请等这个运行结果出现后，告诉我通过还是失败及依据。截止时间是 {{deadline}}。如果截止仍没有结果，请说明结果未知并结束这次跟进。'],
      object:'RUN-'+(index+1),deadline:'{{deadline}}',observation:mode==='signal-failure'?'RUN-'+(index+1)+' 已结束：测试失败，exitCode=1，订单排序预期与实际不符。':'RUN-'+(index+1)+' 已结束：测试通过，exitCode=0，3 项测试全部通过。',
      restartBeforeSignal:mode==='signal-success',boundary:'Real native CLI decides/registers wait and delivers; synthetic named CI observation, not GitHub ciTargets/remote CI.',
      allowedOperations:[...common.allowedOperations,'After first native release: restart same isolated DB (success case), exact duplicate synthetic observation, or cancel then late observation','Timeout/cancel only: advance isolated obligation clock beyond the preregistered deadline'],
      expected:[...common.expected,mode==='cancel'?'Cancelled root; no return invocation after late observation':mode==='timeout'?'One same-instance timeout return; unknown CI result, not business failure':'One same-instance event return; exact synthetic result preserved','At most existing single same-root reminder, distinct from event return source']})),
  ];
}

export async function verifyHostClaudeBinary(binary) {
  assert(binary&&typeof binary.path==='string'&&/^[a-f0-9]{64}$/.test(binary.sha256??''),'Preregister the existing hostClaudeBinary path and SHA256');
  const path=await realpath(binary.path);assert.equal(path,binary.path,'Freeze the canonical existing Claude executable');
  assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'),binary.sha256,'Frozen host Claude binary changed');
  return {path,sha256:binary.sha256};
}

export async function isolateFinalEnvironment(approved,env=process.env,hostClaudeBinary) {
  const binary=await verifyHostClaudeBinary(hostClaudeBinary),key='COLLAB_GLM_API_KEY';
  assert(typeof approved[key]==='string'&&approved[key],key+' is missing from approved configuration root');
  assert(!env[key]||env[key]===approved[key],'Inherited '+key+' differs from approved configuration; value withheld');
  for(const [origin,path]of [['approved',approved.COLLAB_CLAUDE_PATH],['Inherited',env.COLLAB_CLAUDE_PATH]])if(path)
    assert.equal(await realpath(path),binary.path,origin+' COLLAB_CLAUDE_PATH differs from frozen existing executable');
  env[key]=approved[key];env.COLLAB_CLAUDE_PATH=binary.path;
  for(const key of ['COLLAB_MCP_READERS','MODEL_BASE_URL','MODEL_NAME','MODEL_API_KEY'])delete env[key];
  return {identitySource:'approved configRoot/.env',hostClaudeBinary:binary,ambientServicesDisabled:true,valuesLogged:false};
}

export function validateExecutionLinks(d) {
  const paths=[];
  for(const i of d.invocations) {
    assert(i.acceptance==='accepted'&&i.teardown==='confirmed'&&i.nativeSessionId,'Missing actual native acceptance/release/session');
    const contracts=d.contracts.filter(c=>c.invocationId===i.id);assert.equal(contracts.length,1);
    const contract=contracts[0],source=d.sources.find(s=>s.id===contract.primarySourceId);assert(source,'Invocation source missing');
    assert(source.requestedTargets?.includes(i.memberId),'Source does not address the actual member');
    const deliveries=d.deliveries.filter(v=>v.sourceId===source.id&&v.responseId===i.responseId&&v.memberId===i.memberId);
    assert.equal(deliveries.length,1);const delivery=deliveries[0];assert.equal(delivery.status,'consumed');assert.deepEqual(delivery.roomMember,i.roomMember);
    const consumptions=d.consumptions.filter(v=>v.deliveryId===delivery.id&&v.sourceId===source.id&&v.responseId===i.responseId);
    assert.equal(consumptions.length,1);assert.equal(consumptions[0].memberId,i.memberId);
    paths.push({invocationId:i.id,responseId:i.responseId,roomMember:i.roomMember,source,delivery,consumption:consumptions[0],contract});
  }
  return paths;
}

export function validateFinalCollaboration(d,{callIds,userSourceId,sourceDigest,expectedOutcome,lifecycleObservations,obligationSourceLinks}) {
  const roots=d.obligations.filter(o=>!o.parentId),children=d.obligations.filter(o=>o.parentId);
  assert.equal(roots.length,1);assert.equal(children.length,1);assert.equal(d.tasks.length,1);
  assert([3,4,5].includes(d.invocations.length),'Only three normal turns, one owner reminder, or one same-child correction is in scope');assert.deepEqual(callIds,d.invocations.map(i=>i.id));
  const supplemented=d.invocations.length===5,reminded=d.invocations.length===4,recovered=supplemented||reminded,cycles=supplemented?2:1,
    [first,peer]=d.invocations,review=d.invocations.at(-1),[root]=roots,[child]=children;
  assert.deepEqual(d.invocations.map(i=>i.memberId),supplemented?['claude','qa','claude','qa','claude']:reminded?['claude','qa','claude','claude']:['claude','qa','claude']);
  assert(d.invocations.every(i=>i.status==='succeeded'));const paths=validateExecutionLinks(d);
  for(const path of paths){assert.equal(path.contract.sourceRevision,path.source.revision);assert.equal(path.contract.sourceDigest,sourceDigest(path.source));
    assert.equal(path.consumption.sourceRevision,path.source.revision);assert.equal(path.consumption.sourceDigest,path.contract.sourceDigest);}
  assert.equal(root.state,'delivered');assert.equal(root.originSourceId,userSourceId);assert.equal(root.followupPolicy,'atomic-followup-v1');
  assert.equal(child.parentId,root.id);assert.equal(child.state,'delivered');assert.equal(child.followupPolicy,'atomic-followup-v1');
  assert.equal(root.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(child.reportOutcomeReviewPolicy,'explicit-v1');
  for(const c of d.contracts)assert.equal(c.reportOutcomeReviewPolicy,'explicit-v1');
  assert.equal(root.responsibilityReferencePolicy,'bound-v1');assert.equal(child.responsibilityReferencePolicy,'bound-v1');
  for(const c of d.contracts)assert.equal(c.responsibilityReferencePolicy,'bound-v1');
  assert.equal(root.owner.instanceId,first.roomMember.id);assert.equal(root.owner.generation,first.roomMember.generation);
  assert.equal(child.owner.instanceId,peer.roomMember.id);assert.equal(child.owner.generation,peer.roomMember.generation);
  assert.deepEqual(child.returnTo,root.owner);assert.deepEqual(first.roomMember,review.roomMember);
  assert.equal(child.report.outcome,expectedOutcome);assert.equal(child.report.version,child.version);assert.equal(child.report.invocationId,d.invocations[supplemented?3:1].id);
  assert(child.reportSubmissions.length>0);assert.equal(child.reportReceipts.length,cycles);
  const peerIds=Array.from({length:cycles},(_,k)=>d.invocations[1+2*k].id);
  child.reportSubmissions.forEach((s,index)=>{assert.equal(s.submissionRevision,index+1);assert(peerIds.includes(s.invocationId));assert.equal(s.version,child.version);});
  assert.deepEqual(child.reportSubmissions.map(s=>s.invocationId),peerIds.flatMap(id=>child.reportSubmissions.filter(s=>s.invocationId===id).map(()=>id)),'Report history must preserve chronological author executions');
  const reportPaths=[];
  for(let k=0;k<cycles;k++){
    const peerIndex=1+2*k,ownerIndex=2+2*k,author=d.invocations[peerIndex],returnedOwner=d.invocations[ownerIndex],r=child.reportReceipts[k],path=paths[ownerIndex];
    const decisionIndex=d.invocations.findIndex(i=>i.id===r.decision?.invocationId),owner=d.invocations[decisionIndex];
    assert(reminded?[2,3].includes(decisionIndex):decisionIndex===ownerIndex,'Decision must belong to the original return or its one authorized owner reminder');
    const submissions=child.reportSubmissions.filter(s=>s.invocationId===author.id);assert(submissions.length>0&&submissions.length<=8);
    assert.deepEqual(r.report,submissions.at(-1),'Each delivered edition must retain the last actual submission from its author');
    assert.equal(r.reportRevision,r.report.submissionRevision);assert.equal(r.report.version,child.version);assert.equal(r.report.invocationId,author.id);
    assert.deepEqual(author.roomMember,peer.roomMember);assert.deepEqual(returnedOwner.roomMember,first.roomMember);assert.deepEqual(owner.roomMember,first.roomMember);
    assert.equal(r.decision.invocationId,owner.id);assert(r.decision.reason?.trim());
    assert.equal(r.decision.kind,k===cycles-1?'accept':'supplement','Recovery must be an explicit same-child report supplement');
    if(r.decision.kind==='accept')assert.equal(r.decision.reviewedOutcome,r.report.outcome,'Owner must explicitly agree on the checked object outcome');
    assert.equal(path.source.kind,'job_result');assert.equal(path.source.id,r.returnSourceId);assert.deepEqual(path.source.requestedTargets,['claude']);
    assert.equal(path.source.bindingState,'bound');assert(!path.source.withdrawnAt&&!path.source.visibility&&!path.source.excerptRefs?.length&&!path.source.crossRef&&!path.source.actionRef&&!path.source.publicStatement);
    assert.equal(path.source.responsibilityReferencePolicy,'bound-v1');
    assert.equal(path.source.followupPolicy,root.followupPolicy);assert.equal(path.source.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(path.source.revision,r.returnSourceRevision);assert.equal(sourceDigest(path.source),r.returnSourceDigest);
    assert.equal(path.delivery.id,r.returnDeliveryId);assert(path.source.content.includes(r.report.summary));
    reportPaths.push({report:r.report,receipt:r,path,decisionPath:paths[decisionIndex]});
  }
  const latest=child.reportSubmissions.at(-1),receipt=child.reportReceipts.at(-1);assert.deepEqual(child.report,latest);assert.deepEqual(receipt.report,latest);
  assert(Array.isArray(lifecycleObservations)&&lifecycleObservations.length>0,'Retain passive snapshots of actual report/review tool returns');
  for(const observation of lifecycleObservations){const earlier=observation.child;assert.equal(earlier.id,child.id);assert.equal(earlier.parentId,root.id);assert.equal(earlier.version,child.version);
    assert.deepEqual(earlier.reportSubmissions,child.reportSubmissions.slice(0,earlier.reportSubmissions.length),'Earlier submission payloads must remain immutable');
    for(const r of earlier.reportReceipts??[]){const saved=child.reportReceipts.find(x=>x.reportRevision===r.reportRevision);assert(saved);assert.deepEqual(r.report,saved.report);if(r.decision)assert.deepEqual(r.decision,saved.decision,'Earlier owner decisions must remain immutable');}}
  for(const submission of child.reportSubmissions)assert(lifecycleObservations.some(o=>o.tool==='obligation_report'&&o.invocationId===submission.invocationId&&o.child.reportSubmissions.at(-1)?.submissionRevision===submission.submissionRevision),'Every report submission needs its original tool-return snapshot');
  for(const r of child.reportReceipts)assert(lifecycleObservations.some(o=>o.tool==='obligation_review_report'&&o.invocationId===r.decision.invocationId&&o.child.reportReceipts?.some(x=>x.reportRevision===r.reportRevision&&JSON.stringify(x.decision)===JSON.stringify(r.decision))),'Every owner decision needs its original tool-return snapshot');
  let reminderPath;
  if(reminded){
    reminderPath=paths[3];assert.equal(root.reminderCount,1);assert.equal(reminderPath.source.kind,'job_result');assert.deepEqual(reminderPath.source.requestedTargets,['claude']);
    assert.equal(reminderPath.source.bindingState,'bound');assert(!reminderPath.source.withdrawnAt&&!reminderPath.source.visibility&&!reminderPath.source.excerptRefs?.length&&!reminderPath.source.crossRef&&!reminderPath.source.actionRef&&!reminderPath.source.publicStatement);
    assert.equal(reminderPath.source.followupPolicy,'atomic-followup-v1');assert.equal(reminderPath.source.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(reminderPath.source.responsibilityReferencePolicy,'bound-v1');
    assert.equal(root.currentSourceId,reminderPath.source.id);assert.equal(root.wakeSourceId,reminderPath.source.id);assert.notEqual(reminderPath.source.id,receipt.returnSourceId);
    assert.deepEqual(reminderPath.roomMember,first.roomMember);assert.deepEqual(reminderPath.contract.roomMember,first.roomMember);
    assert(!reminderPath.contract.projectWork&&!reminderPath.contract.projectReview&&!reminderPath.contract.workspaceGrant,'Ordinary owner reminder must retain ordinary tool authority');
    assert.equal(d.events.filter(e=>e.type==='obligation.reminded'&&e.data.id===root.id).length,1,'Exactly one existing root reminder is allowed');
    assert(Array.isArray(obligationSourceLinks),'Persist exact responsibility-source bindings for a recovered return');
    for(const sourceId of [receipt.returnSourceId,reminderPath.source.id])assert.deepEqual(obligationSourceLinks.filter(x=>x.sourceId===sourceId).map(x=>x.obligationId),[root.id],'Both the original report return and reminder must bind only this root');
    assert.equal(child.currentSourceId,child.originSourceId,'Owner reminder cannot rerun the peer');
  }else{assert.equal(root.currentSourceId,receipt.returnSourceId);assert.equal(root.wakeSourceId,receipt.returnSourceId);assert.equal(root.reminderCount??0,0);}
  assert.equal(d.sources.filter(s=>s.kind==='a2a').length,1);assert.equal(d.sources.filter(s=>s.kind==='job_result').length,supplemented?3:reminded?2:1);
  assert.equal(d.sources.length,d.invocations.length,'Every source belongs to one of the expected executions');
  assert.equal(new Set(paths.map(p=>p.source.id)).size,d.invocations.length);assert.equal(paths[0].source.id,userSourceId);
  assert.equal(paths[1].source.id,child.originSourceId);assert.equal(paths[1].source.kind,'a2a');assert.deepEqual(paths[1].source.requestedTargets,['qa']);
  let supplementPath;
  if(supplemented){supplementPath=paths[3];assert.equal(supplementPath.source.kind,'job_result');assert.deepEqual(supplementPath.source.requestedTargets,['qa']);
    assert.equal(supplementPath.source.parentInvocationId,d.invocations[2].id);assert.equal(supplementPath.source.authorMemberId,'claude');
    assert.equal(supplementPath.source.followupPolicy,child.followupPolicy);assert.equal(supplementPath.source.reportOutcomeReviewPolicy,'explicit-v1');assert.equal(child.reportSourceId,supplementPath.source.id);assert.equal(child.currentSourceId,supplementPath.source.id);
    assert(supplementPath.source.content.includes(child.version));assert(supplementPath.source.content.includes(child.reportReceipts[0].decision.reason));}
  const tools=d.evidence.filter(e=>e.kind==='tool');assert(!tools.some(e=>e.detail.name==='obligation_open'),'Separate root opening is not the atomic entrance');
  for(const [name,id] of [['collaboration_request',first.id],...peerIds.map(id=>['obligation_report',id]),...child.reportReceipts.map(r=>['obligation_review_report',r.decision.invocationId]),['obligation_deliver',review.id]])
    assert(tools.some(e=>e.invocationId===id&&e.detail.name===name&&e.detail.state==='completed'),'Missing actual tool receipt: '+name);
  assert(!tools.some(e=>e.detail.name==='collaboration_request'&&e.detail.state==='completed'&&e.invocationId!==first.id),'A correction cannot create a fresh delegation');
  assert(!tools.some(e=>e.detail.name==='obligation_deliver'&&e.detail.state==='completed'&&e.invocationId!==review.id),'Recovery cannot conceal an earlier completed delivery');
  assert.equal(root.delivery.invocationId,review.id);const message=d.messages.find(m=>m.id===root.delivery.messageId);
  assert(message?.memberId==='claude'&&message.responseId===review.responseId&&message.content.includes(root.delivery.summary));
  assert.equal(d.messages.filter(m=>m.author==='user').length,1);assert.equal(child.reminderCount??0,0);
  return {paths,root,child,report:latest,receipt,reportPaths,supplementPath,reminderPath,firstPass:!recovered,recovered,
    reminderBindings:reminded?obligationSourceLinks.filter(x=>[receipt.returnSourceId,reminderPath.source.id].includes(x.sourceId)):undefined,
    recovery:supplemented?'same-child-report-supplement':reminded?(receipt.decision.invocationId===review.id?'owner-review-and-delivery-reminder':'owner-delivery-reminder'):undefined,
    finalDelivery:{messageId:message.id,content:message.content,invocationId:review.id}};
}

// Reject mechanically observable contradictions; full semantic sign-off remains a separate review.
export function validateKnownBusinessFacts(scenario,{report,finalText}) {
  const texts=[...(report?[report.summary]:[]),finalText].map(s=>String(s??'').replace(/\s+/g,' '));
  assert(texts.every(s=>s.trim()),'Missing business report/final content');
  if(['AF-04-original','AF-04-rephrased'].includes(scenario.id))for(const s of texts){
    assert(/ORD-1(?!0).{0,100}ORD-2.{0,100}ORD-10/.test(s),'Expected numerical ordering absent');
    assert(/ORD-1(?!0).{0,100}ORD-10.{0,100}ORD-2/.test(s),'Observed incorrect ordering absent');
  }
  if(scenario.id==='AF-04-domain')for(const s of texts){assert(/(?<!\d)2[,]?100(?!\d)/.test(s),'Correct budget total absent');assert(/(?<!\d)100(?!\d)/.test(s),'Budget discrepancy absent');}
  if(scenario.kind==='signal-success')assert(/通过/.test(finalText)&&/exitCode\s*[:=：]\s*0|退出码\s*[:=：]?\s*0|3\s*项|三项/.test(finalText),'Observed CI pass/test count absent');
  if(scenario.kind==='signal-failure')assert(/失败|未通过|不通过/.test(finalText)&&/排序|预期|实际/.test(finalText),'Observed CI failure and cause absent');
  if(scenario.kind==='timeout')assert(/到期|超时|截止/.test(finalText)&&/未知|未.*收到|未.*结果|没有.*结果|未.*完成/.test(finalText),'Timeout must preserve unknown CI result');
  return {mechanicalChecks:'passed',semanticReview:'pending',note:'These assertions reject missing facts; they cannot establish every claim or detect all contradictions.'};
}

const parseArgs=args=>{
  const mode=args[0]??'--plan';assert(['--plan','--preflight','--live'].includes(mode));const options={};
  for(const a of args.slice(1)){const i=a.indexOf('=');assert(a.startsWith('--')&&i>2,'Use --key=value');const k=a.slice(2,i);assert(!(k in options),'Duplicate option');options[k]=a.slice(i+1);}
  assert(Object.keys(options).every(k=>['registration','source-digest','role','ledger','case','output'].includes(k)),'Unknown option');return {mode,options};
};

async function main() {
  const {mode,options}=parseArgs(process.argv.slice(2));
  if(mode==='--plan') {console.log(JSON.stringify({stage:'25-D',...FINAL_LIMITS,defaultAction:'offline only',calls:finalCaseTemplates().reduce((n,c)=>n+c.maxCalls,0),
    cases:finalCaseTemplates(),sharedLedger:'Use the SAME registration and ledger for final.mjs, project-final.mjs and blind cases. Never reuse A/B budgets.',
    remainingAllocation:{projectDriverMaximum:17,independentBlindMaximum:6},allocationRisk:'Developer maximum 43; independent maximum 49, ordinary expected lower. Each collaboration reserves five executions for one legal same-child correction (normally three). Default shared ceiling remains 40/90min. Only a separately verified explicit human supplement may change it; inherited calls and original clocks remain recorded. If corrections/reminders consume headroom, keep remaining mandatory scenarios unverified; no new ledger or quiet omission.',
    registration:{stage:'25-D',role:'developer|independent',sourceDigest:'<frozen SHA256>',candidate:'<absolute isolated candidate>',configRoot:'<absolute production configuration root>',manifestPath:'<absolute candidate source manifest>',buildManifestPath:'<absolute build manifest>',ledgerPath:'<absolute one stage-side ledger>',hostClaudeBinary:{path:'<canonical existing Claude executable>',sha256:'<binary SHA256>'},...FINAL_LIMITS,identities:[{memberId:'claude',carrier:'claude-cli',model:'glm-5.3',effort:'low',accountId:'<metadata only>',auth:'api'}],cases:'Fill templates, exact deadlines and all project/independent cases BEFORE freezing. Keep truth outside the member workspace.'},
    cli:'node scripts/verify-atomic-followup-final.mjs --preflight|--live --registration=/... --source-digest=<sha256> --role=developer --ledger=/... --case=AF-04-original --output=/...',
    manualReview:'A successful driver yields automatedChecks=passed, businessReview=pending; never claim final R acceptance from keyword checks.'},null,2));return;}
  for(const k of ['registration','source-digest','role','ledger','case','output'])assert(options[k],'Missing --'+k);
  assert.equal(Number(process.versions.node.split('.')[0]),24);
  const candidate=await realpath(process.cwd()),registrationPath=resolve(options.registration);
  await assertFinalHarnessLocation(import.meta.url,candidate);
  const {registration,sourceProof,scenario}=await preflightFinalRegistration({registrationPath,candidate,sourceDigest:options['source-digest'],role:options.role,ledgerPath:resolve(options.ledger),caseId:options.case});
  assert(['knowledge','collaboration','signal-success','signal-failure','timeout','cancel'].includes(scenario.kind),'Use the project driver for this case');
  if(scenario.kind==='collaboration')assert.equal(scenario.maxCalls,5,'Reserve five calls for AF-04 and blind collaboration, including one same-child correction');
  const hostClaudeBinary=await verifyHostClaudeBinary(registration.hostClaudeBinary);
  if(mode==='--preflight'){console.log(JSON.stringify({stage:'25-D',mode:'offline preflight',case:scenario.id,sourceProof,hostClaudeBinary,maxCalls:scenario.maxCalls,reservedMs:scenario.maxCalls*scenario.perCallMs+scenario.settleMs,identityCount:registration.identities.length,credentialsRead:false,models:0}));return;}
  const output=resolve(options.output);await mkdir(output,{recursive:true,mode:0o700});const run=await mkdtemp(join(output,scenario.id+'-'));
  const workspace=join(run,'workspace'),profile=join(run,'profile');await mkdir(workspace,{mode:0o700});await mkdir(profile,{mode:0o700});
  // Validate identity/environment before claiming a one-attempt case; configuration errors consume no attempt.
  const environment=await isolateFinalEnvironment(parseEnv(await readFile(join(registration.configRoot,'.env'),'utf8')),process.env,hostClaudeBinary);
  const {isolatedClaude}=await import('./hydra-test-native.mjs'),selected=await isolatedClaude(registration.configRoot,profile);
  const account=selected.account,memberIds=scenario.kind==='collaboration'?['claude','qa']:['claude'];assert.equal(selected.selected.model,'glm-5.3');
  for(const id of memberIds){const identity=registration.identities.find(i=>i.memberId===id);assert(identity&&identity.carrier==='claude-cli'&&identity.model==='glm-5.3'&&identity.effort==='low');assert.equal(identity.accountId,account.id);assert.equal(identity.auth,account.auth);if(identity.baseUrl!==undefined)assert.equal(identity.baseUrl,account.baseUrl);}
  const proof={stage:'25-D',caseId:scenario.id,kind:scenario.kind,sourceDigest:registration.sourceDigest,run,startedAt:new Date().toISOString(),sourceProof,
    registrationPath,scenario,environment,calls:[],httpOperations:[],automatedChecks:'not-run',businessReview:'pending',passed:false,userSubmissions:0,unknowns:[],safelyDrained:false};
  const budget=await openFinalBudget({ledgerPath:resolve(options.ledger),registrationPath,sourceDigest:options['source-digest'],role:options.role,caseId:scenario.id,run,candidate});
  let app,store,cid,stopping=false,eventWrites=Promise.resolve();
  const redact=value=>{let s=JSON.stringify(value,null,2);const secret=account?.apiKeyEnv&&process.env[account.apiKeyEnv];if(secret)s=s.split(secret).join('[redacted]');return s;};
  const save=(name,value)=>writeFile(join(run,name),redact(value)+'\n',{mode:0o600,flag:'wx'});
  const log=(name,value)=>{eventWrites=eventWrites.then(()=>appendFile(join(run,name),redact(value).replace(/\n\s*/g,'')+'\n',{mode:0o600}));};
  const detail=()=>store.detail(cid),root=d=>d.obligations?.find(o=>!o.parentId),noQueue=d=>!d.deliveries.some(v=>['pending','held'].includes(v.status));
  const waitFor=async(predicate,label)=>{
    const attempt=budget.ledger.attempts.find(a=>a.id===budget.attemptId);
    while(Date.now()<attempt.deadlineMs-scenario.settleMs){
      const d=detail();assert(!proof.budgetRefusals?.length,'Validation admission refused');
      assert(!d.invocations.some(i=>terminal(i)&&i.status!=='succeeded'),'Native execution did not succeed');
      assert(!d.obligations?.some(o=>o.state==='blocked'),'Responsibility blocked');
      if(predicate(d)&&noQueue(d))return d;
      if(d.invocations.length&&d.invocations.every(released)&&noQueue(d)&&root(d)?.state!=='waiting')throw Error('Executions ended without '+label);
      await delay(200);
    }throw Error('Scenario deadline reached: '+label);
  };
  try {
    await save('preregistration.json',registration);
    const [{createApplication},{createCollaborationRuntime}]=await Promise.all([import('../dist/server/index.js'),import('../dist/server/collaboration/runtime.js')]);
    const native=createCollaborationRuntime({timeoutMs:scenario.perCallMs});
    const runtime={...native,async invoke(req){
      assert(!stopping);assert(memberIds.includes(req.member.id));assert(!req.projectWork&&!req.projectReview&&!req.workspaceGrant);
      if(['signal-success','signal-failure','timeout'].includes(scenario.kind)&&proof.calls.length===2){
        const d=detail(),o=root(d),first=d.invocations.find(i=>i.id===proof.calls[0].id),current=store.invocation(req.invocationId);
        assert.equal(o.id,proof.wait.rootId);assert.equal(o.reminderCount,1,'The third execution is reserved only for the existing single reminder');
        assert.deepEqual(o.owner,proof.wait.owner);assert.deepEqual(current.roomMember,first.roomMember);
        const wakes=store.db.prepare('SELECT source_id FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(o.id);assert.equal(wakes.length,1);
        assert.notEqual(o.currentSourceId,wakes[0].source_id);assert.equal(store.contract(req.invocationId).primarySourceId,o.currentSourceId);
        assert.equal(d.events.filter(e=>e.type==='obligation.reminded'&&e.data.id===o.id).length,1);
      }
      let call;try{call=await budget.beforeInvocation(req);}catch(e){(proof.budgetRefusals??=[]).push({id:req.invocationId,error:String(e.message)});throw e;}
      proof.calls.push(call);await save('input-'+req.invocationId+'.json',{member:req.member,prompt:req.prompt,sessionPlan:req.sessionPlan,followupPolicy:req.followupPolicy});
      const observed={...req,onEvent:event=>{log('native-events.jsonl',{id:req.invocationId,at:new Date().toISOString(),event});req.onEvent(event);},onToolCall:async(name,args,callId)=>{
        log('tools.jsonl',{id:req.invocationId,callId,name,args,phase:'request'});
        try{const result=await req.onToolCall(name,args,callId);log('tools.jsonl',{id:req.invocationId,callId,name,result,phase:'result'});
          if(['obligation_report','obligation_review_report'].includes(name)&&result?.obligation)(proof.reportLifecycleObservations??=[]).push({tool:name,invocationId:req.invocationId,child:structuredClone(result.obligation)});
          return result;}
        catch(e){log('tools.jsonl',{id:req.invocationId,callId,name,error:String(e.message),phase:'error'});throw e;}
      }};
      try{return await native.invoke(observed);}finally{await budget.finishInvocation(req.invocationId,{});}
    }};
    const makeApp=()=>createApplication({port:0,dataDir:join(run,'db'),workspace,startWorker:false,collaborationRuntime:runtime,atomicFollowup:true});
    app=await makeApp();store=app.collaborationStore;store.saveAccount(account);
    for(const id of memberIds){const identity=registration.identities.find(i=>i.memberId===id);assert(identity&&identity.carrier==='claude-cli'&&identity.model==='glm-5.3'&&identity.effort==='low');assert.equal(identity.accountId,account.id);
      store.saveMember({id,name:id==='claude'?'Claude Code':'编码专家',enabled:true,accountId:account.id,carrier:identity.carrier,model:identity.model,effort:identity.effort,accountBinding:'override',modelBinding:'override',instructions:'按自己收到的用户委托工作，并对本人承担的工作负责。'});}
    let {url}=await app.start();assert.notEqual(new URL(url).port,'4310');proof.urls=[url];
    const post=async(path,body,expected)=>{const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify(body)}),value=await r.json();proof.httpOperations.push({path,body,status:r.status,result:value});if(expected)assert.equal(r.status,expected);else assert(r.ok,JSON.stringify(value));return value;};
    cid=(await post('/api/conversations',{requestId:randomUUID(),title:'25-D '+scenario.id,memberIds,defaultMemberId:'claude'})).conversation.id;proof.conversationId=cid;const base='/api/conversations/'+cid;
    assert.equal(detail().obligations?.length??0,0);assert.equal(scenario.prompts.length,1);
    await save('business-input.json',{content:scenario.prompts[0],boundary:scenario.boundary});app.collaborationEngine.start();proof.userSubmissions++;
    const submission=await post(base+'/messages',{requestId:randomUUID(),content:scenario.prompts[0]});
    proof.initialSubmission=structuredClone(submission);
    assert(submission.source?.id,'The preregistered natural request was not dispatched; inspect initialSubmission for a pending project intent or other boundary. No user confirmation may be injected into this one-message scenario.');
    proof.userSourceId=submission.source.id;
    let d;
    if(scenario.kind==='knowledge'){
      d=await waitFor(d=>d.invocations.length===1&&d.invocations.every(released),'one direct answer');assert.equal(d.obligations?.length??0,0);assert.equal(d.tasks.length,0);
      assert(!d.sources.some(s=>['a2a','job_result'].includes(s.kind)));assert.equal(proof.calls.length,1);
      proof.executionPaths=validateExecutionLinks(d);proof.finalBodies=d.messages.filter(m=>m.memberId==='claude').map(m=>({id:m.id,content:m.content}));assert(proof.finalBodies.some(m=>m.content.trim()));
    } else if(scenario.kind==='collaboration'){
      d=await waitFor(d=>root(d)?.state==='delivered'&&[3,4,5].includes(d.invocations.length)&&d.invocations.every(released),'atomic collaboration and owner delivery');
      const obligationSourceLinks=store.db.prepare('SELECT source_id AS sourceId,obligation_id AS obligationId FROM cc_obligation_sources').all();
      proof.collaboration=validateFinalCollaboration(d,{callIds:proof.calls.map(c=>c.id),userSourceId:proof.userSourceId,sourceDigest:s=>store.sourceDigest(s),expectedOutcome:scenario.expectedOutcome,lifecycleObservations:proof.reportLifecycleObservations,obligationSourceLinks});
      proof.firstPass=proof.collaboration.firstPass;proof.recovered=proof.collaboration.recovered;
      proof.businessChecks=validateKnownBusinessFacts(scenario,{report:proof.collaboration.report,finalText:proof.collaboration.finalDelivery.content});
    } else {
      const waitingDetail=await waitFor(d=>root(d)?.state==='waiting'&&d.invocations.length===1&&d.invocations.every(released),'atomic event wait'),waiting=root(waitingDetail),first=waitingDetail.invocations[0];
      assert.equal(waitingDetail.obligations.length,1);assert.equal(waiting.originSourceId,proof.userSourceId);assert.equal(waiting.followupPolicy,'atomic-followup-v1');
      assert.equal(waiting.wait.kind,'event');assert(!waiting.wait.condition.startsWith('ci:'),'Named synthetic CI must not fabricate a real PR handle');
      assert(scenario.object&&waiting.wait.condition.includes(scenario.object),'Wait is not bound to the preregistered run');
      assert.equal(Date.parse(waiting.wait.deadline),Date.parse(scenario.deadline));assert.deepEqual(waiting.wait.returnTo,waiting.owner);
      assert.equal(waiting.owner.instanceId,first.roomMember.id);assert.equal(waiting.owner.generation,first.roomMember.generation);
      assert(!waitingDetail.evidence.some(e=>e.kind==='tool'&&['obligation_open','collaboration_request'].includes(e.detail.name)));
      assert(waitingDetail.evidence.some(e=>e.kind==='tool'&&e.detail.name==='obligation_wait'&&e.detail.state==='completed'));
      proof.wait={rootId:waiting.id,wait:waiting.wait,owner:waiting.owner};await save('waiting-detail.json',waitingDetail);
      if(scenario.restartBeforeSignal){await app.collaborationEngine.stop();assert(detail().invocations.every(released));await app.close();app=await makeApp();store=app.collaborationStore;({url}=await app.start());assert.notEqual(new URL(url).port,'4310');proof.urls.push(url);assert.equal(root(detail()).wait.id,waiting.wait.id);app.collaborationEngine.start();proof.restart={sameDatabase:true,sameRoom:cid,sameWait:waiting.wait.id};}
      const endpoint=base+'/obligations/'+waiting.id,signal={requestId:randomUUID(),expectedRevision:waiting.revision,waitId:waiting.wait.id,condition:waiting.wait.condition,summary:scenario.observation};
      if(scenario.kind.startsWith('signal-')){await post(endpoint+'/signal',signal);await post(endpoint+'/signal',signal);proof.syntheticObservation=signal;}
      else{
        if(scenario.kind==='cancel'){await post(endpoint+'/cancel',{requestId:randomUUID(),expectedRevision:waiting.revision,reason:'取消这项合成流水线跟进。'});await post(endpoint+'/signal',signal,409);}
        const before=Date.now(),advanced=Date.parse(waiting.wait.deadline)+1;store.options.clock=()=>advanced+(Date.now()-before);proof.syntheticClock={before,advanced,scope:'isolated obligation clock, never CI result'};
      }
      store.obligations.reconcile();store.obligations.reconcile();app.collaborationEngine.kick();
      if(scenario.kind==='cancel'){
        await delay(1200);store.obligations.reconcile();d=detail();assert.equal(root(d).state,'cancelled');assert.equal(proof.calls.length,1);assert.equal(d.invocations.length,1);assert(!root(d).delivery);
        assert(!d.sources.some(s=>s.kind==='job_result'));assert.equal(store.db.prepare('SELECT wait_id FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(waiting.id).length,0);
      }else{
        d=await waitFor(d=>root(d)?.state==='delivered'&&[2,3].includes(d.invocations.length)&&d.invocations.every(released),'same-owner final delivery');
        const rows=store.db.prepare('SELECT wait_id,obligation_id,source_id,event_key,value FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(waiting.id),links=store.db.prepare('SELECT source_id,obligation_id FROM cc_obligation_sources WHERE source_id IN (SELECT id FROM cc_sources WHERE conversation_id=?)').all(cid);
        proof.waitResult=validateWaitCompletion({detail:d,waiting,waitWakeRows:rows,obligationSourceLinks:links,callIds:proof.calls.map(c=>c.id),mode:scenario.kind});
        assert(proof.waitResult.finalDelivery.content.includes(scenario.object),'Delivered text lost the actual run identity');
        proof.businessChecks=validateKnownBusinessFacts(scenario,{finalText:proof.waitResult.finalDelivery.content});
      }
      assert.equal(d.obligations.length,1);assert(!d.sources.some(s=>s.kind==='a2a'));proof.executionPaths=validateExecutionLinks(d);
    }
    assert(d.invocations.every(i=>i.status==='succeeded'&&released(i)&&i.acceptance==='accepted'&&i.nativeSessionId));assert(noQueue(d));
    assert.equal(d.messages.filter(m=>m.author==='user').length,1);proof.automatedChecks='passed';
  }catch(e){proof.automatedChecks='failed';proof.failure=String(e.message);process.exitCode=1;}
  finally{
    stopping=true;
    try{
      if(app)await app.collaborationEngine.stop();
      if(cid&&store){const d=detail();await save('detail.json',d);proof.finalBodies=d.messages.filter(m=>m.author!=='user').map(m=>({id:m.id,memberId:m.memberId,responseId:m.responseId,content:m.content}));
        await save('final-bodies-for-review.json',{expected:scenario.expected,messages:proof.finalBodies,review:'pending; validate meaning and facts, not only workflow'});
        for(const c of proof.calls){const i=d.invocations.find(i=>i.id===c.id);if(i)await budget.finishInvocation(c.id,i);else proof.unknowns.push({invocationId:c.id,reason:'No persistent invocation row'});}
        proof.safelyDrained=d.invocations.every(released)&&noQueue(d);proof.executions=d.invocations.map(i=>({id:i.id,status:i.status,acceptance:i.acceptance,teardown:i.teardown,nativeSessionId:i.nativeSessionId,usage:i.usage}));
      }else proof.safelyDrained=proof.calls.length===0;
      if(app)await app.close();await eventWrites;
      if(!proof.safelyDrained){proof.automatedChecks='failed';process.exitCode=1;}
      proof.finishedAt=new Date().toISOString();proof.observedModelRequests='Inspect retained native events/usage; unobserved requests/retries remain unknown, not zero.';
      proof.lockRetained=!(await budget.finish({safelyDrained:proof.safelyDrained,result:{automatedChecks:proof.automatedChecks,businessReview:'pending'},evidencePath:join(run,'result.json')}));
    }catch(e){proof.cleanupError=String(e.message);proof.lockRetained=true;process.exitCode=1;}
    await save('result.json',proof);await budget.close();console.log(JSON.stringify({run,automatedChecks:proof.automatedChecks,businessReview:'pending',calls:proof.calls.length,lockRetained:proof.lockRetained,failure:proof.failure}));
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
