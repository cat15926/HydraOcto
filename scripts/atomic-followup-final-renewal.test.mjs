// Offline fake-clock fixtures only. No user credentials, CLI, VM or model processes.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rm,unlink,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {openFinalBudget,finalCallCount,validateFinalAdmission,FINAL_LIMITS,validateFinalRegistration,preflightFinalRegistration} from './atomic-followup-final-budget.mjs';
import {EXTENSION_LIMITS,EXTENSION_TERMS} from './atomic-followup-final-extension.mjs';
import {RENEWAL_LIMITS,RENEWAL_TERMS,RENEWAL_APPROVAL_QUESTION_ID,RENEWAL_APPROVAL_ANSWER} from './atomic-followup-final-renewal.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const put=async(p,v)=>{await mkdir(join(p,'..'),{recursive:true});await writeFile(p,JSON.stringify(v)+'\n');};
const read=async p=>JSON.parse(await readFile(p));
const ref=async path=>({path,sha256:sha(await readFile(path))});
const oldQuestion='修补已通过 796 项回归和真实 CLI 的零模型协议核验。开发侧已用 12/40 次、独立侧 13/40 次，剩余 28/27 次；重新完成整版矩阵至少需要 33/37 次。依据[正式指导 §25.11](/Users/ruhonglin/lhz/HydraOcto/docs/implementation-guide.md)“额度不足……修订版及补验依当时实际授权另行预登记”，是否允许两侧各使用剩余额度，再追加最多 12 次真实执行（各侧累计上限 52 次），并各开启一次 60 分钟补验窗口，从首次补验执行起计时？继续使用原 GLM、DeepSeek 账号，会产生模型用量；历史调用、失败和原时钟全部保留，通过完整验收后才发布。';
const question='修补版已通过 Terra 独立复核和两侧 802 项回归。真实验收累计开发侧 15 次、独立侧 17 次；上次批准的两个 60 分钟窗口均已到期。为一次性预留完整矩阵及既有补交，是否允许开发侧再追加 6 次（累计上限 58）、独立侧追加 14 次（累计上限 66），并各开启一个新的 90 分钟窗口，从首次新增真实执行起计时？将继续使用原 GLM、DeepSeek 账号，保留全部历史计数和失败；遇到业务失败或超限就停止，完整验收通过后才发布。此次需确认是因为《实施指导》§25.11 明确要求补验按实际授权预登记，不能自行延长你指定的时间或额度。';

