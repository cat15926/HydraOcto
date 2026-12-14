// From an isolated built copy only. No external deployment or access to business conversations.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createApplication} from '../dist/server/index.js';
import {createCollaborationRuntime} from '../dist/server/collaboration/runtime.js';
import {isolatedClaude} from './hydra-test-native.mjs';

const [mode,configPath,outputPath]=process.argv.slice(2);
const content='@方案负责人 请为测试门店起草一份两日配送方案，初稿按业务方给的每天 50 单写，标为 V1。两天共需配送 100 单，但仓库第一天最多发 40 单，第二天最多发 65 单。请把完整初稿交给独立评审员，核算每天的差额、指出必改项并给出建议。请你验收他的报告，结合评审意见修订，向我交付包含每天数量、合计和修订理由的 V2 定稿。在开始和关键节点简短说明进展。只需在会话里完成。';
if(mode==='--plan'){ console.log(content);process.exit(0); }
assert(mode==='--live-glm'&&configPath&&outputPath,'Explicit --live-glm <configuration root> <validation output directory> required');
const config=await realpath(configPath),candidate=await realpath(process.cwd());
assert.notEqual(config,candidate);
const output=resolve(outputPath);
await mkdir(output,{recursive:true,mode:0o700});
const run=await mkdtemp(join(output,'glm-')),profile=join(run,'profile');
await mkdir(profile,{mode:0o700});
const {selected,account}=await isolatedClaude(config,profile);
assert.equal(selected.model,'glm-5.3');
const workspace=await mkdtemp(join(await realpath(tmpdir()),'adaptive-glm-work-'));
const save=(name,data)=>writeFile(join(run,name+'.json'),JSON.stringify(data,null,2),{mode:0o600});
const proof={candidate,model:selected.model,run,workspace,content,calls:[],passed:false};
const native=createCollaborationRuntime();
const runtime={...native,async invoke(req){
  assert.equal(req.account.id,account.id);
  assert.equal(req.account.baseUrl,'https://open.bigmodel.cn/api/anthropic');
  assert.equal(req.account.apiKeyEnv,'COLLAB_GLM_API_KEY');
  assert.equal(req.member.carrier,'claude-cli');
  assert.equal(req.member.model,selected.model);
  assert.equal(req.progressPolicy,'adaptive-v1');
  assert.equal(req.executionClosePolicy,'drain-v1');
  assert.equal(req.followupPolicy,'atomic-followup-v1');
  const call={id:req.invocationId,member:req.member.id,at:new Date().toISOString()};
  proof.calls.push(call);
  await save('start-'+call.id,call);
  console.log(JSON.stringify(call));
  try { return await native.invoke(req); }
  finally {call.ended=new Date().toISOString();await save('end-'+call.id,call);}
}};
const app=await createApplication({port:0,dataDir:join(run,'db'),workspace,startWorker:false,collaborationRuntime:runtime,atomicFollowup:true});
const store=app.collaborationStore,settled=i=>['succeeded','failed','cancelled','interrupted'].includes(i.status);
let id;
console.log(run);
try{
  store.saveAccount(account);
  for(const [memberId,name] of [['claude','方案负责人'],['qa','独立评审员']])
    store.saveMember({id:memberId,name,enabled:true,carrier:'claude-cli',accountId:account.id,model:selected.model,effort:'low',
      accountBinding:'override',modelBinding:'override',instructions:'按自己收到的业务委托工作，并对本人承担的工作负责。'});
  const {url}=await app.start();assert.notEqual(new URL(url).port,'4310');
  const post=async(path,body)=>{
    const r=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken},body:JSON.stringify({requestId:randomUUID(),...body})});
    assert(r.ok,'HTTP '+r.status);return r.json();
  };
  id=(await post('/api/conversations',{title:'配送评审与修订',memberIds:['claude','qa'],defaultMemberId:'claude'})).conversation.id;
  proof.conversation=id;
  await save('case',proof);
  app.collaborationEngine.start();
  await post('/api/conversations/'+id+'/messages',{content});
  const begin=Date.now();
  for(;;){
    await delay(500);
    const d=store.detail(id);
    if(d.invocations.some(i=>settled(i)&&i.status!=='succeeded'))throw Error('Member execution failed');
    if(d.invocations.length&&d.invocations.every(settled)&&!d.deliveries.some(x=>x.status==='pending'))break;
    assert(Date.now()-begin<30*60_000,'Validation time window ended');
  }
  const d=store.detail(id);
  const roots=d.obligations.filter(o=>!o.parentId),children=d.obligations.filter(o=>o.parentId);
  assert.equal(roots.length,1);assert.equal(children.length,1);
  const [root]=roots,[child]=children;
  assert.equal(root.owner.memberId,'claude');assert.equal(child.owner.memberId,'qa');
  assert.equal(child.parentId,root.id);assert.equal(child.returnTo.memberId,'claude');
  assert.equal(child.state,'delivered');assert.equal(root.state,'delivered');
  assert.equal(child.report.outcome,'failed');
  const receipt=child.reportReceipts.at(-1);
  assert.equal(receipt.decision.kind,'accept');
  const report=[child.report.summary,child.report.content,...child.report.findings??[]].join(' ');
  assert.match(report,/10|十/);
  const final=d.messages.find(m=>m.id===root.delivery?.messageId);
  assert.equal(final.memberId,'claude');
  for(const word of ['40','60','100','V2'])assert(final.content.toUpperCase().includes(word),'Final missing '+word);
  assert(d.invocations.every(i=>i.status==='succeeded'&&i.acceptance==='accepted'&&i.teardown==='confirmed'));
  assert(proof.calls.some(c=>c.member==='qa')&&proof.calls.at(-1).member==='claude');
  assert(d.evidence.some(e=>e.detail.observation==='work_progress'),'No public milestone received');
  proof.result={root:root.id,child:child.id,revision:receipt.reportRevision,delivery:final.id};
  proof.passed=true;
}catch(error){proof.failure=String(error.message).slice(0,300);process.exitCode=1;}
finally{
  await app.collaborationEngine.stop();
  if(id){
    const d=store.detail(id);await save('detail',d);
    proof.invocations=d.invocations.map(i=>({id:i.id,status:i.status,acceptance:i.acceptance,teardown:i.teardown}));
    proof.safelyDrained=d.invocations.every(i=>settled(i)&&i.teardown==='confirmed')&&!d.deliveries.some(x=>x.status==='pending');
    if(!proof.safelyDrained){proof.passed=false;process.exitCode=1;}
  }
  await app.close();
  await save('result',proof);
  console.log(JSON.stringify({run,passed:proof.passed,drained:proof.safelyDrained,failure:proof.failure,calls:proof.calls.length}));
}
