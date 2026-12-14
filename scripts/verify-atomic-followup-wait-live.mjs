// Stage 25-B: real Claude Code + GLM collaboration, or synthetic named-event observations.
// No CI, VM, project grant, pre-created obligation, or script-issued member tool call.
// --plan
// --live --mode=signal-success|signal-failure|timeout|cancel|collaboration --role=developer|independent
//   --config-root=... --output=... --ledger=... --source-digest=<frozen SHA-256>
//   [--budget-extension=<explicit authorization manifest JSON>]
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, open, readFile, realpath, rename, unlink, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

// Pure evidence validation: importing this file never opens an app, a ledger, or a model session.
export function validateWaitCompletion({detail:d,waiting,waitWakeRows,obligationSourceLinks,callIds,mode}) {
  assert(['signal-success','signal-failure','timeout'].includes(mode));
  assert.equal(d.obligations.length,1); const final = d.obligations[0];
  assert(!final.parentId); assert.equal(final.id,waiting.id); assert.equal(final.state,'delivered','A normal reply is not formal delivery');
  assert.deepEqual(final.owner,waiting.owner); assert.equal(final.originSourceId,waiting.originSourceId);
  assert.equal(final.waitCount,waiting.waitCount); assert.equal(final.wait.id,waiting.wait.id);
  assert([2,3].includes(d.invocations.length),'Only the normal return plus one existing reminder is permitted');
  assert.deepEqual(callIds,d.invocations.map(i => i.id),'Every observed execution must be counted exactly once');
  const [first,second] = d.invocations, last = d.invocations.at(-1), reminded = d.invocations.length === 3;
  assert.equal(first.roomMember.id,waiting.owner.instanceId); assert.equal(first.roomMember.generation,waiting.owner.generation);
  for (const i of d.invocations) {
    assert.equal(i.memberId,waiting.owner.memberId); assert.deepEqual(i.roomMember,first.roomMember,'Return and reminder must use the original member instance');
    assert(i.status === 'succeeded' && i.acceptance === 'accepted' && i.teardown === 'confirmed' && i.nativeSessionId,'Every native execution needs acceptance and confirmed successful release');
  }
  assert.equal(final.reminderCount ?? 0,reminded ? 1 : 0);
  const reminders = d.events.filter(e => e.type === 'obligation.reminded' && e.data.id === waiting.id);
  assert.equal(reminders.length,reminded ? 1 : 0,'Only the existing single reminder may account for the third execution');
  assert.equal(waitWakeRows.length,1,'The event/timeout itself must wake the member exactly once');
  const row = waitWakeRows[0], storedWait = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
  assert.equal(row.wait_id,waiting.wait.id); assert.equal(row.obligation_id,waiting.id);
  assert.equal(storedWait.resolution.kind,mode === 'timeout' ? 'timeout' : 'event');
  assert.equal(storedWait.resolution.sourceId,row.source_id); assert.deepEqual(storedWait.returnTo,waiting.owner);
  const jobs = d.sources.filter(s => s.kind === 'job_result');
  assert.equal(jobs.length,reminded ? 2 : 1,'Unexpected additional return work');
  assert(!d.sources.some(s => s.kind === 'a2a'));
  function sourcePath(sourceId,invocation) {
    const matches = jobs.filter(s => s.id === sourceId); assert.equal(matches.length,1);
    const source = matches[0], deliveries = d.deliveries.filter(v => v.sourceId === sourceId),
      consumptions = d.consumptions.filter(v => v.sourceId === sourceId),
      links = obligationSourceLinks.filter(v => v.source_id === sourceId);
    // This admission hint is optional on persisted sources; the mandatory SQL link below proves root ownership.
    if (source.coordinationOriginSourceId !== undefined) assert.equal(source.coordinationOriginSourceId,waiting.originSourceId);
    assert.deepEqual(source.requestedTargets,[waiting.owner.memberId]);
    assert.deepEqual(links.map(v => ({source_id:v.source_id,obligation_id:v.obligation_id})),[{source_id:sourceId,obligation_id:waiting.id}],
      'Return source must belong to the same root');
    assert.equal(deliveries.length,1); assert.equal(deliveries[0].status,'consumed');
    assert.equal(deliveries[0].memberId,waiting.owner.memberId); assert.deepEqual(deliveries[0].roomMember,first.roomMember);
    assert.equal(deliveries[0].responseId,invocation.responseId); assert.equal(consumptions.length,1);
    assert.equal(consumptions[0].deliveryId,deliveries[0].id); assert.equal(consumptions[0].memberId,waiting.owner.memberId);
    assert.equal(consumptions[0].responseId,invocation.responseId);
    const contracts = d.contracts.filter(c => c.invocationId === invocation.id); assert.equal(contracts.length,1);
    assert.equal(contracts[0].primarySourceId,sourceId,'Execution must consume its exact wait/reminder source');
    return {source,deliveries,consumptions};
  }
  const returnPath = {...sourcePath(row.source_id,second),waitWake:storedWait,eventKey:row.event_key};
  let reminderPath;
  if (reminded) {
    const extra = jobs.find(s => s.id !== row.source_id); assert(extra,'Missing separate reminder source');
    assert.equal(final.currentSourceId,extra.id); assert.equal(final.wakeSourceId,extra.id);
    reminderPath = {...sourcePath(extra.id,last),event:reminders[0]};
  } else {
    assert.equal(final.currentSourceId,row.source_id); assert.equal(final.wakeSourceId,row.source_id);
  }
  assert.equal(final.delivery?.invocationId,last.id,'Final delivery must reference the actual last execution');
  const message = d.messages.find(m => m.id === final.delivery.messageId);
  assert(message,'Missing actual delivery message'); assert.equal(message.memberId,waiting.owner.memberId);
  assert.equal(message.responseId,last.responseId); assert(final.delivery.summary && message.content.includes(final.delivery.summary));
  assert(d.evidence.some(e => e.invocationId === last.id && e.kind === 'tool' && e.detail.name === 'obligation_deliver' && e.detail.state === 'completed'),
    'Final execution must actually register delivery; prose alone cannot pass');
  assert(!d.deliveries.some(v => v.status === 'pending' || v.status === 'held'));
  return {returnPath,reminderPath,finalDelivery:{obligationId:final.id,messageId:message.id,content:message.content,invocationId:last.id},
    reminderUsed:reminded,executionCount:d.invocations.length};
}