async function fixture(t,role='developer'){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'hydra-renewal-synthetic-')));t.after(()=>rm(dir,{recursive:true,force:true}));
  const configRoot=join(dir,'config'),host=join(dir,'host'),projectClaims=join(configRoot,'.local-data/validation/chapter25/25-d-work/claims');await mkdir(configRoot);await mkdir(host);
  let now=Date.parse('2030-01-02T12:00:00Z');const originalStartedAt='2030-01-01T00:00:00.000Z',ancestorCount=role==='developer'?12:13,parentCount=role==='developer'?3:4;
  const artifacts=async(label,digit,product)=>{
    const candidate=join(dir,label),files={};
    for(const group of ['server','shared','web','scripts','dist']){await mkdir(join(candidate,group),{recursive:true});const p=group+'/fixture.js',content=group==='scripts'?label:product;await writeFile(join(candidate,p),content);files[p]=sha(content);}
    const manifestPath=join(dir,label+'-source.json'),buildManifestPath=join(dir,label+'-build.json'),sourceDigest=digit.repeat(64);
    await put(manifestPath,{candidate,identity:sourceDigest,files:Object.fromEntries(Object.entries(files).filter(([p])=>!p.startsWith('dist/')))});
    await put(buildManifestPath,{candidate,sourceDigest,files:{'dist/fixture.js':files['dist/fixture.js']}});return {candidate,manifestPath,buildManifestPath,sourceDigest};
  };
  const claimFor=async(r,rp)=>({stage:'25-D',role,sourceDigest:r.sourceDigest,configRoot,registrationPath:rp,registrationSha256:sha(await readFile(rp)),ledgerPath:r.ledgerPath,manifestSha256:sha(await readFile(r.manifestPath)),buildManifestSha256:sha(await readFile(r.buildManifestPath))});
  const original=await artifacts('original','1','old product'),originalRegistrationPath=join(dir,'original-registration.json'),originalLedgerPath=join(dir,'original-ledger.json');
  await put(originalRegistrationPath,{...original,ledgerPath:originalLedgerPath});
  const originalClaim=await claimFor({...original,ledgerPath:originalLedgerPath},originalRegistrationPath),run=join(dir,'old-refusal');await mkdir(run);
  const refused={id:'original-refused',status:'failed',acceptance:'unknown',teardown:'unknown',error:'Scenario time reserve exhausted'};
  const safe={id:'original-safe',caseId:'old-safe',run:join(dir,'old-safe'),finishedAt:originalStartedAt,safelyDrained:true};
  const unsafe={id:'original-refusal',caseId:'old-clock',run,finishedAt:originalStartedAt,safelyDrained:false,evidencePath:join(run,'result.json'),refusedAttempts:[{invocationId:refused.id,nativeStarted:false,reason:refused.error}]};
  const originalLedger={...originalClaim,...FINAL_LIMITS,startedAt:originalStartedAt,calls:Array.from({length:ancestorCount},(_,i)=>({id:'original-'+i,attemptId:safe.id,status:'succeeded',acceptance:'accepted',teardown:'confirmed',startedAt:originalStartedAt,endedAt:originalStartedAt})),attempts:[safe,unsafe]};
  await put(originalLedgerPath,originalLedger);
  const originalHost=join(host,role+'.json'),originalProject=join(projectClaims,role+'.json'),originalLock=originalLedgerPath+'.lock';
  await put(originalHost,originalClaim);await put(originalProject,originalClaim);await put(originalLock,{...originalClaim,pid:2147483646,caseId:unsafe.caseId,run});
  await put(unsafe.evidencePath,{sourceDigest:original.sourceDigest,run,caseId:unsafe.caseId,safelyDrained:false,calls:[],rawEvents:[],actualTools:[]});await put(join(run,'detail.json'),{invocations:[refused]});
  const exception={kind:'clock-refusal-v1',ancestorLedgerPath:originalLedgerPath,attemptId:unsafe.id,invocationIds:[refused.id],result:await ref(unsafe.evidencePath),detail:await ref(join(run,'detail.json'))};
  const parentSource=await artifacts('parent','2','old product'),parentRegistrationPath=join(dir,'parent-registration.json'),parentLedgerPath=join(dir,'parent-ledger.json'),extensionManifestPath=join(dir,'extension.json'),oldApprovalPath=join(dir,'old-approval.json');
  const oldDeadline='2030-01-01T04:00:00.000Z';
  const cases=[['AF-01','knowledge',1],['AF-04-original','collaboration',5],['AF-04-rephrased','collaboration',5],['AF-04-domain','collaboration',5],['AF-06-signal-success','signal-success',3],['AF-06-signal-failure','signal-failure',3],['AF-06-timeout','timeout',3],['AF-14-cancel','cancel',1],['AF02-claude','query-claude',2],['AF02-codex','query-codex',2],['AF03-query-failure','query-failure',1],['AF07-AF09-project-revision','relay-revision',6],['AF08-AF09-project-report','missing-report',6]].map(([id,kind,maxCalls])=>({id,kind,maxCalls,perCallMs:1000,settleMs:30000,boundary:'synthetic',allowedOperations:['synthetic only'],stopConditions:['stop on failure'],expected:['synthetic result'],prompts:[['signal-success','signal-failure','timeout','cancel'].includes(kind)?'Wait until '+oldDeadline:'Synthetic task'],...(['signal-success','signal-failure','timeout','cancel'].includes(kind)?{deadline:oldDeadline}: {})}));
  if(role==='independent')for(const[id,kind,maxCalls,normalCalls]of[['AF-16-solo','knowledge',1,1],['AF-16-peer','collaboration',5,3]])cases.push({...cases[0],id,kind,maxCalls,normalCalls,prompts:['Previously disclosed synthetic blind problem'],...(kind==='collaboration'?{expectedOutcome:'failed'}:{})});
  const identities=[{memberId:'claude',carrier:'claude-cli',model:'glm-5.3',auth:'api',accountId:'synthetic-api'}];
  const parentRegistration={stage:'25-D',role,...parentSource,configRoot,ledgerPath:parentLedgerPath,extensionManifestPath,...EXTENSION_LIMITS,identities,cases,registeredAt:originalStartedAt,hostClaudeBinary:{path:'/synthetic/claude',sha256:'b'.repeat(64)},vmConfigPath:'/synthetic/vm.json',vmConfigSha256:'c'.repeat(64)};await put(parentRegistrationPath,parentRegistration);
  const oldText='批准合成追加测试',oldOrigin={kind:'request_user_input_async',questionItemId:'["request_user_input_async","synthetic-old",0]',questionText:oldQuestion,answerText:oldText};await put(oldApprovalPath,{role:'user',decision:'approved',text:oldText,origin:oldOrigin,terms:EXTENSION_TERMS});
  const extension={kind:'explicit-budget-extension-v1',stage:'25-D',role,id:'synthetic-extension',additionalCalls:12,maxCalls:52,windowMs:3600000,windowStarts:'first-extension-native',usedCalls:ancestorCount,originalStartedAt,originalMaxMs:5400000,
    approval:{source:await ref(oldApprovalPath),exactText:oldText,origin:oldOrigin},child:{...await claimFor(parentRegistration,parentRegistrationPath),...parentSource},ancestors:[{ledger:await ref(originalLedgerPath),lock:await ref(originalLock),hostClaim:await ref(originalHost),projectClaim:await ref(originalProject)}],exceptions:[exception]};await put(extensionManifestPath,extension);
  const parentRun=join(dir,'parent-run');await mkdir(parentRun);
  const req=id=>({invocationId:id,followupPolicy:'atomic-followup-v1',member:{id:'claude',carrier:'claude-cli',model:'glm-5.3'},account:{id:'synthetic-api',auth:'api'}});
  const parentArgs={ledgerPath:parentLedgerPath,registrationPath:parentRegistrationPath,sourceDigest:parentSource.sourceDigest,role,caseId:'AF07-AF09-project-revision',run:parentRun,candidate:parentSource.candidate,clock:()=>now,fixtureClaimRoot:host};
  const pb=await openFinalBudget(parentArgs),native=[],detail=[];
  for(let i=0;i<parentCount;i++){const id='parent-'+i;await pb.beforeInvocation(req(id));const status=i===3?'interrupted':'succeeded';await pb.finishInvocation(id,{status,acceptance:'accepted',teardown:'confirmed'});native.push({invocationId:id,kind:'accepted'},{invocationId:id,kind:'process_exit',detail:{confirmed:true}});detail.push({id,status,acceptance:'accepted',teardown:'confirmed',finishedAt:new Date(now).toISOString()});}
  await put(join(parentRun,'result.json'),{sourceDigest:parentSource.sourceDigest,run:parentRun,caseId:parentArgs.caseId,safelyDrained:true,calls:pb.ledger.calls});await put(join(parentRun,'detail.json'),{invocations:detail});await writeFile(join(parentRun,'native-events.jsonl'),native.map(JSON.stringify).join('\n')+'\n');
  await pb.finish({safelyDrained:true,result:'failed-or-unverified',evidencePath:join(parentRun,'result.json')});await pb.close();now+=86_400_000;
  const approved=await artifacts('approved','3','D-R02 fixed product'),child=await artifacts('renewed','4','D-R02 fixed product');
  const approvalPath=join(dir,'approval.json'),renewalManifestPath=join(dir,'renewal.json'),registrationPath=join(dir,'registration.json'),ledgerPath=join(dir,'renewed-ledger.json');
  const origin={kind:'request_user_input_async',questionItemId:RENEWAL_APPROVAL_QUESTION_ID,questionText:question,answerText:RENEWAL_APPROVAL_ANSWER};
  const approval={role:'user',decision:'approved',text:RENEWAL_APPROVAL_ANSWER,terms:RENEWAL_TERMS,origin};await put(approvalPath,approval);
  const newDeadline=new Date(now+4*3600000).toISOString(),registeredAt=new Date(now).toISOString();
  const newCases=cases.map(c=>({...c,...(c.deadline?{deadline:newDeadline,prompts:c.prompts.map(p=>p.replace(oldDeadline,newDeadline))}:{}),...(c.id.startsWith('AF-16')?{prompts:['New synthetic blind '+c.id],expected:['New fixed oracle']}: {})}));
  const registration={...parentRegistration,...child,ledgerPath,registeredAt,renewalManifestPath,...RENEWAL_LIMITS[role],cases:newCases};delete registration.extensionManifestPath;await put(registrationPath,registration);
  const parentClaimName=role+'-extension-'+sha(originalLedgerPath)+'.json';
  const manifest={kind:'explicit-budget-renewal-v1',stage:'25-D',role,id:'synthetic-renewal',reason:'project-gateway-tool-diagnostics-fix',additionalCalls:RENEWAL_TERMS[role].additionalCalls,maxCalls:RENEWAL_LIMITS[role].maxCalls,windowMs:5400000,windowStarts:'first-renewal-native',usedCalls:ancestorCount+parentCount,originalStartedAt,parentWindowStartedAt:pb.ledger.windowStartedAt,
    approval:{source:await ref(approvalPath),exactText:approval.text,origin},parent:{ledger:await ref(parentLedgerPath),lock:{path:parentLedgerPath+'.lock',absent:true},hostClaim:await ref(join(host,parentClaimName)),projectClaim:await ref(join(projectClaims,parentClaimName))},
    approvedProduct:{source:await ref(approved.manifestPath),build:await ref(approved.buildManifestPath)},child:{...await claimFor(registration,registrationPath),...child}};
  if(role==='independent'){const blindPath=join(dir,'blind.json');await put(blindPath,{stage:'25-D',role,sourceDigest:child.sourceDigest,candidate:child.candidate,author:'GPT-6.1 Terra',registeredAt,cases:newCases.filter(c=>c.id.startsWith('AF-16'))});manifest.blindPreregistration=await ref(blindPath);}
  await put(renewalManifestPath,manifest);const runPath=join(dir,'new-run');await mkdir(runPath);
  const args=caseId=>({ledgerPath,registrationPath,sourceDigest:child.sourceDigest,role,caseId,run:runPath,candidate:child.candidate,clock:()=>now,fixtureClaimRoot:host,fixtureRenewalProduct:{source:manifest.approvedProduct.source.sha256,build:manifest.approvedProduct.build.sha256}});
  const flush=async()=>{await put(registrationPath,registration);manifest.child= {...await claimFor(registration,registrationPath),...child};await put(renewalManifestPath,manifest);};
  const approvalFlush=async()=>{await put(approvalPath,approval);manifest.approval={source:await ref(approvalPath),exactText:approval.text,origin:approval.origin};await flush();};
  return {dir,host,projectClaims,registration,manifest,approval,approvalPath,ledgerPath,registrationPath,renewalManifestPath,originalLedgerPath,originalLock,parentLedgerPath,parentArgs,extension,req,args,flush,approvalFlush,advance:ms=>now+=ms,now:()=>now};
}
async function end(b,id,result='passed'){await b.finishInvocation(id,{status:'succeeded',acceptance:'accepted',teardown:'confirmed'});await b.finish({safelyDrained:true,result,evidencePath:join(b.ledger.attempts.at(-1).run,'result.json')});await b.close();}
async function noNewWrites(f,fn){const h=await readdir(f.host),p=await readdir(f.projectClaims);await fn();assert.deepEqual(await readdir(f.host),h);assert.deepEqual(await readdir(f.projectClaims),p);await assert.rejects(readFile(f.ledgerPath),/ENOENT/);await assert.rejects(readFile(f.ledgerPath+'.lock'),/ENOENT/);}

