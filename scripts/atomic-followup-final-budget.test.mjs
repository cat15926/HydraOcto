import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,realpath,access,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {FINAL_LIMITS,FINAL_SETUP_MAX_MS,finalCallCount,openFinalBudget,validateFinalAdmission,validateFinalRegistration,verifyFinalSource,assertFinalHarnessLocation} from './atomic-followup-final-budget.mjs';
import {finalCaseTemplates,validateExecutionLinks,validateFinalCollaboration,validateKnownBusinessFacts,isolateFinalEnvironment} from './verify-atomic-followup-final.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
async function fixture() {
  const root=await realpath(await mkdtemp(join(tmpdir(),'hydra-25d-budget-test-'))),candidate=join(root,'candidate'),configRoot=join(root,'config');
  for(const p of [candidate,configRoot,join(root,'run-a'),join(root,'run-b')])await mkdir(p);
  await writeFile(join(candidate,'source.txt'),'frozen source\n');const manifestPath=join(root,'manifest.json'),sourceDigest='a'.repeat(64);
  await writeFile(manifestPath,JSON.stringify({candidate,identity:sourceDigest,files:{'source.txt':sha('frozen source\n')}}));
  await mkdir(join(candidate,'dist'));await writeFile(join(candidate,'dist/main.js'),'frozen build\n');const buildManifestPath=join(root,'build-manifest.json');
  await writeFile(buildManifestPath,JSON.stringify({candidate,sourceDigest,files:{'dist/main.js':sha('frozen build\n')}}));
  const ledgerPath=join(root,'ledger.json'),registrationPath=join(root,'registration.json'),identity={memberId:'claude',carrier:'claude-cli',model:'glm-5.3',effort:'low',accountId:'fixture-account',auth:'api'};
  const registration={stage:'25-D',role:'developer',sourceDigest,candidate,configRoot,manifestPath,buildManifestPath,ledgerPath,...FINAL_LIMITS,identities:[identity],
    cases:['a','b'].map(id=>({id,kind:'knowledge',prompts:['Explain ascending order.'],maxCalls:1,perCallMs:1000,settleMs:30_000,boundary:'Synthetic offline harness fixture',expected:['one factual answer'],allowedOperations:['one message'],stopConditions:['budget exhausted']}))};
  await writeFile(registrationPath,JSON.stringify(registration));let now=Date.now();
  const args=id=>({ledgerPath,registrationPath,sourceDigest,role:'developer',caseId:id,run:join(root,'run-'+id),candidate,clock:()=>now,fixtureClaimRoot:join(root,'host-claims')});
  const req=id=>({invocationId:id,followupPolicy:'atomic-followup-v1',member:{id:'claude',carrier:'claude-cli',model:'glm-5.3',effort:'low'},account:{id:'fixture-account',auth:'api'}});
  return {root,candidate,ledgerPath,registrationPath,registration,args,req,advance:ms=>now+=ms,now:()=>now};
}
async function end(b,id,result='passed') {await b.finishInvocation(id,{status:'succeeded',acceptance:'accepted',teardown:'confirmed',nativeSessionId:'fixture'});await b.finish({safelyDrained:true,result,evidencePath:join(b.ledger.attempts.at(-1).run,'result.json')});await b.close();}

