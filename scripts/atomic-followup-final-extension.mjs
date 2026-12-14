// Explicit human-authorized supplement. Reading this file grants no quota and writes nothing.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile, realpath, lstat} from 'node:fs/promises';
import {isAbsolute, resolve, dirname, join} from 'node:path';

export const EXTENSION_LIMITS=Object.freeze({maxCalls:52,maxMs:3_600_000});
export const EXTENSION_TERMS=Object.freeze({additionalCallsPerSide:12,cumulativeMaxCalls:52,windowMs:3_600_000,windowStarts:'first-extension-native'});
// This supplement covers one reviewed question, not any unrelated affirmative answer.
// Authenticity of the archived user reply is established by the operator comparing the tool result;
// a local JSON file and this digest are integrity checks, not proof of human identity.
export const EXTENSION_APPROVAL_QUESTION_SHA256='3bab340edcc49b0f1ba7977e3ca1c9552b977c6b37c382be8ffd91b383de4dd1';
const sha=b=>createHash('sha256').update(b).digest('hex');
const absolute=p=>assert(typeof p==='string'&&isAbsolute(p)&&resolve(p)===p,'Extension paths must be canonical absolute paths');
const keys=['stage','role','sourceDigest','configRoot','registrationPath','registrationSha256','ledgerPath','manifestSha256','buildManifestSha256'];
const released=c=>!!c.endedAt&&['succeeded','failed','cancelled','interrupted'].includes(c.status)&&c.teardown==='confirmed';
async function artifact(ref,{allowAbsent=false}={}) {
  assert(ref);absolute(ref.path);
  if(ref.absent===true){assert(allowAbsent&&!ref.sha256,'Unexpected absent artifact');try{await lstat(ref.path);}catch(e){if(e.code==='ENOENT')return;throw e;}throw Error('Declared absent artifact exists');}
  assert(/^[a-f0-9]{64}$/.test(ref.sha256),'Artifact SHA-256 required');
  assert.equal(await realpath(ref.path),ref.path,'Artifact aliases are not stable identities');
  const bytes=await readFile(ref.path);assert.equal(sha(bytes),ref.sha256,'Frozen extension artifact changed: '+ref.path);return bytes;
}
const json=async ref=>JSON.parse(await artifact(ref));
function stopped(lock) {
  assert(Number.isInteger(lock.pid)&&lock.pid>0,'Ancestor lock lacks process identity');
  try{process.kill(lock.pid,0);}catch(e){if(e.code==='ESRCH')return;throw e;}
  throw Error('Ancestor lock process is still alive; do not adopt running work');
}
const records=bytes=>bytes.toString().split('\n').filter(Boolean).map(l=>JSON.parse(l));
const eventId=e=>e.invocationId??e.id;