for(const role of ['developer','independent'])test('renewal '+role+' inherits exact calls, retains expired clocks/locks, and starts one new native window',async t=>{
  const f=await fixture(t,role),before=await Promise.all([f.originalLedgerPath,f.originalLock,f.parentLedgerPath].map(async p=>[p,sha(await readFile(p))]));
  const b=await openFinalBudget(f.args('AF-01'));assert.equal(finalCallCount(b.ledger),role==='developer'?15:17);assert.equal(b.ledger.maxCalls,role==='developer'?58:66);assert.equal(b.ledger.windowStartedAt,undefined);assert.equal(b.ledger.startedAt,f.manifest.originalStartedAt);
  f.advance(100);await b.beforeInvocation(f.req('renewed-1'));const started=b.ledger.windowStartedAt;assert.equal(started,new Date(f.now()).toISOString());await end(b,'renewed-1');
  f.advance(1000);const next=await openFinalBudget(f.args('AF02-claude'));await next.beforeInvocation(f.req('renewed-2'));await end(next,'renewed-2');assert.equal(next.ledger.windowStartedAt,started);assert.equal(finalCallCount(next.ledger),role==='developer'?17:19);
  for(const[p,digest]of before)assert.equal(sha(await readFile(p)),digest);
});

for(const[name,change]of[
  ['arbitrary yes',async f=>{f.approval.text='yes';f.approval.origin.answerText='yes';await f.approvalFlush();}],
  ['different question',async f=>{f.approval.origin.questionText+=' changed';await f.approvalFlush();}],
  ['different question ID',async f=>{f.approval.origin.questionItemId='["request_user_input_async","other",0]';await f.approvalFlush();}],
  ['different answer origin',async f=>{f.approval.origin.answerText='no';await f.approvalFlush();}],
  ['different caps',async f=>{f.approval.terms={...RENEWAL_TERMS,developer:{additionalCalls:7,cumulativeMaxCalls:59}};await f.approvalFlush();}],
  ['missing authorization',async f=>{await unlink(f.approvalPath);}],
  ['discarded calls',async f=>{f.manifest.usedCalls=14;await f.flush();}],
  ['moved old clock',async f=>{f.manifest.originalStartedAt=new Date(f.now()).toISOString();await f.flush();}],
  ['moved parent window',async f=>{f.manifest.parentWindowStartedAt=new Date(f.now()).toISOString();await f.flush();}],
  ['missing parent lock declaration',async f=>{delete f.manifest.parent.lock;await f.flush();}],
  ['missing retained ancestor lock',async f=>{await unlink(f.originalLock);}],
  ['unknown native exit',async f=>{const p=await read(f.parentLedgerPath);p.calls[0].teardown='unknown';await put(f.parentLedgerPath,p);f.manifest.parent.ledger=await ref(f.parentLedgerPath);await f.flush();}],
  ['missing raw native exit',async f=>{const p=await read(f.parentLedgerPath),file=join(p.attempts[0].run,'native-events.jsonl');await writeFile(file,'');}],
  ['unsettled parent',async f=>{const p=await read(f.parentLedgerPath);p.attempts[0].safelyDrained=false;await put(f.parentLedgerPath,p);f.manifest.parent.ledger=await ref(f.parentLedgerPath);await f.flush();}],
  ['missing half parent claim',async f=>{await unlink(f.manifest.parent.hostClaim.path);}],
  ['already repaired parent',async f=>{const p=await read(f.parentLedgerPath);p.supplementRevision={};await put(f.parentLedgerPath,p);f.manifest.parent.ledger=await ref(f.parentLedgerPath);await f.flush();}],
  ['hidden repair successor',async f=>{await put(join(f.host,'developer-supplement-repair-'+sha(f.parentLedgerPath)+'.json'),{});}],
  ['changed model',async f=>{f.registration.identities[0].model='stronger';await f.flush();}],
  ['changed CLI',async f=>{f.registration.hostClaudeBinary.sha256='f'.repeat(64);await f.flush();}],
  ['changed VM',async f=>{f.registration.vmConfigSha256='f'.repeat(64);await f.flush();}],
  ['changed scenario',async f=>{f.registration.cases[0].prompts=['Different task'];await f.flush();}],
  ['changed wait semantics',async f=>{f.registration.cases.find(c=>c.kind==='timeout').prompts[0]+=' then repeat';await f.flush();}],
  ['expired wait deadline',async f=>{for(const c of f.registration.cases)if(c.deadline){c.prompts=c.prompts.map(p=>p.replace(c.deadline,'2020-01-01T00:00:00.000Z'));c.deadline='2020-01-01T00:00:00.000Z';}await f.flush();}],
  ['unapproved product',async f=>{const p=join(f.registration.candidate,'server/fixture.js');await writeFile(p,'other product');const m=await read(f.registration.manifestPath);m.files['server/fixture.js']=sha('other product');await put(f.registration.manifestPath,m);await f.flush();}],
  ['unapproved build',async f=>{const p=join(f.registration.candidate,'dist/fixture.js');await writeFile(p,'other build');const m=await read(f.registration.buildManifestPath);m.files['dist/fixture.js']=sha('other build');await put(f.registration.buildManifestPath,m);await f.flush();}],
])test('renewal rejects '+name+' before new claims or ledger',async t=>{const f=await fixture(t);await change(f);await noNewWrites(f,()=>assert.rejects(openFinalBudget(f.args('AF-01'))));});

