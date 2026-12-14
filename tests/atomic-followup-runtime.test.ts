import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RuntimeEvent, RuntimeRequest } from '../shared/collaboration.js';
import { AppError, Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { assembleContext } from '../server/collaboration/context.js';
import { supportsAtomicFollowup } from '../server/collaboration/obligation-tools.js';
import { executeTool, runtimeToolErrorText, runtimeTools } from '../server/collaboration/runtime-common.js';
import { createCollaborationRuntime } from '../server/collaboration/runtime.js';

// Protocol fixtures below exercise real local child processes and MCP/RPC loops.
// They are deterministic transport evidence, not real model-selection acceptance.
function request(extra: Partial<RuntimeRequest> = {}): RuntimeRequest {
  return {invocationId:'invocation-exact',conversationId:'room-exact',
    member:{id:'codex',name:'Codex',instructions:'',carrier:'codex-app-server',model:'fixture-model',accountId:'fixture-account',enabled:true},
    account:{id:'fixture-account',name:'Fixture',provider:'codex',auth:'cli'},
    prompt:'请同伴独立核对材料，再向我汇报。',cwd:tmpdir(),signal:new AbortController().signal,
    toolPolicyVersion:'cross-action-v1',obligationPolicy:true,continuationPolicy:'durable-v1',
    reportAcceptancePolicy:'owner-review-v1',followupPolicy:'atomic-followup-v1',
    onEvent:()=>{},onToolCall:async()=>({actionId:'action-exact',state:'queued'}),...extra};
}
function tool(req: RuntimeRequest, name: string) {
  const selected=runtimeTools(req).find(t=>t.name===name);assert.ok(selected,name+' must be available');return selected;
}

test('25-A runtime schema accepts a first atomic action or an exact existing parent, while legacy schemas stay frozen',()=>{
  const current=request(), old=request({followupPolicy:undefined});
  const oldBefore=JSON.stringify(runtimeTools(old));
  const collaboration=tool(current,'collaboration_request');
  const delivery=collaboration.inputSchema.properties.delivery as {required:string[];properties:Record<string,unknown>};
  assert.deepEqual(collaboration.inputSchema.required,['targets','content','delivery']);
  assert.deepEqual(delivery.required,['acceptance']);
  assert.ok(delivery.properties.goal);assert.ok(delivery.properties.obligationId);
  assert.deepEqual(collaboration.inputSchema.properties.targets,{type:'array',items:{type:'string'},minItems:1,maxItems:1});
  assert.doesNotMatch(collaboration.description,/does not automatically wake/);
  const wait=tool(current,'obligation_wait');
  assert.deepEqual(wait.inputSchema.required,['condition','deadline']);
  assert.ok(wait.inputSchema.properties.goal);
  assert.deepEqual((tool(old,'collaboration_request').inputSchema.properties.delivery as {required:string[]}).required,
    ['obligationId','version','acceptance']);
  assert.deepEqual(tool(old,'obligation_wait').inputSchema.required,['obligationId','condition','deadline']);
  assert.equal(JSON.stringify(runtimeTools(old)),oldBefore);
  const project=tool(request({projectWork:true,mayRequestProjectReview:true}),'collaboration_request');
  assert.deepEqual((project.inputSchema.properties.delivery as {required:string[]}).required,['version','acceptance']);
  assert.match(JSON.stringify(project.inputSchema.properties.delivery),/snapshotSha256/);
});

test('25-A report outcomes describe the checked object and owners check consistency, while legacy report tools stay frozen',()=>{
  const legacy=request({followupPolicy:undefined});
  const before=JSON.stringify([tool(legacy,'obligation_report'),tool(legacy,'obligation_review_report')]);
  const report=tool(request(),'obligation_report');
  const outcome=report.inputSchema.properties.outcome as {enum:string[];description:string};
  assert.deepEqual(outcome.enum,['passed','failed','blocked']);
  assert.match(outcome.description,/passed only when the agreed checks establish it meets the criteria/);
  assert.match(outcome.description,/failed when the checks establish a defect or unmet criterion/);
  assert.match(outcome.description,/blocked when verification cannot establish a conclusion/);
  assert.match(report.description,/not whether you completed the report/);
  assert.match(report.description,/identifies a defect must use failed/);
  assert.equal(report.inputSchema.anyOf,undefined);
  const review=tool(request(),'obligation_review_report');
  assert.match(review.description,/structured outcome agrees with the report summary and evidence/);
  assert.match(review.description,/choose supplement on this same assignment/);
  assert.match(review.description,/evidenced failed report may still be accepted/);
  assert.match(review.description,/does not establish that the checked object passed/);
  assert.equal((tool(legacy,'obligation_report').inputSchema.properties.outcome as {description?:string}).description,undefined);
  assert.equal(tool(legacy,'obligation_report').description,'Report the result of the subtask assigned to this exact execution and requested version. For a project pass, read the requested files and run the agreed check. The test receipt snapshotSha256 must equal the requested version. The platform can identify receipts from this execution when evidenceId is omitted. Report failed or blocked when verification fails or cannot be performed.');
  assert.equal(tool(legacy,'obligation_review_report').description,'Review a specific delivered report listed in obligation_list.receipts. Decide accept, supplement, or rework and give the reason. A failed test can be a valid report. Accepting returns control to you without closing your goal. Supplement or rework sends the same assignment back to its author; end this turn. The tested project version remains fixed.');
  assert.equal(JSON.stringify([tool(legacy,'obligation_report'),tool(legacy,'obligation_review_report')]),before);
});

test('25-A public statements keep a separate non-obligation branch, and delivery cannot bypass that branch',async()=>{
  const calls:unknown[]=[];
  const req=request({mayRequestPublicStatement:true,onToolCall:async(name,args)=>{calls.push({name,args});return {sourceId:'statement'};}});
  const schema=tool(req,'collaboration_request').inputSchema;
  assert.deepEqual(schema.required,['targets','content']);
  assert.equal(schema.type,'object');assert.equal(schema.anyOf,undefined);
  assert.deepEqual((schema.properties.delivery as {required:string[]}).required,['acceptance']);
  assert.match(tool(req,'collaboration_request').description,/invitations must omit delivery and projectReview/);
  await assert.rejects(executeTool(req,'collaboration_request',{targets:['claude'],content:'工作'},'missing'),/delivery/);
  assert.deepEqual(calls,[]);
  await executeTool(req,'collaboration_request',{targets:['claude'],content:'请公开表达观点',publicStatement:true},'statement');
  assert.equal(calls.length,1);
  await assert.rejects(executeTool(req,'collaboration_request',{targets:['claude'],content:'混合请求',publicStatement:true,
    delivery:{goal:'工作',acceptance:'报告'}},'mixed'),/own authorized source/);
  assert.equal(calls.length,1);
  await assert.rejects(executeTool({...req,mayRequestPublicStatement:undefined},'collaboration_request',
    {targets:['claude'],content:'越权邀请',publicStatement:true},'unauthorized'),/own authorized source/);
});

test('25-A portable tool schema preserves server-side public statement and atomic delivery boundaries',()=>{
  const owner=new Store(':memory:');
  try{
    const store=new CollaborationStore(owner,{atomicFollowup:true});
    const room=store.create({requestId:randomUUID(),title:'Portable tool contract',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
    store.send(room.id,{requestId:randomUUID(),content:'@Codex 请同伴核对材料并回报。'});
    const run=store.admitNext()!.invocations[0]!;
    store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_schema_boundary'}});
    assert.equal(store.contract(run.id).mayRequestPublicStatement,true);
    const counts=()=>{const d=store.detail(room.id);return [d.sources.length,d.messages.length,d.deliveries.length,d.obligations!.length,d.tasks!.length];};
    const before=counts(),base={targets:['claude'],content:'请核对材料。'};
    const delivery={goal:'交付核对结论',acceptance:'报告材料是否相符'};
    for(const input of [
      {...base},
      {...base,publicStatement:false},
      {...base,delivery:{goal:'交付核对结论'}},
      {...base,delivery:{acceptance:'报告材料是否相符'}},
      {...base,publicStatement:true,delivery},
      {...base,publicStatement:true,projectReview:{paths:['sample.txt']}},
      {...base,publicStatement:false,statementTo:['codex','claude'],delivery},
      {...base,publicStatement:true,targets:['claude','codex']},
    ]){
      assert.throws(()=>store.requestCollaboration(run.id,randomUUID(),input));
      assert.deepEqual(counts(),before,'Rejected tools must not create work or responsibility');
    }
    const statement=store.requestCollaboration(run.id,'public-statement',{...base,publicStatement:true});
    assert.equal(store.detail(room.id).sources.find(s=>s.id===statement.sourceId)!.publicStatement,true);
    assert.equal(store.obligations.list(room.id).length,0);
    const delegated=store.requestCollaboration(run.id,'atomic-work',{...base,delivery});
    assert.ok(delegated.obligationId);assert.ok(delegated.childId);
    assert.equal(store.obligations.list(room.id).length,2);
  }finally{owner.close();}
});

test('25-A a follow-up marker cannot add capabilities to a private, review, or incomplete contract',()=>{
  for(const extra of [
    {reportAcceptancePolicy:undefined},{obligationPolicy:undefined},{continuationPolicy:undefined},
    {toolPolicyVersion:'readonly-tasks-v1'}, {visibility:{kind:'private',memberIds:['codex']}},
    {projectReview:{originalSourceId:'origin',grantRevision:1,paths:['file.txt']}},
  ] as Partial<RuntimeRequest>[]){
    const req=request(extra);assert.equal(supportsAtomicFollowup(req),false);
    for(const t of runtimeTools(req)) assert.doesNotMatch(t.description,/registers the parent and child commitments|Register a follow-up wait in one call/);
  }
});

test('25-A assembled input agrees with atomic dispatch, preserves solo work, and does not rewrite legacy guidance',()=>{
  for(const atomicFollowup of [false,true]) {
    const owner=new Store(':memory:');
    try{
      const store=new CollaborationStore(owner,{atomicFollowup});
      const room=store.create({requestId:randomUUID(),title:'25-A 输入验收',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
      store.send(room.id,{requestId:randomUUID(),content:'@Codex 请核对这两段材料。'});
      const run=store.admitNext()!.invocations[0]!, prompt=store.prepareInput(run.id).prompt;
      if(atomicFollowup){
        assert.match(prompt,/能自己完成的查询或其他获准工具操作由你独立处理，不必调用责任工具/);
        assert.match(prompt,/首次委托在 delivery.goal/);assert.match(prompt,/不要把工具名和 JSON 写在正文中冒充调用/);
        assert.match(prompt,/主责用 obligation_review_report/);
        assert.doesNotMatch(prompt,/成功不会自动回唤请求者|在委托前用 obligation_open/);
        const d=store.detail(room.id),contract=store.contract(run.id);
        const incomplete=assembleContext({invocation:run,source:d.sources[0]!,batch:{...d.batches[0]!,historyCutoff:0},
          roster:contract.roster,history:[],crossPolicy:true,obligationPolicy:true,continuationPolicy:'durable-v1',followupPolicy:'atomic-followup-v1'}).prompt;
        assert.doesNotMatch(incomplete,/主责用 obligation_review_report|一次提交同时登记父子责任和投递/);
      }else{
        assert.match(prompt,/成功不会自动回唤请求者/);assert.match(prompt,/在委托前用 obligation_open/);
      }
    }finally{owner.close();}
  }
});

test('25-A only static business diagnostics cross the tool boundary; internal errors and old scopes stay generic',()=>{
  const current=request(),generic='REJECTED';
  assert.match(runtimeToolErrorText(current,'collaboration_request',new AppError(400,'首次登记的原任务目标无效。'),generic),/delivery.goal/);
  for(const error of [new Error('首次登记的原任务目标无效。'),new AppError(400,'/Users/fixture/private/key token=fixture'),
    new AppError(500,'验收条件无效。'),{message:'验收条件无效。',status:400}]){
    assert.equal(runtimeToolErrorText(current,'collaboration_request',error,generic),generic);
  }
  assert.equal(runtimeToolErrorText(request({followupPolicy:undefined}),'collaboration_request',new AppError(400,'验收条件无效。'),generic),generic);
  assert.equal(runtimeToolErrorText(current,'workspace_read',new AppError(400,'验收条件无效。'),generic),generic);
});

async function executable(dir:string,name:string,source:string){
  const path=join(dir,name);await writeFile(path,`#!${process.execPath}\n${source}`);await chmod(path,0o700);return path;
}

for(const carrier of ['claude-cli','codex-app-server'] as const) test('25-A '+carrier+' receives the schema, repairs a business error inside the same native loop, and does not expose internal errors',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'hydra-atomic-runtime-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const events:RuntimeEvent[]=[],calls:{name:string;args:Record<string,unknown>;id:string}[]=[];
  const req=request({cwd:dir,onEvent:e=>events.push(e),onToolCall:async(name,args,id)=>{
    calls.push({name,args,id});
    if(calls.length===1)throw new AppError(400,'首次登记的原任务目标无效。');
    if(calls.length===2)throw new AppError(500,'INTERNAL_SECRET /Users/fixture/private/key');
    return {actionId:'action-exact',obligationId:'parent-exact',childId:'child-exact',state:'queued'};
  }});
  req.member={...req.member,carrier};req.account={...req.account,provider:carrier==='claude-cli'?'claude':'codex'};
  const checkSchema=`
    const collab=tools.find(t=>t.name==='collaboration_request');
    if(!collab||!collab.inputSchema.required.includes('delivery')||collab.inputSchema.properties.delivery.required.includes('obligationId')||
      !collab.inputSchema.properties.delivery.properties.goal||collab.inputSchema.properties.targets.maxItems!==1)throw Error('schema not atomic');
    const wait=tools.find(t=>t.name==='obligation_wait');
    if(!wait||!wait.inputSchema.properties.goal||wait.inputSchema.required.includes('obligationId'))throw Error('wait not atomic');
  `;
  const args=`{targets:['claude'],content:'核对材料',delivery:{acceptance:'说明真实结论'}}`;
  const repaired=`{targets:['claude'],content:'核对材料',delivery:{goal:'完成原始材料核对',acceptance:'说明真实结论'}}`;
  let command:string;
  if(carrier==='claude-cli'){
    command=await executable(dir,'claude.cjs',`
      const cp=require('node:child_process'),readline=require('node:readline');
      if(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'oauth'}));process.exit(0)}
      process.stdin.resume();process.stdin.on('end',()=>{
        const sid=process.argv[process.argv.indexOf('--session-id')+1],send=m=>console.log(JSON.stringify({...m,session_id:sid}));
        const cfg=JSON.parse(process.argv[process.argv.indexOf('--mcp-config')+1]).mcpServers.platform;
        const bridge=cp.spawn(cfg.command,cfg.args,{env:process.env,stdio:['pipe','pipe','inherit']});
        const rpc=(id,method,params={})=>bridge.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');
        send({type:'system',subtype:'init'});
        readline.createInterface({input:bridge.stdout}).on('line',line=>{
          const m=JSON.parse(line),text=JSON.stringify(m.result);
          if(m.id===1)rpc(2,'tools/list');
          if(m.id===2){const tools=m.result.tools;${checkSchema}rpc(3,'tools/call',{name:'collaboration_request',arguments:${args}});}
          if(m.id===3){if(!m.result.isError||!text.includes('delivery.goal'))throw Error('missing actionable error');rpc(4,'tools/call',{name:'collaboration_request',arguments:${repaired}});}
          if(m.id===4){if(!m.result.isError||text.includes('INTERNAL_SECRET')||text.includes('/Users/'))throw Error('internal leakage');rpc(5,'tools/call',{name:'collaboration_request',arguments:${repaired}});}
          if(m.id===5){if(m.result.isError||!text.includes('action-exact'))throw Error('missing receipt');send({type:'result',subtype:'success',result:'已受理协作',is_error:false});bridge.stdin.end();}
        });rpc(1,'initialize');
      });`);
  }else{
    command=await executable(dir,'codex.cjs',`
      const readline=require('node:readline'),send=m=>console.log(JSON.stringify(m));
      if(process.argv.includes('--version')){console.log('codex-test 1');process.exit(0)}
      if(process.argv.includes('generate-json-schema'))process.exit(1);
      const native=(id,args)=>send({id,method:'item/tool/call',params:{threadId:'thread-exact',turnId:'turn-exact',callId:'call-'+id,tool:'collaboration_request',arguments:args}});
      readline.createInterface({input:process.stdin}).on('line',line=>{
        const m=JSON.parse(line);
        if(m.method==='initialize')send({id:m.id,result:{}});
        if(m.method==='account/read')send({id:m.id,result:{account:{type:'chatgpt'}}});
        if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
        if(m.method==='thread/start'){const tools=m.params.dynamicTools;${checkSchema}send({id:m.id,result:{thread:{id:'thread-exact'}}});}
        if(m.method==='turn/start'){send({method:'turn/started',params:{threadId:'thread-exact',turn:{id:'turn-exact'}}});send({id:m.id,result:{turn:{id:'turn-exact'}}});native(91,${args});}
        if(m.id===91&&m.result){if(m.result.success||!JSON.stringify(m.result).includes('delivery.goal'))throw Error('missing actionable error');native(92,${repaired});}
        if(m.id===92&&m.result){const text=JSON.stringify(m.result);if(m.result.success||text.includes('INTERNAL_SECRET')||text.includes('/Users/'))throw Error('internal leakage');native(93,${repaired});}
        if(m.id===93&&m.result){if(!m.result.success||!JSON.stringify(m.result).includes('action-exact'))throw Error('missing receipt');send({method:'item/agentMessage/delta',params:{threadId:'thread-exact',turnId:'turn-exact',delta:'已受理协作'}});send({method:'turn/completed',params:{threadId:'thread-exact',turn:{id:'turn-exact',status:'completed',items:[]}}});}
      });`);
  }
  const result=await createCollaborationRuntime({...(carrier==='claude-cli'?{claudePath:command}:{codexPath:command}),timeoutMs:8000}).invoke(req);
  assert.equal(result.text,'已受理协作');assert.equal(calls.length,3);
  assert.equal(calls[0]!.args.delivery && (calls[0]!.args.delivery as Record<string,unknown>).goal,undefined);
  assert.equal((calls[2]!.args.delivery as Record<string,unknown>).goal,'完成原始材料核对');
  assert.equal(new Set(calls.map(c=>c.id)).size,3);
  assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='completed').length,1);
  assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='failed').length,2);
  assert.ok(events.some(e=>e.kind==='accepted'));assert.ok(events.some(e=>e.kind==='process_exit'&&e.detail.confirmed));
  assert.doesNotMatch(JSON.stringify(events),/INTERNAL_SECRET|\/Users\/fixture/);
});
