// A single reviewed repair of a 25-D validation harness, inheriting its original budget.
// This module only reads parent evidence. It never rewrites or releases a parent claim/lock.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {dirname, isAbsolute, join, resolve} from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const path = p => assert(typeof p==='string'&&isAbsolute(p)&&resolve(p)===p,'Revision paths must be canonical absolute paths');
const digest = h => assert(typeof h==='string'&&/^[a-f0-9]{64}$/.test(h),'Expected frozen SHA-256');
const identityKeys=['stage','role','sourceDigest','configRoot','registrationPath','registrationSha256','ledgerPath','manifestSha256','buildManifestSha256'];

export async function readFinalBudgetRevision({registration,registrationPath,claim,hostClaimPath,projectClaimPath,now}) {
  path(registration.revisionManifestPath);
  const bytes=await readFile(registration.revisionManifestPath),manifest=JSON.parse(bytes);
  assert.equal(manifest.kind,'same-budget-revision-v1');assert.equal(manifest.stage,'25-D');assert.equal(manifest.role,registration.role);
  assert.equal(manifest.reason,'pre-native-scenario-clock-fix');
  assert.equal(manifest.additionalCalls,0);assert.equal(manifest.additionalMs,0);
  assert.equal(manifest.maxCalls,40);assert.equal(manifest.maxMs,5_400_000);
  assert(/^[a-z0-9][a-z0-9-]{0,79}$/.test(manifest.id),'Explicit revision identifier required');
  for(const [key,value] of Object.entries({candidate:registration.candidate,sourceDigest:registration.sourceDigest,
    configRoot:registration.configRoot,registrationPath,ledgerPath:registration.ledgerPath}))assert.equal(manifest.child?.[key],value,'Revision child '+key+' differs');
  const ref=manifest.parent;assert(ref);path(ref.ledgerPath);path(ref.lockPath);digest(ref.ledgerSha256);digest(ref.lockSha256);
  assert.equal(ref.lockPath,ref.ledgerPath+'.lock');assert.notEqual(ref.ledgerPath,registration.ledgerPath,'Revision cannot overwrite its parent');
  const parentBytes=await readFile(ref.ledgerPath);assert.equal(hash(parentBytes),ref.ledgerSha256,'Frozen parent ledger changed');
  const parent=JSON.parse(parentBytes);
  // Deliberately bounded to one repair revision. A child cannot become its own ancestor, and a
  // later defect needs a separately reviewed mechanism rather than an unbounded revision chain.
  assert(!parent.revision,'Only one same-budget repair revision is supported; no chained or cyclic revisions');
  assert.equal(parent.stage,'25-D');assert.equal(parent.role,registration.role);assert.equal(parent.configRoot,registration.configRoot);
  assert.equal(parent.ledgerPath,ref.ledgerPath);assert.notEqual(parent.sourceDigest,registration.sourceDigest,'Freeze the repaired candidate separately');
  assert.equal(parent.maxCalls,40);assert.equal(parent.maxMs,5_400_000);
  assert(Array.isArray(parent.calls)&&Array.isArray(parent.attempts));assert(parent.calls.length<=40);
  const ids=parent.calls.map(c=>c.id);assert.equal(new Set(ids).size,ids.length);
  assert(parent.calls.every(c=>c.endedAt&&['succeeded','failed','cancelled','interrupted'].includes(c.status)&&c.teardown==='confirmed'),
    'Every actually launched parent execution needs a terminal state and confirmed exit');
  const originalStartedAt=parent.startedAt??null;
  assert.equal(manifest.originalStartedAt,originalStartedAt,'Do not reset the first native stage clock');
  assert.equal(manifest.usedCalls,parent.calls.length,'Do not discard prior calls');
  if(parent.calls.length){assert(Number.isFinite(Date.parse(originalStartedAt)));assert(now<Date.parse(originalStartedAt)+5_400_000,'Original stage time has expired; revision adds no time');}
  else assert.equal(originalStartedAt,null,'A zero-call parent must not have an invented native clock');
  assert(parent.attempts.every(a=>a.finishedAt),'Unfinished parent attempt cannot be adopted');
  const unsafe=parent.attempts.filter(a=>!a.safelyDrained);assert(unsafe.length>0,'This repair only covers explicitly proven pre-native refusals');
  const refused=[];
  for(const attempt of unsafe){
    assert(!parent.calls.some(c=>c.attemptId===attempt.id),'An unsettled parent attempt launched native work');
    assert(Array.isArray(attempt.refusedAttempts)&&attempt.refusedAttempts.length>0,'No proof the refused execution stayed before native launch');
    for(const refusal of attempt.refusedAttempts){
      assert.equal(refusal.nativeStarted,false);assert.equal(refusal.reason,'Scenario time reserve exhausted','Not the reviewed clock refusal');
      assert(!ids.includes(refusal.invocationId));refused.push(refusal.invocationId);
    }
  }
  assert.deepEqual([...(manifest.refusedInvocationIds??[])].sort(),refused.sort(),'Bind every refused parent invocation');
  const lockBytes=await readFile(ref.lockPath);assert.equal(hash(lockBytes),ref.lockSha256,'Original parent protection lock changed');
  const lock=JSON.parse(lockBytes),host=JSON.parse(await readFile(hostClaimPath)),project=JSON.parse(await readFile(projectClaimPath));
  assert.deepEqual(host,project,'Original host and project claims disagree');
  for(const key of identityKeys){assert.equal(host[key],parent[key],'Original claim '+key+' differs');assert.equal(lock[key],parent[key],'Original lock '+key+' differs');}
  assert(unsafe.some(a=>a.caseId===lock.caseId&&a.run===lock.run),'Lock must belong to the original refused attempt');
  const record={kind:manifest.kind,id:manifest.id,manifestPath:registration.revisionManifestPath,manifestSha256:hash(bytes),
    parentLedgerPath:ref.ledgerPath,parentLedgerSha256:ref.ledgerSha256,parentLockPath:ref.lockPath,parentLockSha256:ref.lockSha256,
    inheritedCalls:parent.calls.length,originalStartedAt,refusedInvocationIds:refused};
  // Key by the original ledger PATH, not its mutable bytes: changing a revision ID or parent hash
  // cannot fork a second child budget. Both original anchors remain untouched.
  const suffix=registration.role+'-successor-'+hash(ref.ledgerPath)+'.json';
  return {record,parentInvocationIds:ids,hostChildClaimPath:join(dirname(hostClaimPath),suffix),projectChildClaimPath:join(dirname(projectClaimPath),suffix)};
}
