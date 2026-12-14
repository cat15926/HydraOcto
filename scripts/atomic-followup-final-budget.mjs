// Shared, durable 25-D budget. Importing this module does not load credentials or start a carrier.
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, readFile, realpath, rename, unlink, writeFile,readdir,lstat} from 'node:fs/promises';
import {dirname, join, resolve, relative, isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {platform} from 'node:os';
import {readFinalBudgetRevision} from './atomic-followup-final-revision.mjs';
import {readFinalBudgetExtension,EXTENSION_LIMITS} from './atomic-followup-final-extension.mjs';
import {readFinalSupplementRevision} from './atomic-followup-final-supplement-revision.mjs';
import {readFinalBudgetRenewal,RENEWAL_LIMITS,assertNoRenewalSuccessor} from './atomic-followup-final-renewal.mjs';

const hash = b => createHash('sha256').update(b).digest('hex');
export const FINAL_LIMITS = Object.freeze({maxCalls:40,maxMs:90*60_000});
export const FINAL_SETUP_MAX_MS = 300_000;
export const finalCallCount = ledger => (ledger.renewal?.inheritedCalls ?? ledger.supplementRevision?.inheritedCalls ?? ledger.extension?.inheritedCalls ?? ledger.revision?.inheritedCalls ?? 0) + ledger.calls.length;
const limitsFor=ledger=>ledger.renewal ? RENEWAL_LIMITS[ledger.role] : ledger.extension ? EXTENSION_LIMITS : FINAL_LIMITS;
const windowStart=ledger=>ledger.renewal||ledger.extension ? ledger.windowStartedAt : ledger.startedAt;
const windowEnd=ledger=>windowStart(ledger) ? Date.parse(windowStart(ledger))+limitsFor(ledger).maxMs : undefined;
export const terminal = i => ['succeeded','failed','cancelled','interrupted'].includes(i.status);
export const released = i => terminal(i) && i.teardown === 'confirmed';
const safeText = (v,label) => assert(typeof v === 'string' && v.trim(),label+' must be explicit');
const absolute = (p,label) => assert(typeof p === 'string' && isAbsolute(p) && resolve(p) === p,label+' must be canonical absolute path');

export function validateFinalRegistration(r,{role,sourceDigest,candidate,ledgerPath,renewal}) {
  assert.equal(r.stage,'25-D'); assert.equal(r.role,role); assert(['developer','independent'].includes(role));
  assert(/^[a-f0-9]{64}$/.test(sourceDigest)); assert.equal(r.sourceDigest,sourceDigest);
  assert.equal(r.candidate,candidate); assert.equal(r.ledgerPath,ledgerPath);
  for(const k of ['candidate','configRoot','ledgerPath','manifestPath','buildManifestPath']) absolute(r[k],k);
  assert.notEqual(r.candidate,r.configRoot,'Never run the production source/build');
  const limits=r.renewalManifestPath ? renewal?.limits : r.extensionManifestPath||r.supplementRevisionManifestPath ? EXTENSION_LIMITS : FINAL_LIMITS;
  if(r.renewalManifestPath){absolute(r.renewalManifestPath,'renewalManifestPath');assert(renewal,'Read and validate the exact renewal approval before using renewed limits');assert.equal(renewal.record.role,role);assert.equal(renewal.record.manifestPath,r.renewalManifestPath);assert(!r.revisionManifestPath&&!r.extensionManifestPath&&!r.supplementRevisionManifestPath);}
  if(r.extensionManifestPath){absolute(r.extensionManifestPath,'extensionManifestPath');assert(!r.revisionManifestPath);}
  if(r.supplementRevisionManifestPath){absolute(r.supplementRevisionManifestPath,'supplementRevisionManifestPath');assert(!r.revisionManifestPath&&!r.extensionManifestPath);}
  assert.equal(r.maxCalls,limits.maxCalls); assert.equal(r.maxMs,limits.maxMs);
  assert(Array.isArray(r.identities) && r.identities.length>0);
  assert.equal(new Set(r.identities.map(i=>i.memberId)).size,r.identities.length);
  for(const i of r.identities) for(const k of ['memberId','carrier','model','accountId','auth']) safeText(i[k],'identity.'+k);
  assert(Array.isArray(r.cases) && r.cases.length>0); assert.equal(new Set(r.cases.map(c=>c.id)).size,r.cases.length);
  for(const c of r.cases) {
    for(const k of ['id','kind','boundary']) safeText(c[k],'case.'+k);
    assert(Array.isArray(c.prompts) && c.prompts.length>0 && c.prompts.every(p=>typeof p==='string'&&p.trim()),'Preregister original user wording');
    assert(Number.isInteger(c.maxCalls) && c.maxCalls>0 && c.maxCalls<=40);
    assert(Number.isInteger(c.perCallMs) && c.perCallMs>0 && c.perCallMs<=300_000);
    assert(Number.isInteger(c.settleMs) && c.settleMs>=30_000);
    for(const k of ['expected','allowedOperations','stopConditions']) assert(Array.isArray(c[k]) && c[k].length>0,'Preregister '+k);
    assert(!c.prompts.some(p=>/\{\{[^}]+\}\}/.test(p)),'Resolve all prompt placeholders before freezing registration');
  }
  return r;
}