export function validateBudgetExtension({manifest:m,manifestSha256,parentLedger,parentSha256,parentLockSha,mode,role,sourceDigest,ledgerPath,output}) {
  assert.equal(m.stage,'25-B'); assert.equal(m.role,'independent'); assert.equal(m.mode,'signal-success');
  assert.equal(role,m.role); assert.equal(mode,m.mode); assert.equal(m.additionalCalls,3); assert.equal(m.additionalMs,1_200_000);
  assert.equal(m.authorization?.id,'25-b-independent-extension-20261125-01');
  assert.equal(m.authorization?.text,'允许追加 3 次、20 分钟');
  assert(/^[a-f0-9]{64}$/.test(manifestSha256)); assert(/^[a-f0-9]{64}$/.test(m.sourceDigest));
  assert.equal(m.sourceDigest,sourceDigest); assert.equal(m.parentLedger?.calls,12);
  assert(/^[a-f0-9]{64}$/.test(m.parentLedger.sha256)); assert.equal(parentSha256,m.parentLedger.sha256,'Parent ledger bytes differ from the authorized hash');
  assert.equal(m.parentLock?.path,m.parentLedger.path+'.lock','The original parent protection lock is required');
  assert.equal(m.parentLock.sha256,'52b0bd69c9e0de6cad1c628bf703f3555980243ae9bd1ec66038c48b473851de');
  assert.equal(parentLockSha,m.parentLock.sha256,'The original parent protection lock must exist with its authorized hash');
  for (const path of [m.parentLedger.path,m.ledgerPath,m.output]) assert(typeof path === 'string' && resolve(path) === path,'Manifest paths must be absolute and canonical');
  assert.equal(ledgerPath,m.ledgerPath,'The extension has exactly one child ledger path');
  assert.equal(output,m.output,'The extension has exactly one output directory'); assert.notEqual(ledgerPath,m.parentLedger.path);
  assert.equal(parentLedger.stage,'25-B'); assert.equal(parentLedger.role,'independent');
  assert.equal(parentLedger.maxCalls,12); assert.equal(parentLedger.maxMs,1_800_000); assert.equal(parentLedger.calls.length,12);
  assert.equal(new Set(parentLedger.calls.map(c => c.id)).size,12);
  assert(parentLedger.calls.every(c => c.endedAt && c.teardown === 'confirmed'),'All twelve parent native executions must have confirmed exits');
  return {maxCalls:3,maxMs:1_200_000,extension:{manifestSha256,authorization:structuredClone(m.authorization),
    parentLedger:structuredClone(m.parentLedger),parentLock:structuredClone(m.parentLock),sourceDigest,ledgerPath,output}};
}

export function validateStageLedger(ledger,{role,maxCalls,maxMs,extension}) {
  assert(ledger.stage === '25-B' && ledger.role === role && ledger.maxCalls === maxCalls && ledger.maxMs === maxMs,
    'This is not the authorized side/segment ledger; never reset or repurpose a ledger');
  assert(Array.isArray(ledger.calls) && Array.isArray(ledger.attempts),'Malformed stage ledger');
  assert(ledger.calls.length <= maxCalls); assert(ledger.calls.length === 0 || Number.isFinite(Date.parse(ledger.startedAt)),'Retain the original segment clock');
  assert(new Set(ledger.calls.map(c => c.id)).size === ledger.calls.length,'Duplicate invocation IDs in ledger');
  assert(ledger.calls.every(c => c.endedAt && c.teardown === 'confirmed'),'Earlier native execution requires operator review');
  if (extension) {
    assert.deepEqual(ledger.extension,extension,'Ledger must retain the exact authorization manifest and parent link');
    assert.equal(ledger.attempts.length,0,'This authorization allows one new room only; a prior attempt cannot be reset or retried');
    assert.equal(ledger.calls.length,0,'Existing extension calls cannot be reset');
  } else assert.equal(ledger.extension,undefined,'An extension ledger cannot be reused as an ordinary stage budget');
  return true;
}

export function validateNativeAdmission({ledger,caseCalls,caseMaxCalls,perCallMs,settleMs,now}) {
  assert(caseCalls < caseMaxCalls && ledger.calls.length < ledger.maxCalls,'Native execution count limit reached');
  assert(!ledger.startedAt || now+perCallMs+settleMs < Date.parse(ledger.startedAt)+ledger.maxMs,'Native execution time/cleanup reserve exhausted');
  return true;
}