test('renewed limits are unavailable from registration flags alone and synthetic product overrides require offline seams',async t=>{
  const f=await fixture(t);assert.throws(()=>validateFinalRegistration(f.registration,f.args('AF-01')),/Read and validate/);
  for(const change of [a=>delete a.fixtureClaimRoot,a=>a.clock=Date.now]){const args=f.args('AF-01');change(args);await noNewWrites(f,()=>assert.rejects(openFinalBudget(args)));}
});
test('shared read-only preflight validates renewal before runtime preparation and open repeats it',async t=>{
  const f=await fixture(t);await noNewWrites(f,async()=>{
    const p=await preflightFinalRegistration(f.args('AF-01'));assert.equal(p.renewal.record.inheritedCalls,15);assert.deepEqual(p.renewal.limits,RENEWAL_LIMITS.developer);assert.equal(p.registration.ledgerPath,f.ledgerPath);
  });
  f.approval.text='yes';f.approval.origin.answerText='yes';await f.approvalFlush();
  await noNewWrites(f,()=>assert.rejects(openFinalBudget(f.args('AF-01'))));
});
test('both real driver entrypoints reject unapproved renewal before credentials, VM imports or run creation',async t=>{
  for(const driver of ['verify-atomic-followup-final.mjs','verify-atomic-followup-project-final.mjs']){
    const f=await fixture(t),candidate=f.registration.candidate,manifest=await read(f.registration.manifestPath);
    for(const name of ['verify-atomic-followup-final.mjs','verify-atomic-followup-project-final.mjs','verify-atomic-followup-wait-live.mjs','atomic-followup-final-budget.mjs','atomic-followup-final-renewal.mjs','atomic-followup-final-extension.mjs','atomic-followup-final-revision.mjs','atomic-followup-final-supplement-revision.mjs']){
      const bytes=await readFile(new URL(name,import.meta.url));await writeFile(join(candidate,'scripts',name),bytes);manifest.files['scripts/'+name]=sha(bytes);
    }
    await put(f.registration.manifestPath,manifest);f.approval.text='yes';f.approval.origin.answerText='yes';await f.approvalFlush();
    const output=join(f.dir,'must-not-create');
    await noNewWrites(f,async()=>{
      const project=driver==='verify-atomic-followup-project-final.mjs';
      await assert.rejects(promisify(execFile)(process.execPath,[join(candidate,'scripts',driver),'--live','--registration='+f.registrationPath,'--source-digest='+f.registration.sourceDigest,'--role=developer','--ledger='+f.ledgerPath,'--case=AF-01','--output='+output,...(project?['--candidate='+candidate,'--vm-config='+join(f.dir,'nonexistent-vm.json')]:[])],{cwd:candidate,env:{PATH:'/usr/bin:/bin'},timeout:10000}),error=>{
        assert.match(error.stderr,/允许按上述上限完成补验/);assert.doesNotMatch(error.stderr,/\.env|nonexistent-vm|Cannot find module/);return true;
      });
    });
    await assert.rejects(readdir(output),/ENOENT/);
  }
});
test('renewal rejects altered or missing blind preregistration and cannot count a disclosed question as new',async t=>{
  for(const mode of ['missing','stale','changed-max','changed-oracle']){const f=await fixture(t,'independent');if(mode==='missing')delete f.manifest.blindPreregistration;
    else if(mode==='stale')f.registration.cases.find(c=>c.id==='AF-16-solo').prompts=['Previously disclosed synthetic blind problem'];
    else if(mode==='changed-max')f.registration.cases.find(c=>c.id==='AF-16-peer').maxCalls=6;
    else f.registration.cases.find(c=>c.id==='AF-16-peer').expected=['unreviewed new oracle'];
    await f.flush();await noNewWrites(f,()=>assert.rejects(openFinalBudget(f.args('AF-01'))));}
});
test('renewal dual claims prevent forks, path changes, missing-half resets and reopening old extension',async t=>{
  const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await b.beforeInvocation(f.req('first'));await end(b,'first');
  await assert.rejects(openFinalBudget(f.parentArgs),/renewal successor/);
  f.manifest.id='another-id';await f.flush();await assert.rejects(openFinalBudget(f.args('AF02-claude')),/claim differs/);f.manifest.id='synthetic-renewal';await f.flush();
  const original=f.registration.ledgerPath;f.registration.ledgerPath=join(f.dir,'fork.json');await f.flush();const forkArgs={...f.args('AF02-claude'),ledgerPath:f.registration.ledgerPath};await assert.rejects(openFinalBudget(forkArgs),/claim differs/);f.registration.ledgerPath=original;await f.flush();
  const name=(await readdir(f.host)).find(n=>n.includes('-renewal-'));await unlink(join(f.host,name));await assert.rejects(openFinalBudget(f.args('AF02-claude')),/claim is missing/);await assert.rejects(openFinalBudget(f.parentArgs),/renewal successor/);
});
test('renewal rejects replayed inherited native IDs and retains its refusal lock',async t=>{
  const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await assert.rejects(b.beforeInvocation(f.req('parent-0')),/same invocation twice/);assert.equal(finalCallCount(b.ledger),15);
  assert.equal(await b.finish({safelyDrained:true,result:'failed',evidencePath:join(f.dir,'refusal.json')}),false);await b.close();assert((await readFile(f.ledgerPath+'.lock')).length);
});
test('renewal failure stops subsequent cases even after confirmed cleanup',async t=>{
  for(const result of ['failed-or-unverified',{automatedChecks:'failed',businessReview:'pending'},{automatedChecks:'passed',businessReview:'failed'}]){const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await b.beforeInvocation(f.req('failed'));await end(b,'failed',result);await assert.rejects(openFinalBudget(f.args('AF02-claude')),/renewed attempt failed/);}
});
test('renewal cannot move its first native window when reopening a ledger',async t=>{
  const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await b.beforeInvocation(f.req('first'));await end(b,'first');
  const ledger=await read(f.ledgerPath);ledger.windowStartedAt=new Date(f.now()+1000).toISOString();await put(f.ledgerPath,ledger);
  await assert.rejects(openFinalBudget(f.args('AF02-claude')),/anchored to its first native/);
});
test('renewal reserves the whole case, enforces cumulative caps and first-native ninety-minute window',async t=>{
  const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await b.beforeInvocation(f.req('one'));const start=b.ledger.windowStartedAt;await end(b,'one');f.advance(5_369_001);await assert.rejects(openFinalBudget(f.args('AF02-claude')),/shared time/);assert.equal(b.ledger.windowStartedAt,start);
  for(const role of ['developer','independent']){const caps=RENEWAL_LIMITS[role],l={...caps,stage:'25-D',role,renewal:{inheritedCalls:role==='developer'?15:17},windowStartedAt:new Date(1000).toISOString(),calls:Array.from({length:43+(role==='independent'?6:0)},(_,i)=>({id:String(i)}))};assert.equal(finalCallCount(l),caps.maxCalls);assert.throws(()=>validateFinalAdmission({ledger:l,scenario:{maxCalls:1,perCallMs:1000,settleMs:30000},attempt:{id:'x',deadlineMs:999999},now:2000}),/ceiling/);}
});
test('renewal records overrun and unknown terminal state without resuming another scenario',async t=>{
  const f=await fixture(t),b=await openFinalBudget(f.args('AF-01'));await b.beforeInvocation(f.req('late'));f.advance(5_400_001);await b.finishInvocation('late',{status:'succeeded',acceptance:'accepted',teardown:'confirmed'});await assert.rejects(b.finish({safelyDrained:true,result:'passed',evidencePath:join(f.dir,'late.json')}),/window expired/);await b.close();assert.equal(b.ledger.attempts[0].budgetExceeded,'renewal-window-expired');await assert.rejects(openFinalBudget(f.args('AF02-claude')),/renewed attempt failed/);
  const g=await fixture(t),c=await openFinalBudget(g.args('AF-01'));await c.beforeInvocation(g.req('unknown'));await c.finishInvocation('unknown',{teardown:'confirmed'});assert.equal(await c.finish({safelyDrained:true,result:'passed',evidencePath:join(g.dir,'unknown.json')}),false);await c.close();assert((await readFile(g.ledgerPath+'.lock')).length);
});