export async function assertFinalHarnessLocation(scriptUrl,candidate) {
  assert.equal(await realpath(resolve(dirname(fileURLToPath(scriptUrl)),'..')),await realpath(candidate),
    'Run the script located inside the frozen candidate; cwd cannot redirect relative runtime imports');
}

export async function verifyFinalSource(registration) {
  const manifestBytes=await readFile(registration.manifestPath), manifest=JSON.parse(manifestBytes);
  assert.equal(manifest.candidate,registration.candidate); assert.equal(manifest.identity,registration.sourceDigest);
  assert(manifest.files && Object.keys(manifest.files).length>0,'Freeze a complete source manifest');
  for(const [path,digest] of Object.entries(manifest.files)) {
    assert(!isAbsolute(path) && !path.split('/').includes('..') && /^[a-f0-9]{64}$/.test(digest));
    const full=await realpath(join(registration.candidate,path));
    assert(!relative(registration.candidate,full).startsWith('..'),'Source symlink leaves candidate');
    assert.equal(hash(await readFile(full)),digest,'Frozen source changed: '+path);
  }
  const buildBytes=await readFile(registration.buildManifestPath),build=JSON.parse(buildBytes);
  assert.equal(build.candidate,registration.candidate);assert.equal(build.sourceDigest,registration.sourceDigest);
  assert(build.files&&Object.keys(build.files).length>0,'Freeze actual build files as well as source');
  const actualBuildFiles=[];
  async function listBuild(dir){for(const name of(await readdir(dir)).sort()){const full=join(dir,name),s=await lstat(full);assert(!s.isSymbolicLink(),'Build must not contain symbolic links');if(s.isDirectory())await listBuild(full);else if(s.isFile())actualBuildFiles.push(relative(registration.candidate,full));}}
  await listBuild(join(registration.candidate,'dist'));assert.deepEqual(actualBuildFiles.sort(),Object.keys(build.files).sort(),'Build manifest must cover the exact executed dist tree');
  for(const [path,digest]of Object.entries(build.files)){
    assert(path.startsWith('dist/')&&!path.split('/').includes('..')&&/^[a-f0-9]{64}$/.test(digest));
    const full=await realpath(join(registration.candidate,path));assert(!relative(registration.candidate,full).startsWith('..'));
    assert.equal(hash(await readFile(full)),digest,'Frozen build changed: '+path);
  }
  return {manifestSha256:hash(manifestBytes),buildManifestSha256:hash(buildBytes),fileCount:Object.keys(manifest.files).length,buildFileCount:Object.keys(build.files).length};
}