test('plan/import does not require dist, model credentials, a ledger or live opt-in',()=>{
  const p=spawnSync(process.execPath,['scripts/verify-atomic-followup-final.mjs','--plan'],{encoding:'utf8',cwd:process.cwd(),env:{PATH:process.env.PATH}});
  assert.equal(p.status,0,p.stderr);const plan=JSON.parse(p.stdout);assert.equal(plan.maxCalls,40);assert.equal(plan.maxMs,5_400_000);assert.equal(plan.calls,26);
  assert.equal(plan.calls+Object.values(plan.remainingAllocation).reduce((a,b)=>a+b,0),49);assert.match(plan.allocationRisk,/40\/90min/);
});
test('all three AF-04 prompts are different natural business requests without tool hints',()=>{
  const cases=finalCaseTemplates().filter(c=>c.kind==='collaboration');assert.equal(new Set(cases.map(c=>c.prompts[0])).size,3);
  for(const c of cases)assert(!/obligation_|collaboration_request|sourceId|callId/.test(c.prompts[0]));
});
test('one stage-side clock and count span separate scenarios and preserve failed business results',async()=>{
  const f=await fixture(),a=await openFinalBudget(f.args('a'));await a.beforeInvocation(f.req('first'));await end(a,'first','failed');
  const before=JSON.parse(await readFile(f.ledgerPath));f.advance(1000);const b=await openFinalBudget(f.args('b'));await b.beforeInvocation(f.req('second'));await end(b,'second');
  const after=JSON.parse(await readFile(f.ledgerPath));assert.equal(after.calls.length,2);assert.equal(after.startedAt,before.startedAt);assert.equal(after.attempts[0].result,'failed');
});
test('a one-call scenario tolerates setup delay and starts its full reservation at native admission',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a')),created=b.ledger.attempts[0].createdAt;
  f.advance(94);await b.beforeInvocation(f.req('delayed'));
  const attempt=b.ledger.attempts[0];assert.notEqual(attempt.startedAt,created);
  assert.equal(attempt.startedAt,b.ledger.startedAt);assert.equal(attempt.deadlineMs,Date.parse(attempt.startedAt)+31_000);
  await end(b,'delayed');
});
test('setup has its own finite cap and cannot move the original shared clock',async()=>{
  const f=await fixture(),a=await openFinalBudget(f.args('a'));await a.beforeInvocation(f.req('first'));await end(a,'first');
  const original=JSON.parse(await readFile(f.ledgerPath)).startedAt;f.advance(5_370_000);
  await assert.rejects(openFinalBudget(f.args('b')),/shared time/);
  assert.equal(JSON.parse(await readFile(f.ledgerPath)).startedAt,original);
  const g=await fixture(),b=await openFinalBudget(g.args('a'));g.advance(FINAL_SETUP_MAX_MS+1);
  await assert.rejects(b.beforeInvocation(g.req('too-late')),/setup deadline/);assert.equal(b.ledger.calls.length,0);
  assert.equal(b.ledger.startedAt,undefined);await b.finish({safelyDrained:false,result:'setup-expired',evidencePath:join(g.root,'result.json')});await b.close();
});
test('unknown or failed native invocation still consumes a call and retains protection lock',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('unknown'));await b.finishInvocation('unknown',{status:'interrupted',acceptance:'unknown',teardown:'unknown'});
  assert.equal(await b.finish({safelyDrained:false,result:'unknown',evidencePath:join(f.root,'run-a/result.json')}),false);await b.close();
  assert.equal(JSON.parse(await readFile(f.ledgerPath)).calls.length,1);await access(f.ledgerPath+'.lock');await assert.rejects(openFinalBudget(f.args('b')),/EEXIST/);
});
test('stage cannot reset using another ledger path or by deleting an existing ledger',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('first'));await end(b,'first');
  const changed={...f.registration,ledgerPath:join(f.root,'another-ledger.json')};await writeFile(f.registrationPath,JSON.stringify(changed));
  await assert.rejects(openFinalBudget({...f.args('b'),ledgerPath:changed.ledgerPath}),/claim differs/);
  await writeFile(f.registrationPath,JSON.stringify(f.registration));await unlink(f.ledgerPath);
  await assert.rejects(openFinalBudget(f.args('b')),/ledger disappeared/);
});
test('a preregistered attempt cannot be replayed as a clean new attempt',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('first'));await end(b,'first','failed');
  await assert.rejects(openFinalBudget(f.args('a')),/already attempted/);
});
test('source, configuration identity, stage and pre-registered language are frozen',async()=>{
  const f=await fixture();await verifyFinalSource(f.registration);await writeFile(join(f.candidate,'source.txt'),'edited');await assert.rejects(verifyFinalSource(f.registration),/source changed/);
  const v=(r)=>validateFinalRegistration(r,{role:'developer',sourceDigest:f.registration.sourceDigest,candidate:f.candidate,ledgerPath:f.ledgerPath});
  assert.throws(()=>v({...f.registration,stage:'25-B'}));assert.throws(()=>v({...f.registration,maxCalls:41}));
  assert.throws(()=>v({...f.registration,cases:[{...f.registration.cases[0],prompts:['Wait until {{deadline}}']}]}),/placeholders/);
});
test('pre-native budget refusal and mismatched identity are audited without fabricating carrier acceptance',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));
  await assert.rejects(b.beforeInvocation({...f.req('wrong'),member:{...f.req('wrong').member,model:'different'}}),/model differs/);
  assert.equal(b.ledger.calls.length,0);assert.equal(b.ledger.attempts[0].refusedAttempts[0].nativeStarted,false);
  assert.equal(await b.finish({safelyDrained:true,result:'failed',evidencePath:join(f.root,'result.json')}),false);await b.close();await access(f.ledgerPath+'.lock');
});
test('budget gate reserves cleanup and respects the earliest scenario or cumulative deadline',()=>{
  const now=1_000_000,scenario={maxCalls:3,perCallMs:300_000,settleMs:30_000},attempt={id:'a',deadlineMs:now+930_000};
  const ledger={stage:'25-D',...FINAL_LIMITS,calls:[],startedAt:new Date(now).toISOString()};
  validateFinalAdmission({ledger,scenario,attempt,now});
  assert.throws(()=>validateFinalAdmission({ledger:{...ledger,calls:Array.from({length:40},(_,i)=>({id:String(i)}))},scenario,attempt,now}),/total execution/);
  assert.throws(()=>validateFinalAdmission({ledger:{...ledger,calls:Array.from({length:3},()=>({attemptId:'a'}))},scenario,attempt,now}),/scenario execution/);
  assert.throws(()=>validateFinalAdmission({ledger,scenario,attempt,now:now+600_001}),/Scenario time/);
  assert.throws(()=>validateFinalAdmission({ledger:{...ledger,startedAt:new Date(now-5_100_000).toISOString()},scenario,attempt,now}),/shared time/);
});
test('wait normal two plus one reminder allowance is preregistered, not granted after exhaustion',()=>{
  for(const c of finalCaseTemplates().filter(c=>['signal-success','signal-failure','timeout'].includes(c.kind)))assert.equal(c.maxCalls,3);
});

