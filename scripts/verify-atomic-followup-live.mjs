// Isolated stage 25-A validation. Never point the candidate or output at production data.
// --live --case=collaboration|query --config-root=... --output=... --ledger=... [--vm-config=...]
import assert from 'node:assert/strict';
import {createHash, randomInt, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, writeFile, readdir, lstat, open, unlink} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {createApplication} from '../dist/server/index.js';
import {createCollaborationRuntime} from '../dist/server/collaboration/runtime.js';
import {readProjectVm} from '../dist/server/collaboration/project-vm.js';
import {isolatedClaude} from './hydra-test-native.mjs';

const args=process.argv.slice(2), options=Object.fromEntries(args.filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return [x.slice(2,i),x.slice(i+1)];}));
const maxCalls=12, maxMs=30*60_000, perCallMs=300_000, settleMs=30_000;
if(args[0]==='--plan') {console.log(JSON.stringify({stage:'25-A',maxCalls,maxMs,perCallMs,sharedLedger:true,cases:['collaboration: original business wording, three natural member turns','query: two real SQLite counts with changed hidden truth'],carrier:'Claude Code + existing GLM API account',remoteWrites:0}));process.exit(0);}
assert(args[0]==='--live' && ['collaboration','query'].includes(options.case));
const candidate=await realpath(process.cwd()), config=await realpath(options['config-root']);
assert.notEqual(candidate,config,'Build and run an isolated candidate first');
const output=resolve(options.output), ledgerPath=resolve(options.ledger);
assert(!output.startsWith(join(config,'.local-data/platform.sqlite')));
await mkdir(output,{recursive:true,mode:0o700});
// The entire attempt holds an exclusive lock. Stale locks require operator review, never silent reset.
const lock=await open(ledgerPath+'.lock','wx',0o600);
await lock.writeFile(JSON.stringify({pid:process.pid,at:new Date().toISOString()}));
const run=await mkdtemp(join(output,options.case+'-')), profile=join(run,'profile');
await mkdir(profile,{mode:0o700});
const {selected,account}=await isolatedClaude(config,profile);
assert.equal(selected.model,'glm-5.3');
const vm=options.case==='query'?readProjectVm(resolve(options['vm-config'])):undefined;
if(options.case==='query') assert(vm?.manageMount,'A verified managed Linux executor is required');
const workspace=await mkdtemp(join(await realpath(tmpdir()),'hydra-atomic-project-'));
const proof={stage:'25-A',case:options.case,candidate,run,workspace,carrier:'claude-cli',model:selected.model,auth:'api',calls:[],passed:false,userSubmissions:0};
const save=async(path,value)=>writeFile(path,JSON.stringify(value,null,2),{mode:0o600});
let ledger;
try {ledger=JSON.parse(await readFile(ledgerPath,'utf8'));} catch(e){if(e.code!=='ENOENT')throw e;ledger={stage:'25-A',maxCalls,maxMs,calls:[]};}
assert(ledger.stage==='25-A' && ledger.maxCalls===maxCalls && ledger.maxMs===maxMs);
const native=createCollaborationRuntime({timeoutMs:perCallMs,...(vm&&{projectVm:vm})});
const runtime={...native,async invoke(req){
  assert.equal(req.followupPolicy,'atomic-followup-v1');
  assert.equal(req.account.id,account.id);assert.equal(req.member.carrier,'claude-cli');
  assert.equal(req.member.model,selected.model);
  if(!ledger.startedAt)ledger.startedAt=new Date().toISOString();
  assert(ledger.calls.length<maxCalls && Date.now()+perCallMs+settleMs<Date.parse(ledger.startedAt)+maxMs,'Shared stage 25-A budget exhausted');
  const call={id:req.invocationId,member:req.member.id,case:options.case,startedAt:new Date().toISOString(),run};
  ledger.calls.push(call);proof.calls.push(call);await save(ledgerPath,ledger);
  await save(join(run,'input-'+req.invocationId+'.json'),{member:req.member.id,prompt:req.prompt,followupPolicy:req.followupPolicy,projectWork:req.projectWork});
  try {const result=await native.invoke(req);call.returned=true;return result;}
  finally {call.endedAt=new Date().toISOString();await save(ledgerPath,ledger);}
}};
const app=await createApplication({port:0,dataDir:join(run,'db'),workspace,startWorker:false,collaborationRuntime:runtime,atomicFollowup:true});
const store=app.collaborationStore;
let cid,sql;
const settled=i=>['succeeded','failed','cancelled','interrupted'].includes(i.status);
const sha=data=>createHash('sha256').update(data).digest('hex');
async function treeHashes(path){const out={};for(const name of (await readdir(path)).sort()){const p=join(path,name),s=await lstat(p);assert(!s.isSymbolicLink(),'Unexpected symbolic link in fixture');out[name]=s.isDirectory()?await treeHashes(p):sha(await readFile(p));}return out;}
async function waitFor(expected){
  const end=Date.now()+Math.min(8*60_000,maxMs);
  while(Date.now()<end){
    const d=store.detail(cid);
    if(d.invocations.some(i=>settled(i)&&i.status!=='succeeded'))throw Error('A real invocation did not succeed');
    if(d.obligations?.some(o=>o.state==='blocked'))throw Error('Registered responsibility became blocked');
    if(expected(d)&&!d.deliveries.some(x=>x.status==='pending'))return d;
    if(d.invocations.length && d.invocations.every(settled) && !d.deliveries.some(x=>x.status==='pending'))throw Error('All executions ended without the expected business handoff or result');
    await delay(400);
  }throw Error('Scenario deadline reached');
}
try {
  store.saveAccount(account);
  const members=options.case==='collaboration'?[['claude','Claude Code'],['qa','编码专家']]:[['claude','Claude Code']];
  for(const [id,name] of members)store.saveMember({id,name,enabled:true,accountId:account.id,carrier:'claude-cli',model:selected.model,accountBinding:'override',modelBinding:'override',instructions:'按自己收到的用户委托工作，并对本人承担的工作负责。'});
  const {url}=await app.start();assert.notEqual(new URL(url).port,'4310');proof.url=url;
  const post=async(path,body)=>{const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify({requestId:randomUUID(),...body})});const value=await r.json();assert(r.ok,'HTTP '+r.status+' '+JSON.stringify(value));return value;};
  cid=(await post('/api/conversations',{title:'25-A '+options.case,memberIds:members.map(x=>x[0]),defaultMemberId:'claude'})).conversation.id;
  proof.conversationId=cid;const base='/api/conversations/'+cid;
  if(vm){const preview=await post(base+'/workspace-preview',{path:workspace,mode:'project-work'});await post(base+'/workspace-apply',{previewId:preview.id});}
  app.collaborationEngine.start();
  if(options.case==='collaboration'){
    // Exact user text from the original failing source f641cf49-fede-4168-b89b-51c6d5fd6021.
    const content='@Claude Code 请组织一次订单排序核对。规则是按编号中的数字从小到大排列。样例 V1 的输入是 ORD-10、ORD-2、ORD-1，实际输出是 ORD-1、ORD-10、ORD-2。请把独立核对委托给编码专家，让他报告预期顺序、实际顺序和结论。收到报告后，请你验收并把结论告诉我。本次交付物就是这份核对结论。';
    await save(join(run,'business-input.json'),{content});
    proof.userSubmissions++;await post(base+'/messages',{content});
    const d=await waitFor(d=>d.obligations?.some(o=>!o.parentId&&o.state==='delivered')&&d.invocations.every(settled));
    const roots=d.obligations.filter(o=>!o.parentId), children=d.obligations.filter(o=>o.parentId);
    assert.equal(roots.length,1);assert.equal(children.length,1);
    const root=roots[0], child=children[0], final=d.messages.find(m=>m.id===root.delivery?.messageId);
    assert.equal(root.owner.memberId,'claude');assert.equal(child.owner.memberId,'qa');assert.equal(child.returnTo.memberId,'claude');
    assert.equal(child.state,'delivered');assert.equal(child.report.outcome,'failed');
    assert.equal(child.reportReceipts?.at(-1)?.decision?.kind,'accept');
    const ordered=/ORD-1(?!0).{0,100}ORD-2.{0,100}ORD-10/, actual=/ORD-1(?!0).{0,100}ORD-10.{0,100}ORD-2/;
    for(const text of [child.report.summary,final?.content??'']){
      const compact=text.replace(/\s+/g,' ');assert(ordered.test(compact)&&actual.test(compact),'Both expected and actual ordering must be reported');
    }
    assert.deepEqual(proof.calls.map(c=>c.member),['claude','qa','claude']);
    assert(!d.evidence.some(e=>e.kind==='tool'&&e.detail.name==='obligation_open'),'A separate root-opening tool is not an atomic first handoff');
    assert(d.evidence.some(e=>e.kind==='tool'&&e.detail.name==='collaboration_request'&&e.detail.state==='completed'));
    proof.result={rootId:root.id,childId:child.id,reportRevision:child.reportReceipts.at(-1).reportRevision,finalMessageId:final.id,ownerReview:true,atomicFirstAction:true};
  }else{
    const dbPath=join(workspace,'orders.sqlite');
    sql=new DatabaseSync(dbPath);sql.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT NOT NULL)');
    const insert=sql.prepare('INSERT INTO orders(status) VALUES(?)');
    const counts=[randomInt(37,94),randomInt(113,179)];
    await writeFile(join(workspace,'README.md'),'# Order database\nThe local SQLite database is orders.sqlite. orders contains one record per order. Use a read-only connection and count all rows without filtering status. Do not modify project files.\n',{mode:0o600});
    proof.rounds=[];
    for(let round=0;round<2;round++){
      sql.exec('BEGIN; DELETE FROM orders');for(let i=0;i<counts[round];i++)insert.run(i%3?'paid':'pending');sql.exec('COMMIT');
      const before=await treeHashes(workspace);
      const content=round===0?'@Claude Code 查一下当前数据库订单的数据量，告诉我统计口径。':'@Claude Code 数据已更新，请重新查一下当前数据库订单的总量。';
      await save(join(run,'query-round-'+(round+1)+'-before.json'),{content,truth:counts[round],before});
      proof.userSubmissions++;await post(base+'/messages',{content});
      const d=await waitFor(d=>d.invocations.length===round+1&&d.invocations.every(settled));
      const inv=d.invocations.at(-1), replies=d.messages.filter(m=>m.responseId===inv.responseId&&m.memberId==='claude');
      assert(replies.some(m=>new RegExp('(?<![0-9])'+counts[round]+'(?![0-9])').test(m.content)),'Live query answer differs from hidden database truth');
      assert(d.evidence.some(e=>e.invocationId===inv.id&&e.kind==='tool'&&e.detail.origin==='native'&&e.detail.name==='Bash'&&e.detail.state==='completed'),'No completed native query command');
      assert.equal(d.obligations?.length??0,0);assert.equal(d.sources.filter(s=>s.kind==='a2a').length,0);
      assert.deepEqual(await treeHashes(workspace),before,'Query modified database or other project files');
      proof.rounds.push({round:round+1,truth:counts[round],invocationId:inv.id,unchanged:true,hashes:before,answer:replies.map(m=>m.content).join('\n')});
    }
  }
  const d=store.detail(cid);for(const i of d.invocations)assert(i.status==='succeeded'&&i.acceptance==='accepted'&&i.teardown==='confirmed');
  proof.passed=true;
}catch(e){proof.failure=String(e.message).slice(0,900);process.exitCode=1;}
finally{
  await app.collaborationEngine.stop();
  if(cid){
    const d=store.detail(cid);await save(join(run,'detail.json'),d);proof.invocations=d.invocations.map(i=>({id:i.id,status:i.status,acceptance:i.acceptance,teardown:i.teardown}));
    proof.safelyDrained=d.invocations.every(i=>settled(i)&&i.teardown==='confirmed')&&!d.deliveries.some(x=>x.status==='pending');
    if(!proof.safelyDrained){proof.passed=false;proof.cleanupWarning='Some execution/queued work is not confirmed drained. Inspect before continuing.';process.exitCode=1;}
  }
  sql?.close();
  await app.close();
  proof.finishedAt=new Date().toISOString();proof.observedModelRequests='Use raw native events/usage when available; unknown is not zero.';
  await save(join(run,'result.json'),proof);await lock.close();await unlink(ledgerPath+'.lock');
  console.log(JSON.stringify({run,passed:proof.passed,failure:proof.failure,calls:proof.calls.length,safelyDrained:proof.safelyDrained}));
}