// Only the two reviewed pre-native failures are admitted. Unknown native exits never qualify.
async function verifyException(proof,attempt,ledger,parentRegistration,parentManifest) {
  assert(proof&&proof.attemptId===attempt.id&&proof.ancestorLedgerPath===ledger.ledgerPath);
  const own=ledger.calls.filter(c=>c.attemptId===attempt.id), ids=own.map(c=>c.id);
  assert.equal(proof.result.path,attempt.evidencePath);assert.equal(proof.detail.path,join(attempt.run,'detail.json'));
  const result=await json(proof.result),detail=await json(proof.detail);
  assert.equal(result.sourceDigest,ledger.sourceDigest);assert.equal(result.run,attempt.run);assert.equal(result.caseId,attempt.caseId);
  assert.equal(result.safelyDrained,false);assert.deepEqual(result.calls.map(c=>c.id).sort(),[...ids].sort());
  assert(detail.invocations&&Array.isArray(detail.invocations));
  assert.equal(new Set(detail.invocations.map(i=>i.id)).size,detail.invocations.length,'Duplicate detail invocation');
  for(const call of own){const i=detail.invocations.find(i=>i.id===call.id);assert(i&&released({...i,endedAt:i.finishedAt}),'Real native exit is unknown');}
  const unstarted=detail.invocations.filter(i=>!ids.includes(i.id));assert(unstarted.length>0);
  assert(unstarted.every(i=>!ledger.calls.some(c=>c.id===i.id)),'A refused dispatch cannot also be a counted execution');
  assert.deepEqual([...proof.invocationIds].sort(),unstarted.map(i=>i.id).sort());
  assert(unstarted.every(i=>i.status==='failed'&&i.acceptance==='unknown'&&i.teardown==='unknown'),'Do not rewrite original unknown dispatches');
  if(proof.kind==='clock-refusal-v1') {
    assert.equal(own.length,0);assert(attempt.refusedAttempts?.length);
    assert.deepEqual(attempt.refusedAttempts.map(r=>r.invocationId).sort(),unstarted.map(i=>i.id).sort());
    assert(attempt.refusedAttempts.every(r=>r.nativeStarted===false&&r.reason==='Scenario time reserve exhausted'));
    assert(unstarted.every(i=>i.error==='Scenario time reserve exhausted'));
    if(Object.hasOwn(result,'rawEvents')||Object.hasOwn(result,'actualTools')){
      assert.deepEqual(result.rawEvents,[]);assert.deepEqual(result.actualTools,[]);assert(!proof.legacyMain);
    }else{
      // The original main driver did not serialize these arrays at all. Missing fields are
      // accepted only with its exact pre-native refusal structure and frozen source ordering.
      const legacy=proof.legacyMain;assert.equal(legacy?.kind,'legacy-main-pre-native-v1');
      assert.equal(ledger.role,'independent');assert.equal(attempt.caseId,'AF-01');assert.equal(unstarted.length,1);
      const id=unstarted[0].id;assert(!unstarted[0].nativeSessionId);assert.equal(result.automatedChecks,'failed');assert.equal(result.lockRetained,true);
      assert.equal(result.failure,'Validation admission refused');assert.deepEqual(result.budgetRefusals,[{id,error:'Scenario time reserve exhausted'}]);
      assert(detail.evidence.length===2&&detail.evidence.every(e=>e.invocationId===id&&['prepared','exposed'].includes(e.kind)));
      assert.equal(detail.evidence.filter(e=>e.kind==='prepared').length,1);assert.equal(detail.evidence.filter(e=>e.kind==='exposed'&&e.detail?.providerAcceptance===false).length,1);
      const mainPath='scripts/verify-atomic-followup-final.mjs',budgetPath='scripts/atomic-followup-final-budget.mjs';
      for(const[k,path]of [['driver',mainPath],['budget',budgetPath]]){assert.equal(legacy[k].path,join(parentRegistration.candidate,path));assert.equal(legacy[k].sha256,parentManifest.files[path]);}
      const main=(await artifact(legacy.driver)).toString(),budget=(await artifact(legacy.budget)).toString();
      const gate=main.indexOf('await budget.beforeInvocation(req)'),record=main.indexOf('proof.calls.push(',gate),launch=main.indexOf('await native.invoke(',gate);
      assert(gate>=0&&record>gate&&launch>record,'Legacy main must gate before recording and launching native work');
      const validate=budget.indexOf('validateFinalAdmission({ledger,scenario,attempt,now:clock()})',budget.indexOf('beforeInvocation:')),push=budget.indexOf('ledger.calls.push(call)',validate);
      assert(validate>=0&&push>validate&&budget.includes('nativeStarted:false'),'Legacy budget must reject before counted launch');
      assert.deepEqual(legacy.absent.map(r=>r.path),[join(attempt.run,'native-events.jsonl'),join(attempt.run,'tools.jsonl'),join(attempt.run,'input-'+id+'.json')]);
      for(const r of legacy.absent){assert.equal(r.absent,true);await artifact(r,{allowAbsent:true});}
    }
    return;
  }
  assert.equal(proof.kind,'project-return-guard-v1');assert.equal(ledger.role,'developer');
  assert.equal(attempt.caseId,'AF07-AF09-project-revision');assert.equal(own.length,2);assert.equal(unstarted.length,1);
  const refused=unstarted[0];assert.equal(refused.error,'No consultation substituted for native project work');
  assert(!attempt.refusedAttempts?.length,'D-H05 guard was before budget admission');
  assert.equal(proof.native.path,join(attempt.run,'native-events.jsonl'));assert.equal(proof.tools.path,join(attempt.run,'tools.jsonl'));
  const native=records(await artifact(proof.native)),tools=records(await artifact(proof.tools));
  assert(native.length&&tools.length);assert([...native,...tools].every(e=>ids.includes(eventId(e))),'Uncounted native/tool events exist');
  for(const id of ids){assert(native.some(e=>eventId(e)===id&&e.kind==='accepted'));assert(native.some(e=>eventId(e)===id&&e.kind==='process_exit'&&e.detail?.confirmed===true));}
  assert.deepEqual(result.rawEvents,native);
  const requestFacts=tools.filter(t=>t.phase==='request').map(({phase,...t})=>t);
  assert.deepEqual(result.actualTools.map(({result,...t})=>t),requestFacts,'Summary tools differ from raw request evidence');
  const guardPath='scripts/verify-atomic-followup-project-final.mjs';
  assert.equal(proof.guardSource.path,join(parentRegistration.candidate,guardPath));assert.equal(proof.guardSource.sha256,parentManifest.files[guardPath]);
  const code=(await artifact(proof.guardSource)).toString();
  const start=code.indexOf('const runtime={...native,async invoke(req) {');assert(start>=0);
  const body=code.slice(start),guard=body.indexOf("assert(req.projectWork||req.projectReview,'No consultation substituted for native project work')"),budget=body.indexOf('await budget.beforeInvocation(req)'),launch=body.indexOf('await native.invoke(');
  assert(guard>=0&&guard<budget&&budget<launch,'Frozen guard is not before admission and native launch');
}

