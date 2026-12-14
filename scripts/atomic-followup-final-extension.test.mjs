// Entirely synthetic budgets and approval records under a temporary test directory.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,realpath,unlink,readdir,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openFinalBudget,finalCallCount,validateFinalAdmission,FINAL_LIMITS} from './atomic-followup-final-budget.mjs';
import {EXTENSION_LIMITS,EXTENSION_TERMS} from './atomic-followup-final-extension.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const put=async(p,v)=>{await mkdir(join(p,'..'),{recursive:true});await writeFile(p,JSON.stringify(v)+'\n');};
const ref=async path=>({path,sha256:sha(await readFile(path))});
const read=async p=>JSON.parse(await readFile(p));
const guard="const runtime={...native,async invoke(req) {\nassert(req.projectWork||req.projectReview,'No consultation substituted for native project work');\nconst call=await budget.beforeInvocation(req);\nreturn await native.invoke(req);\n}};\n";
// Reviewed question text is quoted only to exercise its integrity check. Answers, origins,
// candidates, ledgers and claims below are exclusively synthetic temporary fixtures.
const questionText='修补已通过 796 项回归和真实 CLI 的零模型协议核验。开发侧已用 12/40 次、独立侧 13/40 次，剩余 28/27 次；重新完成整版矩阵至少需要 33/37 次。依据[正式指导 §25.11](/Users/ruhonglin/lhz/HydraOcto/docs/implementation-guide.md)“额度不足……修订版及补验依当时实际授权另行预登记”，是否允许两侧各使用剩余额度，再追加最多 12 次真实执行（各侧累计上限 52 次），并各开启一次 60 分钟补验窗口，从首次补验执行起计时？继续使用原 GLM、DeepSeek 账号，会产生模型用量；历史调用、失败和原时钟全部保留，通过完整验收后才发布。';

