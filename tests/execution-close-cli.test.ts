import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {RuntimeRequest,RuntimeEvent} from '../shared/collaboration.js';
import {AppError} from '../server/store.js';
import {createCollaborationRuntime} from '../server/collaboration/runtime.js';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
// Real OS processes and production adapters, synthetic protocol peers. No provider model.
function request(extra: Partial<RuntimeRequest> = {}): RuntimeRequest {
  return {invocationId:'invocation-exact',conversationId:'room-exact',
    member:{id:'codex',name:'Codex',instructions:'',carrier:'codex-app-server',model:'fixture-model',accountId:'fixture-account',enabled:true},
    account:{id:'fixture-account',name:'Fixture',provider:'codex',auth:'cli'},
    prompt:'请同伴独立核对材料，再向我汇报。',cwd:tmpdir(),signal:new AbortController().signal,
    toolPolicyVersion:'cross-action-v1',obligationPolicy:true,continuationPolicy:'durable-v1',
    reportAcceptancePolicy:'owner-review-v1',followupPolicy:'atomic-followup-v1',
    onEvent:()=>{},onToolCall:async()=>({actionId:'action-exact',state:'queued'}),...extra};
}
async function executable(dir:string,name:string,source:string){
  const path=join(dir,name);await writeFile(path,`#!${process.execPath}\n${source}`);await chmod(path,0o700);return path;
}

for(const carrier of ['claude-cli','codex-app-server'] as const) test('R4 '+carrier+' actual adapter and synthetic CLI drain native tree and tool callbacks',async t=>{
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
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:req.invocationId,contractId:'synthetic-contract',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller:new AbortController(),persist:()=>{}});
  req.executionClosePolicy='drain-v1';req.executionLifecycle=lifecycle;req.signal=lifecycle.signal;
  const result=await createCollaborationRuntime({...(carrier==='claude-cli'?{claudePath:command}:{codexPath:command}),timeoutMs:8000}).invoke(req);
  const receipt=await lifecycle.close();assert.equal(receipt.releaseEligible,true);
  assert.ok(receipt.resources.some(r=>r.kind==='native'&&r.startedEvidenceId&&r.confirmation?.proof==='native_tree_exit'));
  assert.ok(receipt.resources.some(r=>r.kind==='tool'&&r.confirmation?.proof==='tool_callback_settled'));
  assert.equal(result.text,'已受理协作');assert.equal(calls.length,3);
  assert.equal(calls[0]!.args.delivery && (calls[0]!.args.delivery as Record<string,unknown>).goal,undefined);
  assert.equal((calls[2]!.args.delivery as Record<string,unknown>).goal,'完成原始材料核对');
  assert.equal(new Set(calls.map(c=>c.id)).size,3);
  assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='completed').length,1);
  assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='failed').length,2);
  assert.ok(events.some(e=>e.kind==='accepted'));assert.ok(events.some(e=>e.kind==='process_exit'&&e.detail.confirmed));
  assert.doesNotMatch(JSON.stringify(events),/INTERNAL_SECRET|\/Users\/fixture/);
});
