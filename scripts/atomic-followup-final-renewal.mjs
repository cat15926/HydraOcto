// The one 2026-11-27 human-approved D-R02 renewal. This reader never mutates history or claims.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,realpath,lstat} from 'node:fs/promises';
import {dirname,join,isAbsolute,resolve} from 'node:path';
import {readFinalBudgetExtension} from './atomic-followup-final-extension.mjs';

export const RENEWAL_TERMS=Object.freeze({developer:{additionalCalls:6,cumulativeMaxCalls:58},independent:{additionalCalls:14,cumulativeMaxCalls:66},windowMs:5_400_000,windowStarts:'first-renewal-native'});
export const RENEWAL_LIMITS=Object.freeze({developer:Object.freeze({maxCalls:58,maxMs:5_400_000}),independent:Object.freeze({maxCalls:66,maxMs:5_400_000})});
export const RENEWAL_APPROVAL_QUESTION_SHA256='3744e242af45faf43abbb74c73ea4541bc2f5115a438a0a8bb8d0b58a4eefd39';
export const RENEWAL_APPROVAL_QUESTION_ID='["request_user_input_async","call_e28a15c0a4414ece8969aacf6bf6df56",0]';
export const RENEWAL_APPROVAL_ANSWER='允许按上述上限完成补验';
export const RENEWAL_PRODUCT=Object.freeze({source:'0da3175b7f02693095e8b9f70c36163dea4a5c08ceb83c796e7edd15c6db1389',build:'c4574b8584e8692db933f2e7c77c70543f1be023542cccd5d496357b859c090c'});
const sha=b=>createHash('sha256').update(b).digest('hex');
const keys=['stage','role','sourceDigest','configRoot','registrationPath','registrationSha256','ledgerPath','manifestSha256','buildManifestSha256'];
const fixed={developer:{inherited:15,ancestors:12,parent:3},independent:{inherited:17,ancestors:13,parent:4}};
const absolute=p=>assert(typeof p==='string'&&isAbsolute(p)&&resolve(p)===p,'Renewal paths must be canonical absolute paths');
const released=c=>!!c.endedAt&&['succeeded','failed','cancelled','interrupted'].includes(c.status)&&c.teardown==='confirmed';
async function artifact(r,allowAbsent=false){
  assert(r);absolute(r.path);
  if(r.absent===true){assert(allowAbsent&&!r.sha256);try{await lstat(r.path);}catch(e){if(e.code==='ENOENT')return;throw e;}throw Error('Declared absent renewal artifact exists');}
  assert(/^[a-f0-9]{64}$/.test(r.sha256));assert.equal(await realpath(r.path),r.path);
  const bytes=await readFile(r.path);assert.equal(sha(bytes),r.sha256,'Renewal artifact changed: '+r.path);return bytes;
}
const json=async r=>JSON.parse(await artifact(r));
const absent=path=>artifact({path,absent:true},true);
async function observed(path){absolute(path);assert.equal(await realpath(path),path);const bytes=await readFile(path);return {bytes,ref:{path,sha256:sha(bytes)}};}
const sorted=o=>Object.fromEntries(Object.entries(o).sort(([a],[b])=>a.localeCompare(b)));
const protectedFiles=m=>sorted(Object.fromEntries(Object.entries(m.files??{}).filter(([p])=>/^(server|shared|web)\//.test(p))));

export function renewalClaimPaths({role,originalLedgerPath,hostClaimPath,projectClaimPath}){
  const suffix=role+'-renewal-'+sha(originalLedgerPath)+'.json';
  return {hostChildClaimPath:join(dirname(hostClaimPath),suffix),projectChildClaimPath:join(dirname(projectClaimPath),suffix)};
}
export async function assertNoRenewalSuccessor(input){
  for(const p of Object.values(renewalClaimPaths(input)))try{await lstat(p);throw Error('This D budget has a renewal successor; do not resume its old window');}catch(e){if(e.code!=='ENOENT')throw e;}
}

async function validateCases(registration,parent,m,now){
  const waitIds=new Set(['AF-06-signal-success','AF-06-signal-failure','AF-06-timeout','AF-14-cancel']);
  const blindIds=new Set(['AF-16-solo','AF-16-peer']),blindFields=new Set(['prompts','expected','expectedTruth','boundary']);
  assert.equal(registration.cases.length,parent.cases.length,'Renewal cannot add or remove cases');
  assert.deepEqual(registration.cases.map(c=>c.id),parent.cases.map(c=>c.id),'Renewal case order/identity differs');
  let commonDeadline;
  const registeredAt=Date.parse(registration.registeredAt);assert(Number.isFinite(registeredAt)&&registeredAt<=now,'Freeze renewal registration time');
  for(const [i,current]of registration.cases.entries()){
    const prior=parent.cases[i];
    if(waitIds.has(current.id)){
      assert(['signal-success','signal-failure','timeout','cancel'].includes(prior.kind));
      const deadline=Date.parse(current.deadline);assert(Number.isFinite(deadline)&&deadline>=registeredAt+7_200_000,'Renewal wait deadline needs the full window and preparation margin');
      commonDeadline??=current.deadline;assert.equal(current.deadline,commonDeadline,'Freeze one replacement wait deadline');
      const expected={...prior,deadline:current.deadline,prompts:prior.prompts.map(p=>p.split(prior.deadline).join(current.deadline))};
      assert(prior.prompts.some(p=>p.includes(prior.deadline)),'Old wait text must name its exact deadline');
      assert.deepEqual(current,expected,'Only the exact prior wait deadline may be refreshed');
    }else if(registration.role==='independent'&&blindIds.has(current.id)){
      const stable=c=>Object.fromEntries(Object.entries(c).filter(([k])=>!blindFields.has(k)));
      assert.deepEqual(stable(current),stable(prior),'Blind slot policy, kind, ceilings and identities cannot change');
      assert.notDeepEqual(current.prompts,prior.prompts,'Previously disclosed blind question must be replaced');
    }else assert.deepEqual(current,prior,'Renewal cannot change scenario semantics');
  }
  if(registration.role==='independent'){
    const blind=await json(m.blindPreregistration);
    assert.equal(blind.stage,'25-D');assert.equal(blind.role,'independent');assert.equal(blind.author,'GPT-6.1 Terra');
    assert.equal(blind.sourceDigest,registration.sourceDigest);assert.equal(blind.candidate,registration.candidate);
    assert(Number.isFinite(Date.parse(blind.registeredAt))&&Date.parse(blind.registeredAt)<=registeredAt);
    const expected=registration.cases.filter(c=>blindIds.has(c.id));assert.equal(expected.length,2);assert.deepEqual(blind.cases,expected,'Freeze both independent blind prompts and oracles');
  }else assert.equal(m.blindPreregistration,undefined);
  assert.equal(registration.cases.reduce((n,c)=>n+c.maxCalls,0),RENEWAL_LIMITS[registration.role].maxCalls-fixed[registration.role].inherited,'Reserve the complete approved matrix');
  return commonDeadline;
}

async function parentExecutionProofs(parent,now){
  const proofs=[];
  for(const attempt of parent.attempts){
    assert.equal(attempt.evidencePath,join(attempt.run,'result.json'));
    const resultFile=await observed(attempt.evidencePath),detailFile=await observed(join(attempt.run,'detail.json')),nativeFile=await observed(join(attempt.run,'native-events.jsonl'));
    const result=JSON.parse(resultFile.bytes),detail=JSON.parse(detailFile.bytes),native=nativeFile.bytes.toString().split('\n').filter(Boolean).map(JSON.parse);
    const own=parent.calls.filter(c=>c.attemptId===attempt.id),ids=own.map(c=>c.id).sort();assert(ids.length);
    assert.equal(result.sourceDigest,parent.sourceDigest);assert.equal(result.run,attempt.run);assert.equal(result.caseId,attempt.caseId);assert.equal(result.safelyDrained,true);
    assert.deepEqual(result.calls.map(c=>c.id).sort(),ids);assert.deepEqual(detail.invocations.map(c=>c.id).sort(),ids,'Unexpected parent dispatch needs explicit review');
    assert(native.every(e=>ids.includes(e.invocationId??e.id)),'Uncounted parent native event');
    for(const call of own){
      const i=detail.invocations.find(i=>i.id===call.id);assert(released({...i,endedAt:i.finishedAt}),'Parent detail native exit unknown');
      assert.equal(i.status,call.status);assert.equal(i.acceptance,call.acceptance);assert.equal(call.acceptance,'accepted');
      assert(native.some(e=>(e.invocationId??e.id)===call.id&&e.kind==='accepted'),'Parent raw native acceptance missing');
      assert(native.some(e=>(e.invocationId??e.id)===call.id&&e.kind==='process_exit'&&e.detail?.confirmed===true),'Parent raw process exit missing');
      assert(Date.parse(call.startedAt)>=Date.parse(parent.windowStartedAt)&&Date.parse(call.endedAt)>=Date.parse(call.startedAt)&&Date.parse(call.endedAt)<=now,'Invalid parent execution times');
    }
    proofs.push({attemptId:attempt.id,result:resultFile.ref,detail:detailFile.ref,native:nativeFile.ref});
  }
  return proofs;
}

export async function readFinalBudgetRenewal({registration,registrationPath,claim,hostClaimPath,projectClaimPath,now,fixtureProductApproval}){
  assert(!registration.revisionManifestPath&&!registration.extensionManifestPath&&!registration.supplementRevisionManifestPath);
  absolute(registration.renewalManifestPath);assert.equal(await realpath(registration.renewalManifestPath),registration.renewalManifestPath);
  const bytes=await readFile(registration.renewalManifestPath),m=JSON.parse(bytes),role=registration.role,limits=RENEWAL_LIMITS[role];assert(limits);
  assert.equal(m.kind,'explicit-budget-renewal-v1');assert.equal(m.stage,'25-D');assert.equal(m.role,role);assert.equal(m.reason,'project-gateway-tool-diagnostics-fix');
  assert(/^[a-z0-9][a-z0-9-]{0,79}$/.test(m.id));assert.equal(m.additionalCalls,RENEWAL_TERMS[role].additionalCalls);assert.equal(m.maxCalls,limits.maxCalls);assert.equal(m.windowMs,limits.maxMs);assert.equal(m.windowStarts,RENEWAL_TERMS.windowStarts);
  const approval=await json(m.approval?.source);
  assert.equal(approval.role,'user');assert.equal(approval.decision,'approved');assert.deepEqual(approval.terms,RENEWAL_TERMS);
  assert.equal(approval.text,RENEWAL_APPROVAL_ANSWER);assert.equal(m.approval.exactText,approval.text);assert.deepEqual(m.approval.origin,approval.origin);
  assert.equal(approval.origin?.kind,'request_user_input_async');assert.equal(approval.origin.questionItemId,RENEWAL_APPROVAL_QUESTION_ID);
  assert.equal(sha(approval.origin.questionText),RENEWAL_APPROVAL_QUESTION_SHA256);assert.equal(approval.origin.answerText,RENEWAL_APPROVAL_ANSWER);
  for(const[k,v]of Object.entries({...claim,candidate:registration.candidate,manifestPath:registration.manifestPath,buildManifestPath:registration.buildManifestPath}))assert.deepEqual(m.child?.[k],v,'Renewal child '+k+' changed');
  const p=await json(m.parent?.ledger);assert.equal(p.ledgerPath,m.parent.ledger.path);assert.notEqual(p.ledgerPath,registration.ledgerPath);
  assert(p.extension&&!p.revision&&!p.supplementRevision&&!p.renewal,'Only the original 52/60 supplement may be renewed once');
  assert.equal(p.stage,'25-D');assert.equal(p.role,role);assert.equal(p.configRoot,registration.configRoot);assert.equal(p.maxCalls,52);assert.equal(p.maxMs,3_600_000);
  const parentRegistration=await json({path:p.registrationPath,sha256:p.registrationSha256});
  for(const key of ['identities','hostClaudeBinary','vmConfigPath','vmConfigSha256'])assert.deepEqual(registration[key],parentRegistration[key],'Renewal cannot change '+key);
  const parentClaim=Object.fromEntries(keys.map(k=>[k,p[k]]));
  const old=await readFinalBudgetExtension({registration:parentRegistration,registrationPath:p.registrationPath,claim:parentClaim,hostClaimPath,projectClaimPath,now});
  assert.deepEqual(p.extension,old.record,'Original approval and complete ancestry must remain intact');
  assert.equal(m.parent.hostClaim.path,old.hostChildClaimPath);assert.equal(m.parent.projectClaim.path,old.projectChildClaimPath);
  const host=await json(m.parent.hostClaim),project=await json(m.parent.projectClaim);assert.deepEqual(host,project);assert.deepEqual(host,{...parentClaim,extension:p.extension});
  const repairSuffix=role+'-supplement-repair-'+sha(p.ledgerPath)+'.json';
  await absent(join(dirname(hostClaimPath),repairSuffix));await absent(join(dirname(projectClaimPath),repairSuffix));
  assert.equal(m.parent.lock.path,p.ledgerPath+'.lock');const lockBytes=await artifact(m.parent.lock,true);
  if(lockBytes){const lock=JSON.parse(lockBytes);for(const k of keys)assert.equal(lock[k],p[k]);assert(p.attempts.some(a=>a.caseId===lock.caseId&&a.run===lock.run));assert(Number.isInteger(lock.pid)&&lock.pid>0);let stopped=false;try{process.kill(lock.pid,0);}catch(e){if(e.code!=='ESRCH')throw e;stopped=true;}assert(stopped,'Parent supplement process is alive');}
  assert(Array.isArray(p.calls)&&Array.isArray(p.attempts));assert(p.calls.every(released),'Parent native exit unknown');assert(p.attempts.every(a=>a.finishedAt&&a.safelyDrained&&!a.lockRetained),'Parent supplement has unsettled work');
  assert.equal(old.parentInvocationIds.length,fixed[role].ancestors);assert.equal(p.calls.length,fixed[role].parent);
  const ids=[...old.parentInvocationIds,...p.calls.map(c=>c.id)];assert.equal(new Set(ids).size,ids.length);assert.equal(ids.length,fixed[role].inherited);assert.equal(m.usedCalls,ids.length);
  assert(p.calls.every(c=>p.attempts.some(a=>a.id===c.attemptId)));assert.equal(p.startedAt??null,p.extension.originalStartedAt);assert.equal(m.originalStartedAt,p.startedAt??null);
  assert(Number.isFinite(Date.parse(p.windowStartedAt)));assert.equal(m.parentWindowStartedAt,p.windowStartedAt);
  const executionProofs=await parentExecutionProofs(p,now),waitDeadline=await validateCases(registration,parentRegistration,m,now);
  // Tests may supply different synthetic product digests only through openFinalBudget's
  // fake-clock + private fixture-claim-root seam. Live CLI flags expose no such override.
  const approved=fixtureProductApproval??RENEWAL_PRODUCT;
  assert.equal(m.approvedProduct?.source.sha256,approved.source);assert.equal(m.approvedProduct?.build.sha256,approved.build);
  const approvedSource=await json(m.approvedProduct.source),approvedBuild=await json(m.approvedProduct.build);
  const newSource=await json({path:registration.manifestPath,sha256:claim.manifestSha256}),newBuild=await json({path:registration.buildManifestPath,sha256:claim.buildManifestSha256});
  const expectedProduct=protectedFiles(approvedSource);assert(Object.keys(expectedProduct).length);assert.deepEqual(protectedFiles(newSource),expectedProduct,'Renewal product must be the reviewed D-R02 product');
  assert.equal(approvedBuild.candidate,approvedSource.candidate);assert.equal(approvedBuild.sourceDigest,approvedSource.identity);
  assert.deepEqual(newBuild.files,approvedBuild.files,'Renewal must preserve the approved executed build');
  for(const[file,digest]of Object.entries({...expectedProduct,...approvedBuild.files}))assert.equal(sha(await readFile(join(approvedSource.candidate,file))),digest,'Approved product bytes changed');
  const record={kind:m.kind,id:m.id,role,manifestPath:registration.renewalManifestPath,manifestSha256:sha(bytes),approval:m.approval,parent:m.parent,
    inheritedCalls:ids.length,originalStartedAt:m.originalStartedAt,parentWindowStartedAt:p.windowStartedAt,parentExtension:p.extension,
    originalLedgerPath:p.extension.originalLedgerPath,approvedProduct:m.approvedProduct,parentExecutionProofs:executionProofs,
    ...(m.blindPreregistration&&{blindPreregistration:m.blindPreregistration}),...(waitDeadline&&{waitDeadline}),maxCalls:limits.maxCalls,windowMs:limits.maxMs,windowStarts:m.windowStarts};
  return {record,limits,parentInvocationIds:ids,...renewalClaimPaths({role,originalLedgerPath:record.originalLedgerPath,hostClaimPath,projectClaimPath})};
}