async function fixture({count=3,revision=false,originalCount=0,unsafe,role='developer'}={}) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'hydra-extension-synthetic-'))),configRoot=join(dir,'config'),host=join(dir,'host');
  await mkdir(configRoot);await mkdir(host);let now=Date.parse('2030-01-02T00:00:00Z');
  const created='2030-01-01T00:00:00.000Z',ancestors=[],exceptions=[];
  async function artifacts(label,digest) {
    const candidate=join(dir,label);await mkdir(join(candidate,'dist'),{recursive:true});await mkdir(join(candidate,'scripts'));
    await writeFile(join(candidate,'scripts/verify-atomic-followup-project-final.mjs'),guard);await writeFile(join(candidate,'dist/main.js'),label);
    const product={};for(const group of ['server','shared','web']){await mkdir(join(candidate,group));await writeFile(join(candidate,group,'fixture.js'),'synthetic product');product[group+'/fixture.js']=sha('synthetic product');}
    const manifestPath=join(dir,label+'-source.json'),buildManifestPath=join(dir,label+'-build.json');
    await put(manifestPath,{candidate,identity:digest,files:{'scripts/verify-atomic-followup-project-final.mjs':sha(guard),...product}});
    await put(buildManifestPath,{candidate,sourceDigest:digest,files:{'dist/main.js':sha(label)}});return {candidate,manifestPath,buildManifestPath};
  }
  async function parent(index,number,kind) {
    const sourceDigest=String(index+1).repeat(64),a=await artifacts('parent-'+index,sourceDigest),ledgerPath=join(dir,'parent-'+index+'.json'),registrationPath=join(dir,'parent-'+index+'-registration.json'),run=join(dir,'old-run-'+index);await mkdir(run);
    await put(registrationPath,{...a,sourceDigest});
    const claim={stage:'25-D',role,sourceDigest,configRoot,registrationPath,registrationSha256:sha(await readFile(registrationPath)),ledgerPath,manifestSha256:sha(await readFile(a.manifestPath)),buildManifestSha256:sha(await readFile(a.buildManifestPath))};
    const id='attempt-'+index,caseId=kind==='guard'?'AF07-AF09-project-revision':'old-case-'+index;
    const priorCount=kind==='clock'?number:kind==='guard'?Math.max(0,number-2):0;
    const calls=Array.from({length:number},(_,j)=>({id:'parent-'+index+'-call-'+j,attemptId:j<priorCount?'prior-'+id:id,caseId:j<priorCount?'prior-case':caseId,status:'succeeded',teardown:'confirmed',acceptance:'accepted',startedAt:created,endedAt:created}));
    const attempt={id,caseId,run,finishedAt:created,safelyDrained:!kind,evidencePath:join(run,'result.json')};
    const attempts=priorCount?[{id:'prior-'+id,caseId:'prior-case',run:join(run,'prior'),finishedAt:created,safelyDrained:true},attempt]:[attempt];
    const ledger={...claim,...FINAL_LIMITS,calls,attempts,...(number||index&&originalCount?{startedAt:created}:{})};
    let suffix=role+'.json';
    if(index){const first=ancestors[0],prior=await read(first.ledger.path),revisionPath=join(dir,'revision.json');
      const m={kind:'same-budget-revision-v1',role,additionalCalls:0,additionalMs:0,parent:{ledgerPath:prior.ledgerPath,ledgerSha256:first.ledger.sha256},child:{ledgerPath}};await put(revisionPath,m);
      ledger.revision={kind:m.kind,manifestPath:revisionPath,manifestSha256:sha(await readFile(revisionPath)),parentLedgerPath:prior.ledgerPath,parentLedgerSha256:first.ledger.sha256,parentLockPath:first.lock.path,parentLockSha256:first.lock.sha256,inheritedCalls:prior.calls.length,originalStartedAt:prior.startedAt??null};claim.revision=ledger.revision;
      suffix=role+'-successor-'+sha(prior.ledgerPath)+'.json';}
    const hostPath=join(host,suffix),projectPath=join(configRoot,'.local-data/validation/chapter25/25-d-work/claims',suffix);await put(hostPath,claim);await put(projectPath,claim);
    let lock={path:ledgerPath+'.lock',absent:true};
    if(kind){await put(lock.path,{...claim,pid:2147483646,caseId,run});lock=await ref(lock.path);
      const refused={id:'unstarted-'+index,status:'failed',acceptance:'unknown',teardown:'unknown',error:kind==='clock'?'Scenario time reserve exhausted':'No consultation substituted for native project work'};
      if(kind==='clock')attempt.refusedAttempts=[{invocationId:refused.id,nativeStarted:false,reason:refused.error}];
      const own=calls.filter(c=>c.attemptId===id),actual=own.map(c=>({...c,finishedAt:c.endedAt})),native=own.flatMap(c=>[{invocationId:c.id,kind:'accepted'},{invocationId:c.id,kind:'process_exit',detail:{confirmed:true}}]),tools=own.map(c=>({invocationId:c.id,phase:'request',name:'fixture-tool'}));
      await put(attempt.evidencePath,{sourceDigest,run,caseId,safelyDrained:false,calls:own,rawEvents:native,actualTools:tools.map(({phase,...t})=>t)});await put(join(run,'detail.json'),{invocations:[...actual,refused]});
      const proof={kind:kind==='clock'?'clock-refusal-v1':'project-return-guard-v1',ancestorLedgerPath:ledgerPath,attemptId:id,invocationIds:[refused.id],result:await ref(attempt.evidencePath),detail:await ref(join(run,'detail.json'))};
      if(kind==='guard'){await writeFile(join(run,'native-events.jsonl'),native.map(JSON.stringify).join('\n')+'\n');await writeFile(join(run,'tools.jsonl'),tools.map(JSON.stringify).join('\n')+'\n');Object.assign(proof,{native:await ref(join(run,'native-events.jsonl')),tools:await ref(join(run,'tools.jsonl')),guardSource:await ref(join(a.candidate,'scripts/verify-atomic-followup-project-final.mjs'))});}
      exceptions.push(proof);
    }
    await put(ledgerPath,ledger);ancestors.push({ledger:await ref(ledgerPath),hostClaim:await ref(hostPath),projectClaim:await ref(projectPath),lock});return ledger;
  }
  await parent(0,revision?originalCount:count,revision?'clock':unsafe);
  if(revision)await parent(1,count-originalCount,unsafe);
  const a=await artifacts('child','a'.repeat(64)),registrationPath=join(dir,'registration.json'),ledgerPath=join(dir,'child-ledger.json'),extensionManifestPath=join(dir,'extension.json'),approvalPath=join(dir,'synthetic-approval.json');
  const registration={stage:'25-D',role,...a,sourceDigest:'a'.repeat(64),configRoot,ledgerPath,extensionManifestPath,...EXTENSION_LIMITS,
    identities:[{memberId:'claude',carrier:'claude-cli',model:'glm-5.3',auth:'api',accountId:'fixture'}],cases:['a','b','c'].map(id=>({id,kind:'fixture',boundary:'synthetic offline',prompts:['Synthetic task'],maxCalls:1,perCallMs:1000,settleMs:30_000,expected:['test'],allowedOperations:['none'],stopConditions:['cap']}))};
  await put(registrationPath,registration);
  const text='批准本合成测试所列追加额度。',origin={kind:'request_user_input_async',questionItemId:'["request_user_input_async","fixture-call",0]',questionText,answerText:text};
  await put(approvalPath,{role:'user',decision:'approved',text,origin,terms:EXTENSION_TERMS});
  const child={stage:'25-D',role,sourceDigest:registration.sourceDigest,configRoot,registrationPath,registrationSha256:sha(await readFile(registrationPath)),ledgerPath,manifestSha256:sha(await readFile(a.manifestPath)),buildManifestSha256:sha(await readFile(a.buildManifestPath)),...a};
  const manifest={kind:'explicit-budget-extension-v1',stage:'25-D',role,id:'synthetic-only',additionalCalls:12,maxCalls:52,windowMs:3_600_000,windowStarts:'first-extension-native',originalMaxMs:5_400_000,originalStartedAt:count?created:null,usedCalls:count,approval:{source:await ref(approvalPath),exactText:text,origin},child,ancestors,exceptions};await put(extensionManifestPath,manifest);
  for(const k of ['a','b','c'])await mkdir(join(dir,'run-'+k));
  const args=caseId=>({ledgerPath,registrationPath,sourceDigest:registration.sourceDigest,role,caseId,run:join(dir,'run-'+caseId),candidate:a.candidate,clock:()=>now,fixtureClaimRoot:host});
  const req=id=>({invocationId:id,followupPolicy:'atomic-followup-v1',member:{id:'claude',carrier:'claude-cli',model:'glm-5.3'},account:{id:'fixture',auth:'api'}});
  return {dir,host,registration,registrationPath,ledgerPath,extensionManifestPath,approvalPath,manifest,args,req,advance:ms=>now+=ms,now:()=>now,flush:()=>put(extensionManifestPath,manifest)};
}
async function end(b,id){await b.finishInvocation(id,{status:'succeeded',teardown:'confirmed'});await b.finish({safelyDrained:true,result:'passed',evidencePath:join(b.ledger.attempts.at(-1).run,'result.json')});await b.close();}
async function unchanged(f,action){const before=await Promise.all(f.manifest.ancestors.flatMap(a=>[a.ledger,a.hostClaim,a.projectClaim,...(a.lock.absent?[]:[a.lock])]).map(async r=>[r.path,sha(await readFile(r.path))]));await action();for(const[p,h]of before)assert.equal(sha(await readFile(p)),h);}

