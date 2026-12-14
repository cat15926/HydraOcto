// One acceptance-harness repair inside an already approved supplement. No extra quota or time.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,realpath,lstat} from 'node:fs/promises';
import {dirname,join,resolve,isAbsolute} from 'node:path';
import {readFinalBudgetExtension} from './atomic-followup-final-extension.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const keys=['stage','role','sourceDigest','configRoot','registrationPath','registrationSha256','ledgerPath','manifestSha256','buildManifestSha256'];
async function artifact(r,absent=false){
  assert(r&&isAbsolute(r.path)&&resolve(r.path)===r.path);
  if(r.absent===true){assert(absent&&!r.sha256);try{await lstat(r.path);}catch(e){if(e.code==='ENOENT')return;throw e;}throw Error('Declared absent repair artifact exists');}
  assert(/^[a-f0-9]{64}$/.test(r.sha256));assert.equal(await realpath(r.path),r.path);const b=await readFile(r.path);assert.equal(sha(b),r.sha256,'Repair ancestor artifact changed');return b;
}
const json=async r=>JSON.parse(await artifact(r));
export async function readFinalSupplementRevision({registration,claim,hostClaimPath,projectClaimPath,now}){
  assert(!registration.revisionManifestPath&&!registration.extensionManifestPath);
  assert.equal(await realpath(registration.supplementRevisionManifestPath),registration.supplementRevisionManifestPath);
  const bytes=await readFile(registration.supplementRevisionManifestPath),m=JSON.parse(bytes);
  assert.equal(m.kind,'same-extension-repair-v1');assert.equal(m.stage,'25-D');assert.equal(m.role,registration.role);
  assert.equal(m.reason,'acceptance-harness-contract-fix');assert(/^[a-z0-9][a-z0-9-]{0,79}$/.test(m.id));
  assert.equal(m.additionalCalls,0);assert.equal(m.additionalMs,0);assert.equal(m.maxCalls,52);assert.equal(m.windowMs,3600000);
  for(const[k,v]of Object.entries({...claim,candidate:registration.candidate,manifestPath:registration.manifestPath,buildManifestPath:registration.buildManifestPath}))assert.deepEqual(m.child?.[k],v,'Repair child '+k+' differs');
  const p=await json(m.parent.ledger);assert.equal(p.ledgerPath,m.parent.ledger.path);assert.notEqual(p.ledgerPath,registration.ledgerPath);
  assert(p.extension&&!p.supplementRevision&&!p.revision,'Only the original supplement may be repaired once');
  assert.equal(p.stage,'25-D');assert.equal(p.role,registration.role);assert.equal(p.configRoot,registration.configRoot);assert.equal(p.maxCalls,52);assert.equal(p.maxMs,3600000);
  const parentRegistration=await json({path:p.registrationPath,sha256:p.registrationSha256});
  for(const key of ['identities','hostClaudeBinary','vmConfigPath','vmConfigSha256','cases'])assert.deepEqual(registration[key],parentRegistration[key],'Harness repair cannot change registered '+key);
  assert.notEqual(registration.sourceDigest,p.sourceDigest,'Freeze the repaired harness separately');
  const parentClaim=Object.fromEntries(keys.map(k=>[k,p[k]]));
  const old=await readFinalBudgetExtension({registration:parentRegistration,registrationPath:p.registrationPath,claim:parentClaim,hostClaimPath,projectClaimPath,now});
  assert.deepEqual(p.extension,old.record,'Original approval/ancestry must remain intact');
  assert.equal(m.parent.hostClaim.path,old.hostChildClaimPath);assert.equal(m.parent.projectClaim.path,old.projectChildClaimPath);
  const host=await json(m.parent.hostClaim),project=await json(m.parent.projectClaim);assert.deepEqual(host,project);
  assert.deepEqual(host,{...parentClaim,extension:p.extension},'Original supplement dual claim changed');
  assert.equal(m.parent.lock.path,p.ledgerPath+'.lock');const lockBytes=await artifact(m.parent.lock,true);
  if(lockBytes){const lock=JSON.parse(lockBytes);for(const k of keys)assert.equal(lock[k],p[k]);assert(Number.isInteger(lock.pid)&&lock.pid>0);let stopped=false;try{process.kill(lock.pid,0);}catch(e){if(e.code!=='ESRCH')throw e;stopped=true;}assert(stopped,'Parent supplement process is alive');}
  assert(Array.isArray(p.calls)&&Array.isArray(p.attempts));assert(p.calls.every(c=>c.endedAt&&['succeeded','failed','cancelled','interrupted'].includes(c.status)&&c.teardown==='confirmed'),'Parent native exit unknown');
  assert(p.attempts.every(a=>a.finishedAt&&a.safelyDrained),'Parent supplement has unsettled work');
  const ids=[...old.parentInvocationIds,...p.calls.map(c=>c.id)];assert.equal(new Set(ids).size,ids.length);assert(ids.length<=52);assert.equal(m.usedCalls,ids.length);
  assert.equal(p.startedAt??null,p.extension.originalStartedAt);assert.equal(m.originalStartedAt,p.startedAt??null);
  assert(p.calls.length&&Number.isFinite(Date.parse(p.windowStartedAt)));assert.equal(m.windowStartedAt,p.windowStartedAt);
  assert(now<Date.parse(p.windowStartedAt)+3600000,'Original supplement window expired; repair adds no time');
  const parentSource=await json({path:parentRegistration.manifestPath,sha256:p.manifestSha256}),parentBuild=await json({path:parentRegistration.buildManifestPath,sha256:p.buildManifestSha256});
  const newSource=await json({path:registration.manifestPath,sha256:claim.manifestSha256}),newBuild=await json({path:registration.buildManifestPath,sha256:claim.buildManifestSha256});
  const protectedFiles=m=>Object.fromEntries(Object.entries(m.files).filter(([path])=>/^(server|shared|web)\//.test(path)).sort(([a],[b])=>a.localeCompare(b)));
  const protectedOld=protectedFiles(parentSource);assert(Object.keys(protectedOld).length,'No frozen product sources');assert.deepEqual(protectedFiles(newSource),protectedOld,'Harness repair cannot change product sources');
  assert.deepEqual(newBuild.files,parentBuild.files,'Harness repair cannot change executed build bytes');
  for(const[path,hash]of Object.entries({...protectedOld,...parentBuild.files}))assert.equal(sha(await readFile(join(parentRegistration.candidate,path))),hash,'Frozen parent product bytes changed');
  const record={kind:m.kind,id:m.id,manifestPath:registration.supplementRevisionManifestPath,manifestSha256:sha(bytes),parent:m.parent,inheritedCalls:ids.length,originalStartedAt:m.originalStartedAt,windowStartedAt:p.windowStartedAt,windowMs:3600000,maxCalls:52,originalExtensionLedgerPath:p.ledgerPath};
  const suffix=registration.role+'-supplement-repair-'+sha(p.ledgerPath)+'.json';
  return {record,extensionRecord:p.extension,parentInvocationIds:ids,hostChildClaimPath:join(dirname(hostClaimPath),suffix),projectChildClaimPath:join(dirname(projectClaimPath),suffix)};
}