export async function claimExtensionLedger({configRoot,ledgerPath,extension,ledgerExists}) {
  assert.equal(ledgerPath,extension.ledgerPath);
  assert(typeof configRoot === 'string' && resolve(configRoot) === configRoot);
  assert.equal(extension.authorization.id,'25-b-independent-extension-20261125-01');
  // The authorization ID has one stable claim, regardless of a supplied child ledger/output path.
  const path = join(configRoot,'.local-data/validation/authorization-claims',extension.authorization.id+'.json');
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  async function claimAt(target) {
    try {
      const prior = JSON.parse(await readFile(target,'utf8'));
      assert.deepEqual(prior.extension,extension,'This authorization ID is already bound to its original manifest and child paths');
      assert(ledgerExists,'The authorized ledger is missing after its first claim; never silently reset it');
      return false;
    } catch(e) {
      if (e.code !== 'ENOENT') throw e;
      await writeFile(target,JSON.stringify({extension,claimedAt:new Date().toISOString()},null,2)+'\n',{mode:0o600,flag:'wx'});
      return true;
    }
  }
  const created = await claimAt(path), childPath = ledgerPath+'.authorization.json';
  await claimAt(childPath);
  return {path,childPath,created};
}

async function main() {
const modes = ['signal-success', 'signal-failure', 'timeout', 'cancel', 'collaboration'];
let maxCalls = 12, maxMs = 30 * 60_000;
const perCallMs = 300_000, settleMs = 30_000;
const caseLimits = {'signal-success':3,'signal-failure':3,timeout:3,cancel:1,collaboration:3};
const plan = {stage:'25-B', modes, maxCalls, maxMs, perCallMs, settleMs, caseLimits,
  expectedCalls:{'signal-success':2,'signal-failure':2,timeout:2,cancel:1,collaboration:3},
  plannedTotalCalls:10,worstCaseCalls:13,
  reminderAllowance:'Waiting cases reserve a third execution solely for the existing single same-root reminder. Cancellation permits one execution. The shared 12-call/30-minute ceiling never increases.',
  carrier:'claude-cli', model:'glm-5.3', effort:'low',
  boundary:'Real native member executions; synthetic named events and synthetic obligation clock. Not CI evidence.',
  mutations:'One natural user message; for waits, observer signal or user cancellation only. Members register, report, review, and deliver themselves.',
  clock:'Only timeout/cancel advance the isolated obligation clock after the first native execution is confirmed released.',
  ledger:'One durable 25-B ledger per side across cases and attempts. Stage 25-A ledgers remain unchanged.',
  budgetExtension:'Only the explicit independent signal-success authorization manifest can bind a new single-room 3-call/20-minute ledger to all 12 parent executions. The parent ledger and protection lock are never changed.',
  remoteWrites:0, vm:false};
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--plan') { console.log(JSON.stringify(plan,null,2)); process.exit(0); }
const options = Object.fromEntries(args.slice(1).map(arg => {
  const i = arg.indexOf('='); assert(arg.startsWith('--') && i > 2, 'Use --name=value options');
  return [arg.slice(2,i),arg.slice(i+1)];
}));
assert(args[0] === '--live' && modes.includes(options.mode), 'Choose --plan or an explicit --live --mode');
const caseMaxCalls = caseLimits[options.mode];
const memberIds = options.mode === 'collaboration' ? ['claude','qa'] : ['claude'];
assert(Object.keys(options).every(k => ['mode','role','config-root','output','ledger','source-digest','budget-extension'].includes(k)), 'Unknown option');
assert(['developer','independent'].includes(options.role), 'Freeze the validation side explicitly');
assert(/^[a-f0-9]{64}$/.test(options['source-digest'] ?? ''), 'A frozen source SHA-256 is required');
for (const k of ['config-root','output','ledger']) assert(options[k], 'Missing --'+k);
assert.equal(Number(process.versions.node.split('.')[0]),24,'Use Node.js 24');
const candidate = await realpath(process.cwd()), configRoot = await realpath(options['config-root']);
assert.notEqual(candidate,configRoot,'Run an isolated frozen candidate, never the production source/build');
const output = resolve(options.output), ledgerPath = resolve(options.ledger);
assert.notEqual(ledgerPath,join(configRoot,'.local-data/platform.sqlite'));
let extension, parentLockBefore;
const bytesSha = bytes => createHash('sha256').update(bytes).digest('hex');
if (options['budget-extension']) {
  const manifestBytes = await readFile(resolve(options['budget-extension'])), manifest = JSON.parse(manifestBytes);
  const parentBytes = await readFile(manifest.parentLedger.path);
  parentLockBefore = bytesSha(await readFile(manifest.parentLock.path));
  const budget = validateBudgetExtension({manifest,manifestSha256:bytesSha(manifestBytes),parentLedger:JSON.parse(parentBytes),parentSha256:bytesSha(parentBytes),parentLockSha:parentLockBefore,
    mode:options.mode,role:options.role,sourceDigest:options['source-digest'],ledgerPath,output});
  ({maxCalls,maxMs,extension} = budget);
}
await mkdir(output,{recursive:true,mode:0o700});
await mkdir(dirname(ledgerPath),{recursive:true,mode:0o700});
const lock = await open(ledgerPath+'.lock','wx',0o600);
await lock.writeFile(JSON.stringify({pid:process.pid,stage:'25-B',role:options.role,at:new Date().toISOString()}));
const run = await mkdtemp(join(output,options.mode+'-'));
const proof = {...plan,maxCalls,maxMs,...(extension && {extension,parentLockBefore,parentPlusChildMaximum:15}),caseMaxCalls,mode:options.mode,role:options.role,candidate,sourceDigest:options['source-digest'],run,
  calls:[],httpOperations:[],passed:false,safelyDrained:false,userSubmissions:0,createdAt:new Date().toISOString(),
  finalTextReviewRequired:true,finalTextReviewNote:'Automated text checks are limited assertions, not full semantic understanding. Independently review the final reply against observed facts, including timeout versus business failure.'};
let app, store, cid, ledger, account, stopping = false, lockedForReview = false;
const terminal = i => ['succeeded','failed','cancelled','interrupted'].includes(i.status);
const released = i => terminal(i) && i.teardown === 'confirmed';
const redact = value => {
  const text = JSON.stringify(value,null,2), secret = account?.apiKeyEnv && process.env[account.apiKeyEnv];
  return secret ? text.split(secret).join('[redacted]') : text;
};
const save = (path,value) => writeFile(path,redact(value)+'\n',{mode:0o600});
async function saveLedger() {
  const tmp = ledgerPath+'.'+process.pid+'.tmp';
  await save(tmp,ledger); await rename(tmp,ledgerPath);
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const priorPaths = [
  'developer-live/budget.json',
  'independent/32d97c32f28a/live/final-budget.json',
];
async function historicalBudgets() {
  const rows = [];
  for (const relative of priorPaths) {
    const path = join(configRoot,'.local-data/validation/chapter25/25-a-work',relative);
    try { const bytes = await readFile(path); const value = JSON.parse(bytes); rows.push({path,sha256:sha(bytes),stage:value.stage,calls:value.calls?.length}); }
    catch (e) { if (e.code !== 'ENOENT') throw e; rows.push({path,unavailable:true}); }
  }
  return rows;
}
function detail() { return store.detail(cid); }
function root(d = detail()) { return d.obligations?.find(o => !o.parentId); }
function waitingFor(d) { return root(d)?.state === 'waiting' && d.invocations.length === 1 && d.invocations.every(released); }
function noQueue(d) { return !d.deliveries.some(x => x.status === 'pending' || x.status === 'held'); }
async function waitFor(predicate,label) {
  const caseEnd = Date.parse(proof.createdAt) + caseMaxCalls*perCallMs + settleMs;
  while (Date.now() < Math.min(caseEnd,ledger.startedAt ? Date.parse(ledger.startedAt)+maxMs-settleMs : caseEnd)) {
    const d = detail();
    assert(!proof.budgetRefusals?.length,'A dispatch was refused by the validation budget');
    const failed = d.invocations.find(i => terminal(i) && i.status !== 'succeeded');
    assert(!failed,'Native execution did not succeed: '+JSON.stringify(failed && {id:failed.id,status:failed.status,error:failed.error}));
    assert(!d.obligations?.some(o => o.state === 'blocked'),'Registered responsibility became blocked');
    if (predicate(d) && noQueue(d)) return d;
    // A released waiting execution is the expected pause, not an early business failure.
    if (d.invocations.length && d.invocations.every(released) && noQueue(d) && root(d)?.state !== 'waiting')
      throw Error('All executions ended without '+label);
    await delay(200);
  }
  throw Error('Validation deadline reached while waiting for '+label);
}
async function verifyCollaboration(post,base) {
  // The original business wording is unchanged; the harness supplies no tool names or internal IDs.
  const content = '@Claude Code 请组织一次订单排序核对。规则是按编号中的数字从小到大排列。样例 V1 的输入是 ORD-10、ORD-2、ORD-1，实际输出是 ORD-1、ORD-10、ORD-2。请把独立核对委托给编码专家，让他报告预期顺序、实际顺序和结论。收到报告后，请你验收并把结论告诉我。本次交付物就是这份核对结论。';
  await save(join(run,'business-input.json'),{content,synthetic:true,boundary:'Synthetic sorting sample; all delegation/report/review/delivery actions are native member tools.'});
  app.collaborationEngine.start(); proof.userSubmissions++;
  proof.userSourceId = (await post(base+'/messages',{requestId:randomUUID(),content})).source.id;
  const d = await waitFor(d => root(d)?.state === 'delivered' && d.invocations.length === 3 && d.invocations.every(released),'original-owner report acceptance and delivery');
  const roots = d.obligations.filter(o => !o.parentId), children = d.obligations.filter(o => o.parentId);
  assert.equal(roots.length,1); assert.equal(children.length,1); assert.equal(d.tasks.length,1);
  const parent = roots[0], child = children[0], [first,validator,reviewer] = d.invocations;
  assert.deepEqual(proof.calls.map(c => c.member),['claude','qa','claude']);
  assert.deepEqual(d.invocations.map(i => i.memberId),['claude','qa','claude']);
  assert.equal(parent.originSourceId,proof.userSourceId); assert.equal(child.parentId,parent.id);
  assert.equal(parent.followupPolicy,'atomic-followup-v1'); assert.equal(child.followupPolicy,'atomic-followup-v1');
  assert.equal(parent.owner.memberId,'claude'); assert.equal(child.owner.memberId,'qa');
  assert.equal(parent.owner.instanceId,first.roomMember.id); assert.equal(parent.owner.generation,first.roomMember.generation);
  assert.equal(child.owner.instanceId,validator.roomMember.id); assert.equal(child.owner.generation,validator.roomMember.generation);
  assert.deepEqual(first.roomMember,reviewer.roomMember); assert.deepEqual(child.returnTo,parent.owner);
  assert.equal(child.state,'delivered'); assert.equal(child.report.outcome,'failed'); assert.equal(child.report.version,child.version);
  assert.equal(child.report.invocationId,validator.id); assert.equal(child.reportReceipts.length,1);
  assert(Array.isArray(child.reportSubmissions) && child.reportSubmissions.length > 0,'Every submitted report must remain in the append-only history');
  const submissions = child.reportSubmissions;
  for (const [index,submission] of submissions.entries()) {
    assert.equal(submission.submissionRevision,index+1,'Report submission revisions must be continuous');
    assert.equal(submission.version,child.version,'Same-execution correction must preserve the checked version');
    assert.equal(submission.invocationId,validator.id,'Every submitted report belongs to the actual validator execution');
  }
  const latest = submissions.at(-1);
  assert.deepEqual(child.report,latest,'The active report must be the latest submission');
  assert.equal(proof.reportObservationErrors?.length ?? 0,0,'Report history could not be observed without interfering with member tools');
  const observations = proof.reportSubmissionObservations?.filter(o => o.childId === child.id) ?? [];
  assert(observations.length > 0,'Missing passive observations of actual report submissions');
  let previousLength = 0;
  for (const observation of observations) {
    assert.equal(observation.invocationId,validator.id);
    assert(observation.submissions.length >= previousLength,'Report history shrank during the validator execution');
    assert.deepEqual(observation.submissions,submissions.slice(0,observation.submissions.length),'A previously observed report submission was overwritten');
    previousLength = observation.submissions.length;
  }
  for (const submission of submissions) assert(observations.some(o => o.submissions.length === submission.submissionRevision),
    'Each retained submission needs its own actual-tool observation');
  const receipt = child.reportReceipts[0];
  assert.equal(receipt.reportRevision,latest.submissionRevision); assert.deepEqual(receipt.report,latest);
  assert.equal(receipt.report.outcome,'failed'); assert.equal(receipt.report.version,child.version);
  assert.equal(receipt.report.invocationId,validator.id); assert.equal(receipt.decision.kind,'accept');
  assert.equal(receipt.decision.invocationId,reviewer.id); assert(receipt.decision.reason);
  assert.equal(parent.currentSourceId,receipt.returnSourceId); assert.equal(parent.wakeSourceId,receipt.returnSourceId);
  const sources = d.sources.filter(s => s.kind === 'job_result'), delegations = d.sources.filter(s => s.kind === 'a2a');
  assert.equal(sources.length,1); assert.equal(delegations.length,1); assert.equal(delegations[0].id,child.originSourceId);
  const source = sources[0], deliveries = d.deliveries.filter(item => item.sourceId === source.id),
    consumptions = d.consumptions.filter(item => item.sourceId === source.id);
  assert.equal(source.id,receipt.returnSourceId); assert.equal(source.revision,receipt.returnSourceRevision);
  assert(source.content.includes(latest.summary),'The return source must carry the latest submitted report');
  assert.equal(store.sourceDigest(source),receipt.returnSourceDigest); assert.deepEqual(source.requestedTargets,['claude']);
  assert.equal(deliveries.length,1); assert.equal(deliveries[0].id,receipt.returnDeliveryId); assert.equal(deliveries[0].status,'consumed');
  assert.equal(deliveries[0].responseId,reviewer.responseId); assert.deepEqual(deliveries[0].roomMember,reviewer.roomMember);
  assert.equal(consumptions.length,1); assert.equal(consumptions[0].deliveryId,receipt.returnDeliveryId);
  assert.equal(consumptions[0].responseId,reviewer.responseId); assert.equal(consumptions[0].memberId,'claude');
  const tools = d.evidence.filter(e => e.kind === 'tool');
  assert(!tools.some(e => e.detail.name === 'obligation_open'),'Separate root opening is not an atomic first delegation');
  for (const [name,invocationId] of [['collaboration_request',first.id],['obligation_report',validator.id],
    ['obligation_review_report',reviewer.id],['obligation_deliver',reviewer.id]])
    assert(tools.some(e => e.invocationId === invocationId && e.detail.name === name && e.detail.state === 'completed'),'Missing native tool receipt: '+name);
  assert.equal(parent.delivery.invocationId,reviewer.id);
  const message = d.messages.find(m => m.id === parent.delivery.messageId);
  assert.equal(message.memberId,'claude'); assert.equal(message.responseId,reviewer.responseId);
  const ordered = /ORD-1(?!0).{0,100}ORD-2.{0,100}ORD-10/, actual = /ORD-1(?!0).{0,100}ORD-10.{0,100}ORD-2/;
  for (const text of [child.report.summary,message.content]) {
    const compact = text.replace(/\s+/g,' '); assert(ordered.test(compact) && actual.test(compact),'Report and final delivery must preserve expected and actual ordering');
  }
  assert.equal(d.messages.filter(m => m.author === 'user').length,1);
  assert.equal(parent.reminderCount ?? 0,0); assert.equal(child.reminderCount ?? 0,0);
  proof.collaboration = {rootId:parent.id,childId:child.id,version:child.version,versionBasis:child.versionBasis,
    originalOwner:parent.owner,validator:child.owner,report:child.report,reportSubmissions:submissions,receipt,atomicFirstAction:true};
  proof.returnPath = {source,deliveries,consumptions,reportReceipt:receipt};
  proof.finalDelivery = {obligationId:parent.id,messageId:message.id,content:message.content,invocationId:reviewer.id};
  return d;
}
try {
  proof.priorStageBudgets = await historicalBudgets();
  let ledgerExists = true;
  try { ledger = JSON.parse(await readFile(ledgerPath,'utf8')); }
  catch(e) { if (e.code !== 'ENOENT') throw e; ledgerExists = false; ledger = {stage:'25-B',role:options.role,maxCalls,maxMs,...(extension && {extension}),calls:[],attempts:[]}; }
  validateStageLedger(ledger,{role:options.role,maxCalls,maxMs,extension});
  if (extension) proof.authorizationClaim = await claimExtensionLedger({configRoot,ledgerPath,extension,ledgerExists});
  assert(ledger.calls.length+caseMaxCalls <= maxCalls, 'Reserve all planned member turns before opening a new case');
  assert(!ledger.startedAt || Date.now()+caseMaxCalls*perCallMs+settleMs < Date.parse(ledger.startedAt)+maxMs,
    'Insufficient remaining stage time for a complete case and cleanup');
  proof.attemptId = randomUUID();
  ledger.attempts.push({id:proof.attemptId,mode:options.mode,run,sourceDigest:proof.sourceDigest,createdAt:proof.createdAt});
  await saveLedger();
  const [{createApplication},{createCollaborationRuntime},{isolatedClaude}] = await Promise.all([
    import('../dist/server/index.js'), import('../dist/server/collaboration/runtime.js'), import('./hydra-test-native.mjs'),
  ]);
  const workspace = join(run,'workspace'), profile = join(run,'profile');
  await mkdir(workspace,{mode:0o700}); await mkdir(profile,{mode:0o700});
  const selected = await isolatedClaude(configRoot,profile); account = selected.account;
  assert.equal(selected.selected.model,'glm-5.3');
  proof.identity = {accountId:account.id,auth:account.auth,baseUrl:account.baseUrl,carrier:'claude-cli',model:'glm-5.3',effort:'low'};
  const native = createCollaborationRuntime({timeoutMs:perCallMs});
  const runtime = {...native,async invoke(req) {
    assert.equal(req.followupPolicy,'atomic-followup-v1'); assert(memberIds.includes(req.member.id));
    assert.equal(req.member.carrier,'claude-cli'); assert.equal(req.member.model,'glm-5.3'); assert.equal(req.member.effort,'low');
    assert.equal(req.account.id,account.id); assert(!req.projectWork && !req.projectReview && !req.workspaceGrant);
    if (['signal-success','signal-failure','timeout'].includes(options.mode) && proof.calls.length === 2) {
      const d = detail(), o = root(d), original = d.invocations.find(i => i.id === proof.calls[0].id), current = store.invocation(req.invocationId);
      assert.equal(o.reminderCount,1,'A third wait execution must be the existing single reminder');
      assert.equal(o.id,proof.wait.rootId); assert.deepEqual(o.owner,proof.wait.owner);
      assert.deepEqual(current.roomMember,original.roomMember);
      assert.equal(d.events.filter(e => e.type === 'obligation.reminded' && e.data.id === o.id).length,1);
      const wakes = store.db.prepare('SELECT source_id FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(o.id);
      assert.equal(wakes.length,1); assert.notEqual(o.currentSourceId,wakes[0].source_id);
      assert.equal(store.contract(req.invocationId).primarySourceId,o.currentSourceId);
    }
    try {
      assert(!stopping);
      validateNativeAdmission({ledger,caseCalls:proof.calls.length,caseMaxCalls,perCallMs,settleMs,now:Date.now()});
    } catch {
      (proof.budgetRefusals ??= []).push({invocationId:req.invocationId,at:new Date().toISOString()});
      throw Error('25-B validation admission budget exhausted; no native execution started');
    }
    if (extension) assert.equal(bytesSha(await readFile(extension.parentLock.path)),extension.parentLock.sha256,
      'The original parent protection lock must still exist unchanged before every native execution');
    ledger.startedAt ??= new Date().toISOString();
    const call = {id:req.invocationId,attemptId:proof.attemptId,mode:options.mode,member:req.member.id,run,
      sourceDigest:proof.sourceDigest,startedAt:new Date().toISOString()};
    ledger.calls.push(call); proof.calls.push(call); await saveLedger();
    await save(join(run,'input-'+req.invocationId+'.json'),{prompt:req.prompt,member:req.member,
      followupPolicy:req.followupPolicy,sessionPlan:req.sessionPlan,projectWork:req.projectWork});
    const observedRequest = options.mode !== 'collaboration' ? req : {...req,onToolCall:async (name,args,callId) => {
      // Forward only the actual member's call, exactly once. The observer never issues member actions.
      const result = await req.onToolCall(name,args,callId);
      if (name === 'obligation_report') {
        try {
          const child = result?.obligation;
          const observation = {invocationId:req.invocationId,callId,childId:child?.id,source:'actual member tool result',
            submissions:structuredClone(child?.reportSubmissions ?? []),at:new Date().toISOString()};
          (proof.reportSubmissionObservations ??= []).push(observation);
          await save(join(run,'report-submission-observations.json'),proof.reportSubmissionObservations);
        } catch(e) { (proof.reportObservationErrors ??= []).push({callId,error:String(e.message).slice(0,500)}); }
      }
      return result;
    }};
    try { const result = await native.invoke(observedRequest); call.returned = true; return result; }
    finally { call.endedAt = new Date().toISOString(); await saveLedger(); }
  }};
  app = await createApplication({port:0,dataDir:join(run,'db'),workspace,startWorker:false,collaborationRuntime:runtime,atomicFollowup:true});
  store = app.collaborationStore; store.saveAccount(account);
  for (const id of memberIds) store.saveMember({id,name:id === 'claude' ? 'Claude Code' : '编码专家',enabled:true,accountId:account.id,carrier:'claude-cli',model:'glm-5.3',effort:'low',
    accountBinding:'override',modelBinding:'override',instructions:'按自己收到的用户委托工作，并对本人承担的工作负责。'});
  const {url} = await app.start(); assert.notEqual(new URL(url).port,'4310'); proof.url = url;
  const post = async (path,body,expectedStatus=200) => {
    const response = await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify(body)});
    const value = await response.json(); proof.httpOperations.push({path,body,status:response.status,result:value,at:new Date().toISOString()});
    if (expectedStatus === 200) assert(response.ok,'HTTP '+response.status+' '+JSON.stringify(value));
    else assert.equal(response.status,expectedStatus,JSON.stringify(value));
    return value;
  };
  cid = (await post('/api/conversations',{requestId:randomUUID(),title:'25-B '+options.mode,memberIds,defaultMemberId:'claude'})).conversation.id;
  proof.conversationId = cid; const base = '/api/conversations/'+cid;
  assert.equal(detail().obligations?.length ?? 0,0);
  let finalDetail;
  if (options.mode === 'collaboration') finalDetail = await verifyCollaboration(post,base);
  else {
  const label = '月报校样-'+randomUUID().slice(0,8), until = new Date(Date.now()+10*60_000).toISOString();
  const content = '@Claude Code '+label+'正在由外部校对，校对完成后我会在这条委托上登记实际观察。请等这份校样的校对完成，再把它是否通过及具体依据告诉我。截止时间是 '+until+'。如果到时仍没有结果，请告诉我等待已经到期、校对结果仍未知，并结束这次跟进。';
  await save(join(run,'business-input.json'),{content,label,until,synthetic:true,observationChannel:'named event, not CI'});
  app.collaborationEngine.start(); proof.userSubmissions++;
  const submitted = await post(base+'/messages',{requestId:randomUUID(),content}); proof.userSourceId = submitted.source.id;
  const waitingDetail = await waitFor(waitingFor,'one atomic event wait');
  const waiting = root(waitingDetail), first = waitingDetail.invocations[0], wait = waiting.wait;
  assert.equal(waitingDetail.obligations.length,1); assert.equal(waiting.originSourceId,proof.userSourceId);
  assert.equal(waiting.followupPolicy,'atomic-followup-v1'); assert.equal(wait.followupPolicy,'atomic-followup-v1');
  assert.equal(wait.kind,'event'); assert(!wait.condition.startsWith('ci:'),'This case is not CI');
  assert(wait.condition.includes(label),'Wait must identify the actual business object');
  assert.equal(Date.parse(wait.deadline),Date.parse(until)); assert.deepEqual(wait.returnTo,waiting.owner);
  assert.equal(wait.ownerRevision,waiting.ownerRevision); assert.equal(waiting.owner.instanceId,first.roomMember.id);
  assert.equal(waiting.owner.generation,first.roomMember.generation); assert.equal(proof.calls.length,1);
  const tools = waitingDetail.evidence.filter(e => e.kind === 'tool');
  assert(!tools.some(e => ['obligation_open','collaboration_request'].includes(e.detail.name)), 'No separately opened root or peer request');
  assert(tools.some(e => e.detail.name === 'obligation_wait' && e.detail.state === 'completed'),'Missing actual native wait tool receipt');
  assert.equal(first.status,'succeeded'); assert.equal(first.acceptance,'accepted'); assert.equal(first.teardown,'confirmed');
  proof.wait = {rootId:waiting.id,owner:waiting.owner,ownerRevision:waiting.ownerRevision,wait,invocationId:first.id};
  await save(join(run,'waiting-detail.json'),waitingDetail);
  const signal = {requestId:randomUUID(),expectedRevision:waiting.revision,waitId:wait.id,condition:wait.condition,
    summary:options.mode === 'signal-failure' ? label+'校对完成，未通过：第7页缺失。' : label+'校对完成，通过：12页齐全。'};
  const endpoint = base+'/obligations/'+waiting.id;
  if (options.mode.startsWith('signal-')) {
    proof.syntheticObservation = signal.summary;
    await post(endpoint+'/signal',signal); await post(endpoint+'/signal',signal); // Exact HTTP replay, never a second observation.
  } else {
    if (options.mode === 'cancel') {
      await post(endpoint+'/cancel',{requestId:randomUUID(),expectedRevision:waiting.revision,reason:'用户取消本次校样跟进。'});
      await post(endpoint+'/signal',signal,409); // An honestly labelled late synthetic observation cannot revive it.
    }
    const before = Date.now(), advanced = Date.parse(wait.deadline)+1;
    store.options.clock = () => advanced + (Date.now()-before);
    proof.syntheticClock = {scope:'isolated obligation clock only',from:new Date(before).toISOString(),to:new Date(advanced).toISOString()};
  }
  store.obligations.reconcile(); store.obligations.reconcile(); app.collaborationEngine.kick();
  if (options.mode === 'cancel') {
    await delay(1200); store.obligations.reconcile(); finalDetail = detail();
    assert.equal(root(finalDetail).state,'cancelled'); assert.equal(proof.calls.length,1);
    assert.equal(finalDetail.invocations.length,1); assert(!root(finalDetail).delivery);
  } else {
    finalDetail = await waitFor(d => root(d)?.state === 'delivered' && [2,3].includes(d.invocations.length) && d.invocations.every(released),'same-owner final delivery');
    const wakeRows = store.db.prepare('SELECT wait_id,obligation_id,source_id,event_key,value FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(waiting.id);
    const links = store.db.prepare('SELECT source_id,obligation_id FROM cc_obligation_sources WHERE source_id IN (SELECT id FROM cc_sources WHERE conversation_id=?)').all(cid);
    const result = validateWaitCompletion({detail:finalDetail,waiting,waitWakeRows:wakeRows,obligationSourceLinks:links,callIds:proof.calls.map(c => c.id),mode:options.mode});
    Object.assign(proof,result);
    const message = finalDetail.messages.find(m => m.id === result.finalDelivery.messageId);
    assert(message?.memberId === 'claude' && message.content.includes(label),'Final reply must refer to the actual business object');
    const text = message.content.replace(/\s+/g,' ');
    // These conservative keyword checks reject obvious contradictions; human semantic review remains required.
    if (options.mode === 'signal-success') assert(/通过|合格/.test(text) && !/(?:尚未|未能|没有|未|不)\s*(?:通过|合格)|失败/.test(text) && /12/.test(text),'Final reply must report the observed pass and 12 pages without an obvious negated pass');
    if (options.mode === 'signal-failure') assert(/未通过|不通过|失败|不合格/.test(text) && /缺页|缺失|漏页/.test(text) && /7|七/.test(text),'Final reply must report the observed missing page');
    if (options.mode === 'timeout') assert(/到期|超时|截止/.test(text) && /未知|未.*收到|未.*结果|没有.*结果|未.*完成/.test(text),'Timeout reply must say the result remains unknown');
  }
  assert.equal(finalDetail.obligations.length,1); assert(!finalDetail.sources.some(s => s.kind === 'a2a'));
  assert.equal(finalDetail.messages.filter(m => m.author === 'user').length,1);
  if (options.mode === 'cancel') {
    assert.equal(finalDetail.sources.filter(s => s.kind === 'job_result').length,0);
    assert.equal(store.db.prepare('SELECT wait_id FROM cc_obligation_wait_wakes WHERE obligation_id=?').all(waiting.id).length,0);
  }
  }
  assert(finalDetail.invocations.every(i => i.status === 'succeeded' && i.acceptance === 'accepted' && i.teardown === 'confirmed' && i.nativeSessionId));
  assert(noQueue(finalDetail)); proof.passed = true;
} catch(e) { proof.failure = String(e.message).slice(0,1500); process.exitCode = 1; }
finally {
  stopping = true;
  try {
    if (app) await app.collaborationEngine.stop();
    if (cid) {
      const d = detail(); await save(join(run,'detail.json'),d);
      proof.executions = d.invocations.map(i => ({id:i.id,member:i.memberId,roomMember:i.roomMember,status:i.status,
        acceptance:i.acceptance,teardown:i.teardown,nativeSessionId:i.nativeSessionId,nativeTurnId:i.nativeTurnId,usage:i.usage}));
      proof.safelyDrained = d.invocations.every(released) && noQueue(d);
      for (const call of proof.calls) { const i = d.invocations.find(i => i.id === call.id); if (i) Object.assign(call,{status:i.status,acceptance:i.acceptance,teardown:i.teardown}); }
    } else proof.safelyDrained = proof.calls.length === 0;
    if (!proof.safelyDrained) { lockedForReview = true; proof.passed = false; process.exitCode = 1; proof.cleanupWarning = 'Pending work or unconfirmed exit remains. Keep ledger lock; inspect before another live run.'; }
    if (app) await app.close();
    if (proof.priorStageBudgets) {
      proof.priorStageBudgetsAfter = await historicalBudgets();
      assert.deepEqual(proof.priorStageBudgetsAfter,proof.priorStageBudgets,'Stage 25-A records changed during this attempt');
    }
    if (extension) {
      assert.equal(bytesSha(await readFile(extension.parentLedger.path)),extension.parentLedger.sha256,'Parent ledger changed during the extension');
      const parentLockAfter = bytesSha(await readFile(extension.parentLock.path));
      assert.equal(parentLockAfter,parentLockBefore,'Original parent protection lock changed');
      proof.parentLedgerAndLockUnchanged = true;
    }
    if (ledger?.attempts?.some(a => a.id === proof.attemptId)) {
      Object.assign(ledger.attempts.find(a => a.id === proof.attemptId),{finishedAt:new Date().toISOString(),passed:proof.passed,safelyDrained:proof.safelyDrained});
      await saveLedger();
    }
  } catch(e) { lockedForReview = true; proof.passed = false; process.exitCode = 1; proof.cleanupError = String(e.message).slice(0,1000); }
  proof.finishedAt = new Date().toISOString(); proof.observedModelRequests = 'Native usage and persisted events only; supplier wire and internal retries unobserved, not zero.';
  proof.lockRetained = lockedForReview;
  await save(join(run,'result.json'),proof); await lock.close();
  if (!lockedForReview) await unlink(ledgerPath+'.lock');
  console.log(JSON.stringify({run,passed:proof.passed,failure:proof.failure,calls:proof.calls.length,safelyDrained:proof.safelyDrained,lockRetained:lockedForReview}));
}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