test('approval is required before any new ledger, claim, lock or directory writes',async()=>{
  const f=await fixture();await unlink(f.approvalPath);const before=await readdir(f.host);await assert.rejects(openFinalBudget(f.args('a')),/ENOENT/);assert.deepEqual(await readdir(f.host),before);await assert.rejects(readFile(f.ledgerPath),/ENOENT/);await assert.rejects(readFile(f.ledgerPath+'.lock'),/ENOENT/);
});
test('registration 52/60 alone is not an authorization',async()=>{const f=await fixture();delete f.registration.extensionManifestPath;await put(f.registrationPath,f.registration);await assert.rejects(openFinalBudget(f.args('a')));});
test('new window starts at first native call, original clock and raw ancestors remain unchanged',async()=>{
  const f=await fixture({revision:true,count:5});await unchanged(f,async()=>{const b=await openFinalBudget(f.args('a'));assert.equal(finalCallCount(b.ledger),5);assert.equal(b.ledger.windowStartedAt,undefined);assert.equal(b.ledger.startedAt,f.manifest.originalStartedAt);f.advance(94);await b.beforeInvocation(f.req('new-1'));assert.equal(b.ledger.windowStartedAt,new Date(f.now()).toISOString());await end(b,'new-1');f.advance(1000);const c=await openFinalBudget(f.args('b'));await c.beforeInvocation(f.req('new-2'));await end(c,'new-2');assert.equal(finalCallCount(c.ledger),7);assert.equal(c.ledger.startedAt,f.manifest.originalStartedAt);});
});
test('reviewed D-H05 keeps unknown refused dispatch and original lock, counts two actual calls only',async()=>{
  const f=await fixture({revision:true,count:2,unsafe:'guard'});await unchanged(f,async()=>{const b=await openFinalBudget(f.args('a'));assert.equal(finalCallCount(b.ledger),2);await b.beforeInvocation(f.req('new'));await end(b,'new');});
});
test('independent safely drained parent may have explicitly absent lock',async()=>{const f=await fixture({role:'independent'}),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('x'));await end(b,'x');});
for(const [name,change]of [
  ['missing affirmative approval',async f=>{const a=await read(f.approvalPath);a.decision='pending';await put(f.approvalPath,a);f.manifest.approval.source=await ref(f.approvalPath);} ],
  ['denied answer',async f=>{const a=await read(f.approvalPath);a.text='不批准';a.origin.answerText=a.text;await put(f.approvalPath,a);f.manifest.approval={source:await ref(f.approvalPath),exactText:a.text,origin:a.origin};}],
  ['changed approval bytes',async f=>{await writeFile(f.approvalPath,'changed');}],
  ['changed role',async f=>{f.manifest.role='independent';}],
  ['extra calls',async f=>{f.manifest.maxCalls=53;}],
  ['extra time',async f=>{f.manifest.windowMs=3_600_001;}],
  ['changed original time',async f=>{f.manifest.originalStartedAt=new Date().toISOString();}],
  ['discarded calls',async f=>{f.manifest.usedCalls=0;}],
  ['changed ancestor bytes',async f=>{await writeFile(f.manifest.ancestors[0].ledger.path,'{}');}],
  ['half ancestor claims',async f=>{await unlink(f.manifest.ancestors[0].projectClaim.path);} ],
  ['cycle',async f=>{f.manifest.ancestors.push(f.manifest.ancestors[0]);}],
  ['new candidate mismatch',async f=>{f.manifest.child.candidate=f.dir;}],
  ['unknown native release',async f=>{const a=f.manifest.ancestors[0],l=await read(a.ledger.path);l.calls[0].teardown='unknown';await put(a.ledger.path,l);a.ledger=await ref(a.ledger.path);} ],
  ['unfinished ancestor',async f=>{const a=f.manifest.ancestors[0],l=await read(a.ledger.path);delete l.attempts[0].finishedAt;await put(a.ledger.path,l);a.ledger=await ref(a.ledger.path);} ],
] )test('extension rejects '+name,async()=>{const f=await fixture();await change(f);await f.flush();await assert.rejects(openFinalBudget(f.args('a')));assert(!(await readdir(f.host)).some(n=>n.includes('-extension-')));});
test('cannot omit a claimed revision child or count its inherited field twice',async()=>{const f=await fixture({revision:true,count:2});f.manifest.ancestors.pop();f.manifest.exceptions=f.manifest.exceptions.filter(p=>p.kind==='clock-refusal-v1');f.manifest.usedCalls=0;await f.flush();await assert.rejects(openFinalBudget(f.args('a')),/absent artifact exists/);});
test('extension anchor cannot fork or be rebuilt after deleting half the claims',async()=>{const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('x'));await end(b,'x');f.manifest.id='another-grant';await f.flush();await assert.rejects(openFinalBudget(f.args('b')),/claim differs/);f.manifest.id='synthetic-only';await f.flush();const name=(await readdir(f.host)).find(n=>n.includes('-extension-'));await unlink(join(f.host,name));await assert.rejects(openFinalBudget(f.args('b')),/claim is missing/);});
test('extension window caps each admission, whole-scenario reservation, and completed elapsed time',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));f.advance(100);await b.beforeInvocation(f.req('x'));await end(b,'x');f.advance(3_570_001);await assert.rejects(openFinalBudget(f.args('b')),/shared time/);
  const g=await fixture(),c=await openFinalBudget(g.args('a'));g.advance(300001);await assert.rejects(c.beforeInvocation(g.req('late')),/setup/);assert.equal(c.ledger.windowStartedAt,undefined);await c.finish({safelyDrained:false,result:'refused',evidencePath:join(g.dir,'result.json')});await c.close();
  const h=await fixture(),d=await openFinalBudget(h.args('a'));await d.beforeInvocation(h.req('overrun'));h.advance(3_600_001);await d.finishInvocation('overrun',{status:'succeeded',teardown:'confirmed'});await assert.rejects(d.finish({safelyDrained:true,result:'passed',evidencePath:join(h.dir,'result.json')}),/window expired/);await d.close();assert.equal(d.ledger.attempts[0].budgetExceeded,'extension-window-expired');
});
test('52 is cumulative across all actual ancestral and new calls',()=>{
  const ledger={stage:'25-D',...EXTENSION_LIMITS,extension:{inheritedCalls:40},calls:Array.from({length:12},(_,i)=>({id:String(i)})),windowStartedAt:new Date(1000).toISOString()};
  assert.equal(finalCallCount(ledger),52);assert.throws(()=>validateFinalAdmission({ledger,scenario:{maxCalls:1,perCallMs:1000,settleMs:30000},attempt:{id:'n',deadlineMs:100000},now:2000}),/ceiling/);
});
test('guard proof rejects evidence of an uncounted real process, and cannot generalize other unknown exits',async()=>{
  const f=await fixture({count:2,unsafe:'guard'}),p=f.manifest.exceptions[0];await writeFile(p.native.path,(await readFile(p.native.path))+'{"invocationId":"unstarted-0","kind":"accepted"}\n');p.native=await ref(p.native.path);await f.flush();await assert.rejects(openFinalBudget(f.args('a')),/Uncounted/);
  const g=await fixture({count:2,unsafe:'guard'}),e=g.manifest.exceptions[0],d=await read(e.detail.path);d.invocations.at(-1).error='some other failure';await put(e.detail.path,d);e.detail=await ref(e.detail.path);await g.flush();await assert.rejects(openFinalBudget(g.args('a')));
});
test('zero-call history keeps its null original clock while only the supplement clock starts',async()=>{
  const f=await fixture({count:0,revision:true}),b=await openFinalBudget(f.args('a'));
  assert.equal(b.ledger.extension.originalStartedAt,null);assert.equal(b.ledger.startedAt,undefined);
  await b.beforeInvocation(f.req('first-ever'));await end(b,'first-ever');
  assert.equal(b.ledger.startedAt,undefined);assert.equal(b.ledger.windowStartedAt,new Date(f.now()).toISOString());assert.equal(finalCallCount(b.ledger),1);
});
test('a zero-call original may acquire its stage clock in its one same-budget child',async()=>{
  const f=await fixture({count:2,revision:true}),original=await read(f.manifest.ancestors[0].ledger.path),child=await read(f.manifest.ancestors[1].ledger.path);
  assert.equal(original.startedAt,undefined);assert.equal(child.revision.originalStartedAt,null);
  const b=await openFinalBudget(f.args('a'));assert.equal(b.ledger.startedAt,child.startedAt);await b.beforeInvocation(f.req('new'));await end(b,'new');
});
test('complete seven plus five ancestry inherits twelve actual calls while preserving both original failures',async()=>{
  const f=await fixture({revision:true,count:12,originalCount:7,unsafe:'guard'});
  await unchanged(f,async()=>{const b=await openFinalBudget(f.args('a'));assert.equal(b.ledger.extension.inheritedCalls,12);assert.equal(finalCallCount(b.ledger),12);assert.equal(b.ledger.extension.ancestors.length,2);await b.beforeInvocation(f.req('thirteenth'));await end(b,'thirteenth');assert.equal(finalCallCount(b.ledger),13);});
});
test('an extension is never an ancestor of another extension',async()=>{
  const f=await fixture(),a=f.manifest.ancestors[0],l=await read(a.ledger.path);l.extension={kind:'explicit-budget-extension-v1'};await put(a.ledger.path,l);a.ledger=await ref(a.ledger.path);await f.flush();await assert.rejects(openFinalBudget(f.args('a')),/cannot be extended again/);
});
test('calls are unique across every ancestor and cannot relaunch an inherited invocation',async()=>{
  const f=await fixture({count:3}),b=await openFinalBudget(f.args('a'));await assert.rejects(b.beforeInvocation(f.req('parent-0-call-0')),/same invocation twice/);assert.equal(b.ledger.calls.length,0);assert.equal(b.ledger.windowStartedAt,undefined);await b.finish({safelyDrained:false,result:'refused',evidencePath:join(f.dir,'refused.json')});await b.close();
  const g=await fixture(),a=g.manifest.ancestors[0],l=await read(a.ledger.path);l.calls.push({...l.calls[0]});await put(a.ledger.path,l);a.ledger=await ref(a.ledger.path);await g.flush();await assert.rejects(openFinalBudget(g.args('a')),/Duplicate ancestor invocation/);
});
test('a live ancestor process cannot be inherited even with terminal summary records',async()=>{
  const f=await fixture({count:2,unsafe:'guard'}),a=f.manifest.ancestors[0],l=await read(a.lock.path);l.pid=process.pid;await put(a.lock.path,l);a.lock=await ref(a.lock.path);await f.flush();await assert.rejects(openFinalBudget(f.args('a')),/still alive/);
});
test('neither half of an extension claim may be deleted and silently reconstructed',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('done'));await end(b,'done');const name=(await readdir(f.host)).find(n=>n.includes('-extension-')),host=await read(join(f.host,name)),p=join(host.configRoot,'.local-data/validation/chapter25/25-d-work/claims',name);await unlink(p);await assert.rejects(openFinalBudget(f.args('b')),/claim is missing/);
});
test('old approval bytes and extension manifest cannot change after an anchor is claimed',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('done'));await end(b,'done');const a=await read(f.approvalPath);a.origin.questionItemId='["request_user_input_async","another-fixture-call",0]';await put(f.approvalPath,a);f.manifest.approval.source=await ref(f.approvalPath);f.manifest.approval.origin=a.origin;await f.flush();await assert.rejects(openFinalBudget(f.args('b')),/claim differs/);
});
test('an unrelated yes plus locally asserted budget terms cannot authorize this supplement',async()=>{
  const f=await fixture(),a=await read(f.approvalPath);a.text='yes';a.origin.answerText='yes';a.origin.questionText='Export the report as CSV?';await put(f.approvalPath,a);f.manifest.approval={source:await ref(f.approvalPath),exactText:a.text,origin:a.origin};await f.flush();await assert.rejects(openFinalBudget(f.args('a')),/reviewed 12\/52\/60 question/);assert(!(await readdir(f.host)).some(n=>n.includes('-extension-')));await assert.rejects(readFile(f.ledgerPath),/ENOENT/);
});
test('whole-case capacity is checked against 52 before any native invocation',async()=>{
  const f=await fixture({count:40}),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('one'));await end(b,'one');
  const l=await read(f.ledgerPath);for(let i=0;i<11;i++)l.calls.push({...l.calls[0],id:'synthetic-consumed-'+i});await put(f.ledgerPath,l);assert.equal(finalCallCount(l),52);await assert.rejects(openFinalBudget(f.args('b')),/Reserve all scenario executions/);
});
test('settlement after the reserved scenario deadline fails even before the shared hour ends',async()=>{
  const f=await fixture(),b=await openFinalBudget(f.args('a'));await b.beforeInvocation(f.req('slow'));f.advance(31_001);await b.finishInvocation('slow',{status:'succeeded',teardown:'confirmed'});await assert.rejects(b.finish({safelyDrained:true,result:'passed',evidencePath:join(f.dir,'slow.json')}),/scenario window expired/);await b.close();assert.equal(b.ledger.attempts[0].budgetExceeded,'scenario-window-expired');
});
test('D-H05 native receipt, request facts, frozen guard and exact refusal remain required',async()=>{
  for(const kind of ['missing-exit','summary-tools','guard-after-budget','invented-clock-refusal']){
    const f=await fixture({count:2,unsafe:'guard'}),p=f.manifest.exceptions[0];
    if(kind==='missing-exit'){const n=(await readFile(p.native.path,'utf8')).trim().split('\n').map(JSON.parse).filter(x=>x.kind!=='process_exit');await writeFile(p.native.path,n.map(JSON.stringify).join('\n')+'\n');p.native=await ref(p.native.path);}
    if(kind==='summary-tools'){const r=await read(p.result.path);r.actualTools[0].name='different';await put(p.result.path,r);p.result=await ref(p.result.path);}
    if(kind==='guard-after-budget'){await writeFile(p.guardSource.path,guard.replace('const call=await budget.beforeInvocation(req);',''));p.guardSource=await ref(p.guardSource.path);}
    if(kind==='invented-clock-refusal')p.kind='clock-refusal-v1';
    await f.flush();await assert.rejects(openFinalBudget(f.args('a')),kind);
  }
});