export async function readFinalBudgetExtension({registration,registrationPath,claim,hostClaimPath,projectClaimPath,now}) {
  assert(!registration.revisionManifestPath,'Extension cannot also create a same-budget revision');
  absolute(registration.extensionManifestPath);assert.equal(await realpath(registration.extensionManifestPath),registration.extensionManifestPath);
  const bytes=await readFile(registration.extensionManifestPath),m=JSON.parse(bytes);
  assert.equal(m.kind,'explicit-budget-extension-v1');assert.equal(m.stage,'25-D');assert.equal(m.role,registration.role);
  assert(/^[a-z0-9][a-z0-9-]{0,79}$/.test(m.id));assert.equal(m.additionalCalls,12);assert.equal(m.maxCalls,52);assert.equal(m.windowMs,3_600_000);assert.equal(m.windowStarts,'first-extension-native');
  const approval=await json(m.approval?.source);
  assert.equal(approval.role,'user');assert.equal(approval.decision,'approved');assert.deepEqual(approval.terms,EXTENSION_TERMS);
  assert(typeof approval.text==='string'&&approval.text.trim());assert.equal(m.approval.exactText,approval.text);
  assert(/允许|同意|批准|确认|\b(?:approved|agree|yes|allow)\b/i.test(approval.text)&&
    !/不同意|不允许|不批准|暂不|拒绝|\b(?:no|denied|pending|not approved)\b/i.test(approval.text),'Approval must be an affirmative human answer, not a proposal');
  assert.deepEqual(m.approval.origin,approval.origin,'Approval source identity changed');assert(approval.origin);
  assert.equal(sha(approval.origin.questionText??''),EXTENSION_APPROVAL_QUESTION_SHA256,'Approval is not bound to the reviewed 12/52/60 question');
  if(approval.origin.kind==='request_user_input_async'){
    const o=approval.origin;assert(typeof o.questionItemId==='string'&&o.questionItemId.trim());assert(typeof o.questionText==='string'&&o.questionText.trim());assert.equal(o.answerText,approval.text);
    const id=JSON.parse(o.questionItemId);assert(Array.isArray(id)&&id.length===3&&id[0]==='request_user_input_async'&&typeof id[1]==='string'&&id[1].trim()&&Number.isInteger(id[2])&&id[2]>=0,'Malformed approval question reference');
  }else{assert.equal(approval.origin.kind,'user-message');for(const k of ['threadId','messageId'])assert(typeof approval.origin[k]==='string'&&approval.origin[k].trim());}
  for(const [k,v]of Object.entries({...claim,candidate:registration.candidate,manifestPath:registration.manifestPath,buildManifestPath:registration.buildManifestPath}))assert.deepEqual(m.child?.[k],v,'Extension child '+k+' changed');
  assert(Array.isArray(m.ancestors)&&m.ancestors.length>=1&&m.ancestors.length<=2,'Only original D and its one reviewed revision may be inherited');
  const inherited=[],ancestors=[],usedProofs=new Set();let originalStartedAt;
  for(const [index,ref]of m.ancestors.entries()){
    const ledger=await json(ref.ledger);absolute(ledger.ledgerPath);assert.equal(ref.ledger.path,ledger.ledgerPath);
    assert(!ancestors.some(a=>a.ledgerPath===ledger.ledgerPath)&&ledger.ledgerPath!==registration.ledgerPath,'Repeated or cyclic ancestor');
    assert(!ledger.extension,'An extension cannot be extended again');assert.equal(ledger.stage,'25-D');assert.equal(ledger.role,registration.role);assert.equal(ledger.configRoot,registration.configRoot);
    assert.equal(ledger.maxCalls,40);assert.equal(ledger.maxMs,5_400_000);
    const priorRegistration=await json({path:ledger.registrationPath,sha256:ledger.registrationSha256});
    const priorManifest=await json({path:priorRegistration.manifestPath,sha256:ledger.manifestSha256});
    await artifact({path:priorRegistration.buildManifestPath,sha256:ledger.buildManifestSha256});
    assert.equal(priorRegistration.sourceDigest,ledger.sourceDigest);assert.equal(priorManifest.identity,ledger.sourceDigest);
    let expectedHost=hostClaimPath,expectedProject=projectClaimPath;
    if(index===0){assert(!ledger.revision,'Root ancestor must be the original ledger');originalStartedAt=ledger.startedAt??null;}
    else{
      const first=ancestors[0],r=ledger.revision;assert.equal(r?.kind,'same-budget-revision-v1');
      assert.equal(r.parentLedgerPath,first.ledgerPath);assert.equal(r.parentLedgerSha256,m.ancestors[0].ledger.sha256);
      assert.equal(r.parentLockPath,m.ancestors[0].lock.path);assert.equal(r.parentLockSha256,m.ancestors[0].lock.sha256);
      assert.equal(r.originalStartedAt,first.startedAt??null);assert.equal(r.inheritedCalls,first.calls.length);
      const rm=await json({path:r.manifestPath,sha256:r.manifestSha256});assert.equal(rm.kind,r.kind);assert.equal(rm.role,registration.role);assert.equal(rm.additionalCalls,0);assert.equal(rm.additionalMs,0);
      assert.equal(rm.parent.ledgerPath,first.ledgerPath);assert.equal(rm.parent.ledgerSha256,m.ancestors[0].ledger.sha256);assert.equal(rm.child.ledgerPath,ledger.ledgerPath);
      const suffix=registration.role+'-successor-'+sha(first.ledgerPath)+'.json';expectedHost=join(dirname(hostClaimPath),suffix);expectedProject=join(dirname(projectClaimPath),suffix);
    }
    if(originalStartedAt!==null)assert.equal(ledger.startedAt,originalStartedAt,'Original stage clock changed');
    else originalStartedAt=ledger.startedAt??null;
    assert.equal(ref.hostClaim.path,expectedHost);assert.equal(ref.projectClaim.path,expectedProject);
    const host=await json(ref.hostClaim),project=await json(ref.projectClaim);assert.deepEqual(host,project,'Ancestor dual claims differ');
    for(const k of keys)assert.equal(host[k],ledger[k],'Ancestor claim identity differs');assert.deepEqual(host.revision,ledger.revision);
    assert.equal(ref.lock.path,ledger.ledgerPath+'.lock');const lockBytes=await artifact(ref.lock,{allowAbsent:true});
    if(lockBytes){const lock=JSON.parse(lockBytes);for(const k of keys)assert.equal(lock[k],ledger[k],'Ancestor lock differs');assert(ledger.attempts.some(a=>a.caseId===lock.caseId&&a.run===lock.run),'Lock is not bound to an ancestor attempt');stopped(lock);}
    assert(Array.isArray(ledger.calls)&&Array.isArray(ledger.attempts));assert(ledger.calls.every(released),'Ancestor real execution exit unknown');
    assert(ledger.attempts.every(a=>a.finishedAt),'Ancestor attempt has not stopped');
    for(const call of ledger.calls){assert(!inherited.includes(call.id),'Duplicate ancestor invocation');assert(ledger.attempts.some(a=>a.id===call.attemptId));inherited.push(call.id);}
    if(inherited.length){assert(Number.isFinite(Date.parse(originalStartedAt)));assert(ledger.calls.every(c=>Date.parse(c.startedAt)>=Date.parse(originalStartedAt)&&Date.parse(c.endedAt)>=Date.parse(c.startedAt)&&Date.parse(c.endedAt)<=now),'Invalid ancestor execution times');}
    else assert.equal(originalStartedAt,null,'Zero native executions cannot invent a stage clock');
    for(const attempt of ledger.attempts)if(!attempt.safelyDrained){
      assert(lockBytes,'Unsafe ancestor must retain its original lock');const proofs=(m.exceptions??[]).filter(p=>p.ancestorLedgerPath===ledger.ledgerPath&&p.attemptId===attempt.id);assert.equal(proofs.length,1,'Unsafe ancestor lacks exact reviewed pre-native proof');
      await verifyException(proofs[0],attempt,ledger,priorRegistration,priorManifest);usedProofs.add(proofs[0]);
    }
    ancestors.push(ledger);
  }
  assert.equal(usedProofs.size,(m.exceptions??[]).length,'Unrelated or duplicate exception evidence');
  if(ancestors.length===1){
    // A caller may not ignore an already claimed repair child to discard its calls.
    const suffix=registration.role+'-successor-'+sha(ancestors[0].ledgerPath)+'.json';
    for(const p of [join(dirname(hostClaimPath),suffix),join(dirname(projectClaimPath),suffix)])await artifact({path:p,absent:true},{allowAbsent:true});
  }
  assert(inherited.length<=40);assert.equal(m.usedCalls,inherited.length,'Inherited calls must be actual unique records');assert.equal(m.originalStartedAt,originalStartedAt);
  if(inherited.length)assert(Number.isFinite(Date.parse(originalStartedAt)));else assert.equal(originalStartedAt,null);
  assert.equal(m.originalMaxMs,5_400_000);assert(Number.isFinite(now));
  const record={kind:m.kind,id:m.id,manifestPath:registration.extensionManifestPath,manifestSha256:sha(bytes),approval:m.approval,
    ancestors:m.ancestors,originalLedgerPath:ancestors[0].ledgerPath,originalStartedAt,originalMaxMs:5_400_000,inheritedCalls:inherited.length,maxCalls:52,windowMs:3_600_000};
  const suffix=registration.role+'-extension-'+sha(ancestors[0].ledgerPath)+'.json';
  return {record,parentInvocationIds:inherited,hostChildClaimPath:join(dirname(hostClaimPath),suffix),projectChildClaimPath:join(dirname(projectClaimPath),suffix)};
}