function linkedDetail(){const roomMember={id:'room-instance',memberId:'claude',generation:1};return {invocations:[{id:'i',memberId:'claude',responseId:'r',acceptance:'accepted',teardown:'confirmed',nativeSessionId:'n',roomMember}],contracts:[{invocationId:'i',primarySourceId:'s'}],sources:[{id:'s',requestedTargets:['claude']}],deliveries:[{id:'d',sourceId:'s',responseId:'r',memberId:'claude',status:'consumed',roomMember}],consumptions:[{sourceId:'s',deliveryId:'d',responseId:'r',memberId:'claude'}]};}
test('source/delivery/consumption evidence must bind the exact response and room generation',()=>{
  const d=linkedDetail();assert.equal(validateExecutionLinks(d).length,1);
  const wrong=structuredClone(d);wrong.consumptions[0].responseId='other-response';assert.throws(()=>validateExecutionLinks(wrong));
  const generation=structuredClone(d);generation.deliveries[0].roomMember={...generation.deliveries[0].roomMember,generation:2};assert.throws(()=>validateExecutionLinks(generation));
  const missing=structuredClone(d);delete missing.invocations[0].nativeSessionId;assert.throws(()=>validateExecutionLinks(missing));
});
test('plain prose with no actual peer call cannot satisfy collaboration evidence',()=>{
  assert.throws(()=>validateFinalCollaboration({...linkedDetail(),obligations:[],tasks:[],messages:[{content:'准备请人检查'}]},{callIds:['i'],userSourceId:'s',sourceDigest:()=>'',expectedOutcome:'failed'}));
});
test('correct workflow cannot substitute incorrect business facts or full semantic review',()=>{
  const scenario={id:'AF-04-domain',kind:'collaboration'};
  assert.throws(()=>validateKnownBusinessFacts(scenario,{report:{summary:'总计2200元，正确。'},finalText:'合计2200元'}));
  const result=validateKnownBusinessFacts(scenario,{report:{summary:'总计2100元，多了100元。'},finalText:'正确合计2100元，差额100元。'});
  assert.equal(result.semanticReview,'pending');
  assert.throws(()=>validateKnownBusinessFacts({kind:'timeout'},{finalText:'流水线测试已通过'}));
});
test('changing configuration root cannot create a second stage budget',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('first'));await end(b,'first');
  const other=join(f.root,'other-config');await mkdir(other);await writeFile(f.registrationPath,JSON.stringify({...f.registration,configRoot:other}));
  await assert.rejects(openFinalBudget(f.args('b')),/claim|anchor/);
});
test('missing either existing claim fails closed instead of restoring it',async()=>{
  for(const removed of ['host','project']){
    const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('first'));await end(b,'first');
    const path=removed==='host'?join(f.root,'host-claims/developer.json'):join(f.registration.configRoot,'.local-data/validation/chapter25/25-d-work/claims/developer.json');
    await unlink(path);await assert.rejects(openFinalBudget(f.args('b')),/original D claim is missing/);await assert.rejects(access(path));
  }
});
test('an existing ledger without both claims is not silently adopted as first use',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('first'));await end(b,'first');
  await unlink(join(f.root,'host-claims/developer.json'));await unlink(join(f.registration.configRoot,'.local-data/validation/chapter25/25-d-work/claims/developer.json'));
  await assert.rejects(openFinalBudget(f.args('b')),/prior ledger exists without both claims/);
});
test('the loaded script location and complete build tree must match the frozen candidate',async()=>{
  const f=await fixture();await assert.rejects(assertFinalHarnessLocation(import.meta.url,f.candidate),/inside the frozen candidate/);
  await writeFile(join(f.candidate,'dist/main.js'),'changed build');await assert.rejects(verifyFinalSource(f.registration),/build changed/);
  await writeFile(join(f.candidate,'dist/main.js'),'frozen build\n');await writeFile(join(f.candidate,'dist/extra.js'),'extra');await assert.rejects(verifyFinalSource(f.registration),/exact executed dist tree/);
});
test('inherited credentials cannot silently change identity and ambient MCP/model service is disabled',async()=>{
  const f=await fixture(),binary={path:join(f.candidate,'source.txt'),sha256:sha('frozen source\n')},approved={COLLAB_GLM_API_KEY:'synthetic-test-key'};
  await assert.rejects(isolateFinalEnvironment(approved,{COLLAB_GLM_API_KEY:'other-synthetic-key'},binary),/differs/);
  await assert.rejects(isolateFinalEnvironment(approved,{COLLAB_CLAUDE_PATH:join(f.candidate,'dist/main.js')},binary),/differs/);
  const env={COLLAB_MCP_READERS:'unregistered',MODEL_NAME:'unregistered-model',MODEL_API_KEY:'unregistered-key',MODEL_BASE_URL:'https://invalid.invalid'};
  const proof=await isolateFinalEnvironment(approved,env,binary);assert.equal(proof.valuesLogged,false);assert.equal(env.COLLAB_GLM_API_KEY,approved.COLLAB_GLM_API_KEY);assert.equal(env.COLLAB_CLAUDE_PATH,binary.path);assert.equal(env.COLLAB_MCP_READERS,undefined);assert.equal(env.MODEL_API_KEY,undefined);
  await assert.rejects(isolateFinalEnvironment({...approved,COLLAB_CLAUDE_PATH:join(f.candidate,'dist/main.js')},{},binary),/differs/);
  await assert.rejects(isolateFinalEnvironment(approved,{}, {...binary,sha256:'f'.repeat(64)}),/binary changed/);
});