async function repairFixture(){
  const f=await fixture({count:12,originalCount:7,revision:true,unsafe:'guard'});
  for(const id of ['a','b','c']){const b=await openFinalBudget(f.args(id));await b.beforeInvocation(f.req('extension-'+id));await end(b,'extension-'+id);}
  const parent=await read(f.ledgerPath),candidate=join(f.dir,'repair-candidate');await cp(f.registration.candidate,candidate,{recursive:true});
  const sourceDigest='b'.repeat(64),manifestPath=join(f.dir,'repair-source.json'),buildManifestPath=join(f.dir,'repair-build.json'),supplementRevisionManifestPath=join(f.dir,'repair-manifest.json'),ledgerPath=join(f.dir,'repair-ledger.json'),registrationPath=join(f.dir,'repair-registration.json');
  const source=await read(f.registration.manifestPath),build=await read(f.registration.buildManifestPath);source.candidate=candidate;source.identity=sourceDigest;build.candidate=candidate;build.sourceDigest=sourceDigest;
  const revisedGuard=guard+'// acceptance harness only repair\n';await writeFile(join(candidate,'scripts/verify-atomic-followup-project-final.mjs'),revisedGuard);source.files['scripts/verify-atomic-followup-project-final.mjs']=sha(revisedGuard);
  await put(manifestPath,source);await put(buildManifestPath,build);
  const registration={...f.registration,candidate,sourceDigest,manifestPath,buildManifestPath,ledgerPath,supplementRevisionManifestPath};delete registration.extensionManifestPath;await put(registrationPath,registration);
  const child={stage:'25-D',role:registration.role,sourceDigest,configRoot:registration.configRoot,registrationPath,registrationSha256:sha(await readFile(registrationPath)),ledgerPath,manifestSha256:sha(await readFile(manifestPath)),buildManifestSha256:sha(await readFile(buildManifestPath)),candidate,manifestPath,buildManifestPath};
  const suffix=(await readdir(f.host)).find(p=>p.includes('-extension-'));
  const manifest={kind:'same-extension-repair-v1',stage:'25-D',role:registration.role,id:'synthetic-repair',reason:'acceptance-harness-contract-fix',additionalCalls:0,additionalMs:0,maxCalls:52,windowMs:3600000,usedCalls:15,originalStartedAt:parent.startedAt,windowStartedAt:parent.windowStartedAt,
    parent:{ledger:await ref(f.ledgerPath),hostClaim:await ref(join(f.host,suffix)),projectClaim:await ref(join(registration.configRoot,'.local-data/validation/chapter25/25-d-work/claims',suffix)),lock:{path:f.ledgerPath+'.lock',absent:true}},child};await put(supplementRevisionManifestPath,manifest);await mkdir(join(f.dir,'repair-run'));
  const args={ledgerPath,registrationPath,sourceDigest,role:registration.role,caseId:'a',run:join(f.dir,'repair-run'),candidate,clock:f.now,fixtureClaimRoot:f.host};
  return {...f,parent,repairManifest:manifest,repairRegistration:registration,repairArgs:args,flushRepair:()=>put(supplementRevisionManifestPath,manifest)};
}
test('one harness repair inherits fifteen actual calls and both clocks without changing historical records',async()=>{
  const f=await repairFixture(),old=await readFile(f.ledgerPath),b=await openFinalBudget(f.repairArgs);
  assert.equal(finalCallCount(b.ledger),15);assert.equal(b.ledger.extension.inheritedCalls,12);assert.equal(b.ledger.supplementRevision.inheritedCalls,15);assert.equal(b.ledger.windowStartedAt,f.parent.windowStartedAt);assert.equal(b.ledger.startedAt,f.parent.startedAt);
  f.advance(94);await b.beforeInvocation(f.req('sixteenth'));await end(b,'sixteenth');assert.equal(finalCallCount(b.ledger),16);assert.equal(b.ledger.windowStartedAt,f.parent.windowStartedAt);assert.deepEqual(await readFile(f.ledgerPath),old);
  await assert.rejects(openFinalBudget(f.args('a')),/repair successor/);
});
for(const [name,change]of [
  ['extra quota',f=>{f.repairManifest.maxCalls=53;}],['extra time',f=>{f.repairManifest.windowMs=3600001;}],['new supplement clock',f=>{f.repairManifest.windowStartedAt=new Date().toISOString();}],['new original clock',f=>{f.repairManifest.originalStartedAt=null;}],['discarded calls',f=>{f.repairManifest.usedCalls=12;}],
  ['unknown native exit',async f=>{const p=await read(f.ledgerPath);p.calls[0].teardown='unknown';await put(f.ledgerPath,p);f.repairManifest.parent.ledger=await ref(f.ledgerPath);}],
  ['unfinished parent',async f=>{const p=await read(f.ledgerPath);p.attempts[0].safelyDrained=false;await put(f.ledgerPath,p);f.repairManifest.parent.ledger=await ref(f.ledgerPath);}],
  ['half parent claim',async f=>{await unlink(f.repairManifest.parent.hostClaim.path);}],
  ['edited ancestry',async f=>{await writeFile(f.manifest.ancestors[0].ledger.path,'{}');}],
  ['second repair',async f=>{const p=await read(f.ledgerPath);p.supplementRevision={kind:'same-extension-repair-v1'};await put(f.ledgerPath,p);f.repairManifest.parent.ledger=await ref(f.ledgerPath);}],
  ['live parent process',async f=>{const claim=await read(f.repairManifest.parent.hostClaim.path);await put(f.ledgerPath+'.lock',{...claim,pid:process.pid});f.repairManifest.parent.lock=await ref(f.ledgerPath+'.lock');}],
])test('supplement repair rejects '+name,async()=>{const f=await repairFixture();await change(f);await f.flushRepair();await assert.rejects(openFinalBudget(f.repairArgs));assert(!(await readdir(f.host)).some(p=>p.includes('-supplement-repair-')));});
test('supplement repair cannot change preregistered identity or cases',async()=>{
  for(const key of ['identities','hostClaudeBinary','vmConfigPath','vmConfigSha256','cases']){const f=await repairFixture();f.repairRegistration[key]=key==='cases'?[]:key==='identities'?[{...f.repairRegistration.identities[0],model:'different'}]:'different';await put(f.repairArgs.registrationPath,f.repairRegistration);f.repairManifest.child.registrationSha256=sha(await readFile(f.repairArgs.registrationPath));await f.flushRepair();await assert.rejects(openFinalBudget(f.repairArgs));}
});
test('supplement repair cannot change frozen product or build bytes even with updated manifests',async()=>{
  for(const target of ['server/fixture.js','dist/main.js']){const f=await repairFixture(),r=f.repairRegistration,mp=target.startsWith('dist/')?r.buildManifestPath:r.manifestPath,m=await read(mp);await writeFile(join(r.candidate,target),'changed');m.files[target]=sha('changed');await put(mp,m);f.repairManifest.child[target.startsWith('dist/')?'buildManifestSha256':'manifestSha256']=sha(await readFile(mp));await f.flushRepair();await assert.rejects(openFinalBudget(f.repairArgs),/cannot change/);}
});
test('supplement repair anchor forbids forks and a missing half cannot reopen the original budget',async()=>{
  const f=await repairFixture(),b=await openFinalBudget(f.repairArgs);await b.beforeInvocation(f.req('repair'));await end(b,'repair');f.repairManifest.id='fork';await f.flushRepair();await assert.rejects(openFinalBudget(f.repairArgs),/claim differs/);f.repairManifest.id='synthetic-repair';await f.flushRepair();const suffix=(await readdir(f.host)).find(p=>p.includes('-supplement-repair-'));await unlink(join(f.host,suffix));await assert.rejects(openFinalBudget(f.repairArgs),/claim is missing/);await assert.rejects(openFinalBudget(f.args('a')),/repair successor/);
});
test('supplement repair keeps the existing hour and all-call ceiling',async()=>{
  const f=await repairFixture();f.advance(3600001);await assert.rejects(openFinalBudget(f.repairArgs),/window expired/);
  const g=await repairFixture();g.advance(3570001);await assert.rejects(openFinalBudget(g.repairArgs),/shared time/);
  const l={...EXTENSION_LIMITS,stage:'25-D',extension:{inheritedCalls:12},supplementRevision:{inheritedCalls:15},windowStartedAt:new Date(1000).toISOString(),calls:Array.from({length:37},(_,i)=>({id:String(i)}))};assert.equal(finalCallCount(l),52);assert.throws(()=>validateFinalAdmission({ledger:l,scenario:{maxCalls:1,perCallMs:1000,settleMs:30000},attempt:{id:'next',deadlineMs:100000},now:2000}),/ceiling/);
});