export function validateFinalAdmission({ledger,scenario,attempt,now}) {
  const limits=limitsFor(ledger);assert.equal(ledger.stage,'25-D'); assert.equal(ledger.maxCalls,limits.maxCalls); assert.equal(ledger.maxMs,limits.maxMs);
  assert(!attempt.finishedAt,'Attempt already finished');
  assert(finalCallCount(ledger)<limits.maxCalls,'25-D total execution ceiling reached');
  assert(ledger.calls.filter(c=>c.attemptId===attempt.id).length<scenario.maxCalls,'Preregistered scenario execution ceiling reached');
  const first = !attempt.startedAt && attempt.preparationDeadlineMs !== undefined;
  if(first) assert(now<=attempt.preparationDeadlineMs,'Scenario setup deadline exceeded');
  else assert(now+scenario.perCallMs+scenario.settleMs<=attempt.deadlineMs,'Scenario time reserve exhausted');
  const reserve = (first ? scenario.maxCalls : 1)*scenario.perCallMs+scenario.settleMs;
  assert(reserve<=limits.maxMs,'Scenario exceeds shared execution window');
  assert(windowEnd(ledger)===undefined || now+reserve<=windowEnd(ledger),'25-D shared time reserve exhausted');
}

// Shared read-only admission preparation. Drivers call this before credentials or VM access;
// openFinalBudget repeats it immediately before attempting either durable claim.
export async function preflightFinalRegistration({ledgerPath,registrationPath,sourceDigest,role,caseId,candidate,clock=Date.now,fixtureClaimRoot,fixtureRenewalProduct}) {
  ledgerPath=resolve(ledgerPath); registrationPath=resolve(registrationPath); candidate=await realpath(candidate);
  const bytes=await readFile(registrationPath), registration=JSON.parse(bytes), registrationSha256=hash(bytes);
  if(!registration.renewalManifestPath)validateFinalRegistration(registration,{role,sourceDigest,candidate,ledgerPath});
  else for(const k of ['candidate','configRoot','ledgerPath','manifestPath','buildManifestPath','renewalManifestPath'])absolute(registration[k],k);
  assert.equal(await realpath(registration.configRoot),registration.configRoot);
  const sourceProof=await verifyFinalSource(registration);
  const scenario=registration.cases.find(c=>c.id===caseId); assert(scenario,'Scenario not preregistered');
  let claimPath=join(registration.configRoot,'.local-data/validation/chapter25/25-d-work/claims',role+'.json');
  const claim={stage:'25-D',role,sourceDigest,configRoot:registration.configRoot,registrationPath,registrationSha256,ledgerPath,manifestSha256:sourceProof.manifestSha256,buildManifestSha256:sourceProof.buildManifestSha256};
  // A second, host-stable claim prevents changing configRoot to silently open another 40-call budget.
  // Only pure unit tests may replace its location, with a fake clock; live CLIs expose neither option.
  assert(!fixtureClaimRoot||clock!==Date.now,'Fixture claim root requires an offline test clock');
  assert(!fixtureRenewalProduct||(fixtureClaimRoot&&clock!==Date.now),'Synthetic renewal product requires an offline clock and isolated claims');
  const hostClaimRoot=fixtureClaimRoot??join(platform()==='darwin'?'/private/tmp':'/tmp','hydraocto-25d-budget-'+process.getuid());
  let hostClaimPath=join(hostClaimRoot,role+'.json');
  const revision = registration.revisionManifestPath ? await readFinalBudgetRevision({registration,registrationPath,claim,
    hostClaimPath,projectClaimPath:claimPath,now:clock()}) : undefined;
  if(revision){claim.revision=revision.record;hostClaimPath=revision.hostChildClaimPath;claimPath=revision.projectChildClaimPath;}
  const extension=registration.extensionManifestPath ? await readFinalBudgetExtension({registration,registrationPath,claim,
    hostClaimPath,projectClaimPath:claimPath,now:clock()}) : undefined;
  if(extension){
    const suffix=role+'-supplement-repair-'+hash(ledgerPath)+'.json';
    for(const path of [join(dirname(hostClaimPath),suffix),join(dirname(claimPath),suffix)]){try{await lstat(path);}catch(e){if(e.code==='ENOENT')continue;throw e;}throw Error('Original supplement has a repair successor; do not resume its old budget');}
    claim.extension=extension.record;hostClaimPath=extension.hostChildClaimPath;claimPath=extension.projectChildClaimPath;
  }
  const supplementRevision=registration.supplementRevisionManifestPath ? await readFinalSupplementRevision({registration,claim,hostClaimPath,projectClaimPath:claimPath,now:clock()}) : undefined;
  if(supplementRevision){claim.extension=supplementRevision.extensionRecord;claim.supplementRevision=supplementRevision.record;hostClaimPath=supplementRevision.hostChildClaimPath;claimPath=supplementRevision.projectChildClaimPath;}
  const renewal=registration.renewalManifestPath ? await readFinalBudgetRenewal({registration,registrationPath,claim,hostClaimPath,projectClaimPath:claimPath,now:clock(),fixtureProductApproval:fixtureRenewalProduct}) : undefined;
  if(renewal){validateFinalRegistration(registration,{role,sourceDigest,candidate,ledgerPath,renewal});claim.renewal=renewal.record;hostClaimPath=renewal.hostChildClaimPath;claimPath=renewal.projectChildClaimPath;}
  else await assertNoRenewalSuccessor({role,originalLedgerPath:supplementRevision?.extensionRecord.originalLedgerPath??extension?.record.originalLedgerPath??revision?.record.parentLedgerPath??ledgerPath,hostClaimPath,projectClaimPath:claimPath});
  return {ledgerPath,registrationPath,sourceDigest,role,candidate,registration,sourceProof,scenario,claim,claimPath,hostClaimPath,hostClaimRoot,revision,extension,supplementRevision,renewal};
}