async function revisionFixture(usedCalls=7) {
  const f=await fixture();f.registration.cases[0].maxCalls=Math.max(1,usedCalls);
  await writeFile(f.registrationPath,JSON.stringify(f.registration));
  if(usedCalls){const first=await openFinalBudget(f.args('a'));
    for(let n=0;n<usedCalls;n++){await first.beforeInvocation(f.req('parent-'+n));await first.finishInvocation('parent-'+n,{status:'succeeded',acceptance:'accepted',teardown:'confirmed'});}
    await first.finish({safelyDrained:true,result:'passed',evidencePath:join(f.root,'run-a/result.json')});await first.close();}
  const refused=await openFinalBudget(f.args('b')),attempt=refused.ledger.attempts.at(-1);
  // Reproduce the old creation-time clock only in this offline fixture.
  delete attempt.preparationDeadlineMs;attempt.deadlineMs=f.now()+31_000;f.advance(94);
  await assert.rejects(refused.beforeInvocation(f.req('old-refused')),/Scenario time reserve/);
  await refused.finish({safelyDrained:false,result:'failed-or-unverified',evidencePath:join(f.root,'run-b/result.json')});await refused.close();
  const parentBytes=await readFile(f.ledgerPath),parent=JSON.parse(parentBytes),lockPath=f.ledgerPath+'.lock',lockBytes=await readFile(lockPath);
  const candidate=join(f.root,'repaired');await mkdir(candidate);await mkdir(join(candidate,'dist'));
  await writeFile(join(candidate,'source.txt'),'repaired harness\n');await writeFile(join(candidate,'dist/main.js'),'repaired build\n');
  const sourceDigest='b'.repeat(64),manifestPath=join(f.root,'repaired-manifest.json'),buildManifestPath=join(f.root,'repaired-build.json');
  await writeFile(manifestPath,JSON.stringify({candidate,identity:sourceDigest,files:{'source.txt':sha('repaired harness\n')}}));
  await writeFile(buildManifestPath,JSON.stringify({candidate,sourceDigest,files:{'dist/main.js':sha('repaired build\n')}}));
  const ledgerPath=join(f.root,'child-ledger.json'),registrationPath=join(f.root,'child-registration.json'),revisionManifestPath=join(f.root,'revision.json');
  const registration={...f.registration,candidate,sourceDigest,manifestPath,buildManifestPath,ledgerPath,revisionManifestPath};
  const manifest={kind:'same-budget-revision-v1',stage:'25-D',role:'developer',reason:'pre-native-scenario-clock-fix',id:'clock-fix-r1',additionalCalls:0,additionalMs:0,...FINAL_LIMITS,
    originalStartedAt:parent.startedAt??null,usedCalls,refusedInvocationIds:['old-refused'],
    parent:{ledgerPath:f.ledgerPath,ledgerSha256:sha(parentBytes),lockPath,lockSha256:sha(lockBytes)},
    child:{candidate,sourceDigest,configRoot:f.registration.configRoot,registrationPath,ledgerPath}};
  await writeFile(revisionManifestPath,JSON.stringify(manifest));await writeFile(registrationPath,JSON.stringify(registration));
  const run=join(f.root,'child-run');await mkdir(run);
  const args={...f.args('b'),candidate,sourceDigest,registrationPath,ledgerPath,run};
  const originals=[f.ledgerPath,lockPath,join(f.root,'host-claims/developer.json'),join(f.registration.configRoot,'.local-data/validation/chapter25/25-d-work/claims/developer.json')];
  const hashes=Object.fromEntries(await Promise.all(originals.map(async p=>[p,sha(await readFile(p))])));
  return {f,args,registration,manifest,revisionManifestPath,parent,hashes};
}
test('repair revision inherits seven calls and original clock without changing parent evidence or unknown lock',async()=>{
  const r=await revisionFixture(),b=await openFinalBudget(r.args);assert.equal(finalCallCount(b.ledger),7);assert.equal(b.ledger.startedAt,r.parent.startedAt);
  r.f.advance(94);await b.beforeInvocation(r.f.req('child-first'));assert.equal(finalCallCount(b.ledger),8);await end(b,'child-first');
  for(const [p,digest]of Object.entries(r.hashes))assert.equal(sha(await readFile(p)),digest,'Parent evidence changed');
  const saved=JSON.parse(await readFile(r.args.ledgerPath));assert.equal(saved.startedAt,r.parent.startedAt);assert.equal(saved.calls.length,1);assert.equal(saved.revision.inheritedCalls,7);
  const now=Date.parse(saved.startedAt),scenario={maxCalls:1,perCallMs:1000,settleMs:30_000},attempt={id:'x',deadlineMs:now+60_000};
  assert.throws(()=>validateFinalAdmission({ledger:{...saved,revision:{...saved.revision,inheritedCalls:39}},scenario,attempt,now}),/total execution/);
});
test('a zero-call refused parent inherits no invented clock and retains the same forty-call ceiling',async()=>{
  const r=await revisionFixture(0),b=await openFinalBudget(r.args);assert.equal(finalCallCount(b.ledger),0);assert.equal(b.ledger.startedAt,undefined);
  r.f.advance(123);await b.beforeInvocation(r.f.req('first-actual'));assert.equal(b.ledger.startedAt,new Date(r.f.now()).toISOString());assert.equal(b.ledger.maxCalls,40);await end(b,'first-actual');
});
test('revision cannot add quota, move time, discard calls, alter parent bytes, or open a second child',async()=>{
  for(const mutate of [m=>m.additionalCalls=1,m=>m.additionalMs=1,m=>m.usedCalls=0,m=>m.originalStartedAt='2035-01-01T00:00:00.000Z',m=>m.parent.lockSha256='f'.repeat(64)]){
    const r=await revisionFixture();mutate(r.manifest);await writeFile(r.revisionManifestPath,JSON.stringify(r.manifest));await assert.rejects(openFinalBudget(r.args));
  }
  const r=await revisionFixture(),b=await openFinalBudget(r.args);await b.beforeInvocation(r.f.req('child'));await end(b,'child');
  const changed={...r.registration,ledgerPath:join(r.f.root,'second-child.json')};
  r.manifest.child.ledgerPath=changed.ledgerPath;r.manifest.id='different-id';await writeFile(r.revisionManifestPath,JSON.stringify(r.manifest));await writeFile(r.args.registrationPath,JSON.stringify(changed));
  await assert.rejects(openFinalBudget({...r.args,ledgerPath:changed.ledgerPath}),/claim differs/);
});
test('expired shared time or actual unknown native execution cannot be adopted by a clock repair',async()=>{
  const expired=await revisionFixture();expired.f.advance(5_400_001);await assert.rejects(openFinalBudget(expired.args),/expired/);
  for(const mutate of [p=>p.calls[0].teardown='unknown',p=>p.attempts.at(-1).refusedAttempts[0].nativeStarted=true,p=>p.revision={kind:'same-budget-revision-v1'}]){
    const r=await revisionFixture(),parent=JSON.parse(await readFile(r.f.ledgerPath));mutate(parent);const data=JSON.stringify(parent);await writeFile(r.f.ledgerPath,data);
    r.manifest.parent.ledgerSha256=sha(data);await writeFile(r.revisionManifestPath,JSON.stringify(r.manifest));await assert.rejects(openFinalBudget(r.args));
  }
});