async function legacyMainFixture(){
  const f=await fixture({count:3,unsafe:'clock',role:'independent'}),a=f.manifest.ancestors[0],p=f.manifest.exceptions[0],l=await read(a.ledger.path),r=await read(p.result.path),d=await read(p.detail.path),prior=await read(l.registrationPath),source=await read(prior.manifestPath);
  const id=p.invocationIds[0];l.attempts.at(-1).caseId='AF-01';r.caseId='AF-01';delete r.rawEvents;delete r.actualTools;Object.assign(r,{automatedChecks:'failed',lockRetained:true,failure:'Validation admission refused',budgetRefusals:[{id,error:'Scenario time reserve exhausted'}]});
  d.evidence=[{invocationId:id,kind:'prepared',detail:{}},{invocationId:id,kind:'exposed',detail:{providerAcceptance:false}}];await put(p.result.path,r);await put(p.detail.path,d);p.result=await ref(p.result.path);p.detail=await ref(p.detail.path);
  const driver=join(prior.candidate,'scripts/verify-atomic-followup-final.mjs'),budget=join(prior.candidate,'scripts/atomic-followup-final-budget.mjs');
  await writeFile(driver,'await budget.beforeInvocation(req); proof.calls.push(call); await native.invoke(observed);');await writeFile(budget,'beforeInvocation: req=>{ validateFinalAdmission({ledger,scenario,attempt,now:clock()}); ledger.calls.push(call); /* nativeStarted:false */ }');
  source.files['scripts/verify-atomic-followup-final.mjs']=sha(await readFile(driver));source.files['scripts/atomic-followup-final-budget.mjs']=sha(await readFile(budget));await put(prior.manifestPath,source);l.manifestSha256=sha(await readFile(prior.manifestPath));
  for(const key of ['hostClaim','projectClaim','lock']){const v=await read(a[key].path);v.manifestSha256=l.manifestSha256;if(key==='lock')v.caseId='AF-01';await put(a[key].path,v);a[key]=await ref(a[key].path);}
  await put(a.ledger.path,l);a.ledger=await ref(a.ledger.path);
  p.legacyMain={kind:'legacy-main-pre-native-v1',driver:await ref(driver),budget:await ref(budget),absent:['native-events.jsonl','tools.jsonl','input-'+id+'.json'].map(name=>({path:join(l.attempts.at(-1).run,name),absent:true}))};await f.flush();return f;
}
test('legacy main missing arrays require frozen pre-native source ordering and explicitly absent raw files',async()=>{
  const f=await legacyMainFixture();await unchanged(f,async()=>{const b=await openFinalBudget(f.args('a'));assert.equal(finalCallCount(b.ledger),3);await b.beforeInvocation(f.req('legacy-new'));await end(b,'legacy-new');});
});
for(const [name,mutate]of [
  ['no layout proof',f=>{delete f.manifest.exceptions[0].legacyMain;}],
  ['native acceptance evidence',async f=>{const p=f.manifest.exceptions[0],d=await read(p.detail.path);d.evidence.push({invocationId:p.invocationIds[0],kind:'accepted'});await put(p.detail.path,d);p.detail=await ref(p.detail.path);} ],
  ['unexpected native log',async f=>{await writeFile(f.manifest.exceptions[0].legacyMain.absent[0].path,'{}');}],
  ['only one missing array',async f=>{const p=f.manifest.exceptions[0],r=await read(p.result.path);r.rawEvents=[];await put(p.result.path,r);p.result=await ref(p.result.path);} ],
  ['different refusal identity',async f=>{const p=f.manifest.exceptions[0],r=await read(p.result.path);r.budgetRefusals[0].id='different';await put(p.result.path,r);p.result=await ref(p.result.path);} ],
  ['edited frozen driver',async f=>{await writeFile(f.manifest.exceptions[0].legacyMain.driver.path,'await native.invoke(req)');} ],
])test('legacy missing arrays reject '+name,async()=>{const f=await legacyMainFixture();await mutate(f);await f.flush();await assert.rejects(openFinalBudget(f.args('a')));assert(!(await readdir(f.host)).some(n=>n.includes('-extension-')));});