// A scenario holds this process lock throughout native work and cleanup. Crash/unknown => retain it.
// The stable claim prevents switching ledger paths, deleting a ledger, or resetting a stage clock.
export async function openFinalBudget({run,clock=Date.now,...options}) {
  const {ledgerPath,registrationPath,sourceDigest,role,candidate,registration,sourceProof,scenario,claim,claimPath,hostClaimPath,hostClaimRoot,revision,extension,supplementRevision,renewal}=await preflightFinalRegistration({...options,clock});
  const caseId=scenario.id;absolute(run,'run');assert(await realpath(run)===run);let hostClaimed=false;
  // All approval, ancestor and evidence checks above are strictly read-only. Invalid grants create no claim or directory.
  await mkdir(dirname(ledgerPath),{recursive:true,mode:0o700});
  await mkdir(dirname(claimPath),{recursive:true,mode:0o700});await mkdir(hostClaimRoot,{recursive:true,mode:0o700});
  const existing=async path=>{try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return undefined;throw e;}};
  const priorHost=await existing(hostClaimPath),priorProject=await existing(claimPath);
  assert(Boolean(priorHost)===Boolean(priorProject),'One original D claim is missing; inspect retained budget instead of rebuilding its anchor');
  if(!priorHost)assert(!(await existing(ledgerPath)),'A prior ledger exists without both claims; explicit recovery review is required');
  if(priorHost){assert.deepEqual(priorHost,claim,'Host 25-D claim differs; changing configRoot cannot reset the budget');assert.deepEqual(priorProject,claim,'Project 25-D claim differs');}
  try{const fd=await open(hostClaimPath,'wx',0o600);try{await fd.writeFile(JSON.stringify(claim)+'\n');}finally{await fd.close();}hostClaimed=true;}
  catch(e){if(e.code!=='EEXIST')throw e;assert.deepEqual(JSON.parse(await readFile(hostClaimPath,'utf8')),claim,'Host 25-D claim differs; changing configRoot cannot reset the budget');}
  let claimed=false;
  try {const fd=await open(claimPath,'wx',0o600);try{await fd.writeFile(JSON.stringify(claim)+'\n');}finally{await fd.close();}claimed=true;}
  catch(e) {if(e.code!=='EEXIST')throw e; assert.deepEqual(JSON.parse(await readFile(claimPath,'utf8')),claim,'Existing D claim differs; do not reset budget or source');}
  const lock=await open(ledgerPath+'.lock','wx',0o600);
  await lock.writeFile(JSON.stringify({...claim,pid:process.pid,caseId,run,at:new Date(clock()).toISOString()})+'\n');
  let ledger,canUnlock=false,closed=false,chain=Promise.resolve();
  const save=async()=>{const tmp=ledgerPath+'.'+process.pid+'.tmp';await writeFile(tmp,JSON.stringify(ledger,null,2)+'\n',{mode:0o600});await rename(tmp,ledgerPath);};
  try {
    try {ledger=JSON.parse(await readFile(ledgerPath,'utf8'));}
    catch(e){if(e.code!=='ENOENT')throw e;assert(claimed,'Claimed ledger disappeared; never reset history');ledger={...claim,...(renewal?.limits??(claim.extension?EXTENSION_LIMITS:FINAL_LIMITS)),createdAt:new Date(clock()).toISOString(),calls:[],attempts:[],...((renewal??supplementRevision??extension??revision)?.record.originalStartedAt&&{startedAt:(renewal??supplementRevision??extension??revision).record.originalStartedAt}),...(supplementRevision&&{windowStartedAt:supplementRevision.record.windowStartedAt})};await save();}
    for(const k of ['stage','role','sourceDigest','configRoot','registrationPath','registrationSha256','ledgerPath','manifestSha256','buildManifestSha256']) assert.equal(ledger[k],claim[k]);
    const limits=limitsFor(ledger);assert.equal(ledger.maxCalls,limits.maxCalls);assert.equal(ledger.maxMs,limits.maxMs);
    assert.deepEqual(ledger.revision,claim.revision,'Revision inheritance changed');
    assert.deepEqual(ledger.extension,claim.extension,'Extension inheritance changed');
    assert.deepEqual(ledger.supplementRevision,claim.supplementRevision,'Supplement repair inheritance changed');
    assert.deepEqual(ledger.renewal,claim.renewal,'Renewal inheritance changed');
    if(renewal){
      assert.equal(ledger.startedAt??null,renewal.record.originalStartedAt);
      assert.equal(ledger.windowStartedAt,ledger.calls[0]?.startedAt,'Renewal window must remain anchored to its first native execution');
      assert(ledger.attempts.every(a=>!a.budgetExceeded&&a.result?.businessReview!=='failed'&&(a.result==='passed'||a.result==='automated-passed-business-review-pending'||a.result?.automatedChecks==='passed')),'A renewed attempt failed; stop instead of opening another case');
    }
    if(supplementRevision){assert.equal(ledger.startedAt??null,supplementRevision.record.originalStartedAt);assert.equal(ledger.windowStartedAt,supplementRevision.record.windowStartedAt);}
    if(extension)assert.equal(ledger.startedAt??null,extension.record.originalStartedAt,'Original first-execution clock must remain unchanged');
    if(revision?.record.originalStartedAt)assert.equal(ledger.startedAt,revision.record.originalStartedAt,'Original stage clock must not move');
    assert(Array.isArray(ledger.calls)&&Array.isArray(ledger.attempts));assert(finalCallCount(ledger)<=limits.maxCalls);
    assert.equal(new Set(ledger.calls.map(c=>c.id)).size,ledger.calls.length);
    assert(ledger.calls.every(c=>c.endedAt&&c.teardown==='confirmed'),'Previous native execution is not confirmed released');
    if(renewal)assert(ledger.calls.every(released),'Previous renewed native execution is not terminal');
    assert(ledger.attempts.every(a=>a.finishedAt&&a.safelyDrained),'Prior attempt needs operator review');
    assert(!ledger.attempts.some(a=>a.caseId===caseId),'A case already attempted; explicit supplementary authorization is required');
    assert(ledger.calls.length===0||Number.isFinite(Date.parse(windowStart(ledger))),'Shared execution window is missing');
    assert(finalCallCount(ledger)+scenario.maxCalls<=limits.maxCalls,'Reserve all scenario executions, including a permitted reminder, before starting');
    const now=clock(), needed=scenario.maxCalls*scenario.perCallMs+scenario.settleMs;
    if(renewal&&!ledger.calls.length&&renewal.record.waitDeadline)assert(Date.parse(renewal.record.waitDeadline)>=now+limits.maxMs+30*60_000,'Renewal wait deadline is too close; freeze registration before the first launch');
    assert(needed<=limits.maxMs,'Scenario exceeds shared execution window');
    assert(windowEnd(ledger)===undefined||now+needed<=windowEnd(ledger),'Not enough shared time to reserve the complete scenario');
    const attempt={id:randomUUID(),caseId,run,sourceDigest,createdAt:new Date(now).toISOString(),preparationDeadlineMs:now+FINAL_SETUP_MAX_MS,deadlineMs:now+FINAL_SETUP_MAX_MS,maxCalls:scenario.maxCalls};
    ledger.attempts.push(attempt);await save();
    const serial=fn=>{const result=chain.then(fn);chain=result.catch(()=>{});return result;};
    return {registration,scenario,ledger,attemptId:attempt.id,sourceProof,
      beforeInvocation:req=>serial(async()=>{
        try {
          const now=clock();validateFinalAdmission({ledger,scenario,attempt,now});
          assert.equal(req.followupPolicy,'atomic-followup-v1');
          const identity=registration.identities.find(i=>i.memberId===req.member.id);assert(identity,'Unregistered member');
          for(const k of ['carrier','model'])assert.equal(req.member[k],identity[k],'Frozen member '+k+' differs');
          assert.equal(req.member.effort,identity.effort,'Frozen effort differs');
          assert.equal(req.account.id,identity.accountId);assert.equal(req.account.auth,identity.auth);
          if(identity.baseUrl!==undefined)assert.equal(req.account.baseUrl,identity.baseUrl);
          assert(!ledger.calls.some(c=>c.id===req.invocationId)&&!(renewal??supplementRevision??extension??revision)?.parentInvocationIds.includes(req.invocationId),'Never launch the same invocation twice');
          if(claim.renewal||claim.extension)ledger.windowStartedAt??=new Date(now).toISOString();
          else ledger.startedAt??=new Date(now).toISOString();
          if(!attempt.startedAt){attempt.startedAt=new Date(now).toISOString();attempt.deadlineMs=now+needed;}
          const call={id:req.invocationId,attemptId:attempt.id,caseId,member:req.member.id,identity,run,sourceDigest,startedAt:new Date(now).toISOString(),
            counted:true,launchBoundary:'native.invoke',nativeLaunchEvidence:'unknown until carrier events',acceptance:'unknown',teardown:'unknown',observedModelRequests:null,observedRetries:null};
          ledger.calls.push(call);await save();return call;
        } catch(e) { (attempt.refusedAttempts??=[]).push({invocationId:req.invocationId,at:new Date(clock()).toISOString(),reason:String(e.message),nativeStarted:false});await save();throw e; }
      }),
      finishInvocation:(id,evidence)=>serial(async()=>{
        const call=ledger.calls.find(c=>c.id===id&&c.attemptId===attempt.id);assert(call,'Uncounted invocation');
        const allowed=['status','acceptance','teardown','nativeSessionId','nativeTurnId','usage','observedModelRequests','observedRetries','nativeLaunchEvidence','error'];
        for(const k of allowed)if(evidence[k]!==undefined)call[k]=structuredClone(evidence[k]);
        call.endedAt=new Date(clock()).toISOString();await save();
      }),
      finish:({safelyDrained,result,evidencePath})=>serial(async()=>{
        assert(!attempt.finishedAt);absolute(evidencePath,'evidencePath');
        const own=ledger.calls.filter(c=>c.attemptId===attempt.id);
        const proved=safelyDrained===true&&own.every(c=>c.endedAt&&c.teardown==='confirmed'&&(!renewal||released(c)))&&!(attempt.refusedAttempts?.length);
        Object.assign(attempt,{finishedAt:new Date(clock()).toISOString(),safelyDrained:proved,result,evidencePath,lockRetained:!proved});
        const expired=!!(claim.renewal||claim.extension)&&windowEnd(ledger)!==undefined&&clock()>windowEnd(ledger);
        const scenarioExpired=!!(claim.renewal||claim.extension)&&attempt.startedAt&&clock()>attempt.deadlineMs;
        if(expired||scenarioExpired)attempt.budgetExceeded=expired?(claim.renewal?'renewal-window-expired':'extension-window-expired'):'scenario-window-expired';
        canUnlock=proved;await save();assert(!expired,'Supplement window expired before completion');assert(!scenarioExpired,'Supplement scenario window expired before completion');return proved;
      }),
      close:async()=>{await chain;if(closed)return;closed=true;await lock.close();if(canUnlock)await unlink(ledgerPath+'.lock');},
    };
  } catch(e){await lock.close();throw e;}
}
