import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RuntimeEvent, RuntimeRequest } from '../shared/collaboration.js';
import { AppError } from '../server/store.js';
import { createCollaborationRuntime } from '../server/collaboration/runtime.js';
import { createProjectGateway } from '../server/collaboration/project-vm-gateway.js';
import { safeToolDiagnostic, safeToolDiagnosticText, type SafeToolDiagnosticCode } from '../server/collaboration/tool-diagnostics.js';

// Real adapter/bridge branches and local synthetic child processes. No vendor
// executable, credentials, network provider, VM or model is involved.
const args = {childId:'child-exact',reportRevision:1,decision:'rework',reason:'补齐原核对要求'};
const diagnosticCodes: SafeToolDiagnosticCode[] = ['report_unavailable','report_review_unavailable','report_already_decided','report_revision_stale','report_not_pending','project_review_unavailable','project_review_required','project_review_authority_changed','report_subject_not_passed'];
const success = {state:'fixture-success'};
const poison = 'INTERNAL_SECRET /private/synthetic-test/key';
const failures = () => [...diagnosticCodes.map(code=>new AppError(safeToolDiagnostic(code).status,poison,code)),
  new AppError(500,poison,'report_already_decided'),new AppError(409,poison,'unregistered')];
const replies = (guided:boolean,fallback:string) => [...diagnosticCodes.map(code=>({isError:true,text:guided?safeToolDiagnosticText(safeToolDiagnostic(code)):fallback})),
  {isError:true,text:fallback},{isError:true,text:fallback},{isError:false,text:JSON.stringify(success)}];
function request(extra: Partial<RuntimeRequest> = {}): RuntimeRequest {
  return {invocationId:'run-exact',conversationId:'room-exact',cwd:tmpdir(),prompt:'核对报告的可用动作。',
    member:{id:'claude',name:'Claude',carrier:'claude-cli',accountId:'fixture',model:'fixture-model',enabled:true,instructions:''},
    account:{id:'fixture',name:'Synthetic account',provider:'claude',auth:'cli'},
    signal:new AbortController().signal,onEvent:()=>{},toolPolicyVersion:'cross-action-v1',obligationPolicy:true,
    continuationPolicy:'durable-v1',reportAcceptancePolicy:'owner-review-v1',followupPolicy:'atomic-followup-v1',
    responsibilityReferencePolicy:'bound-v1',reportOutcomeReviewPolicy:'explicit-v1',...extra};
}
async function executable(dir:string,name:string,source:string) {
  const path=join(dir,name);await writeFile(path,`#!${process.execPath}\n${source}`);await chmod(path,0o700);return path;
}

for (const carrier of ['claude-cli','codex-app-server'] as const) for (const guided of [true,false]) {
  test(`R1 ${carrier} actual tool reply keeps ${guided?'safe coded diagnosis':'legacy generic fallback'}`,async t=>{
    const dir=await mkdtemp(join(tmpdir(),'hydra-guidance-protocol-'));t.after(()=>rm(dir,{recursive:true,force:true}));
    const events:RuntimeEvent[]=[],calls:{name:string;id:string}[]=[],errors=failures();
    const fallback=carrier==='claude-cli'?'Tool request rejected by platform.':'Tool request was rejected by the platform.';
    const expected=replies(guided,fallback);
    const req=request({cwd:dir,...(guided&&{toolGuidancePolicy:'capability-v1'}),
      onEvent:e=>events.push(e),onToolCall:async(name,_args,id)=>{calls.push({name,id});const error=errors[calls.length-1];if(error)throw error;return success;}});
    req.member={...req.member,carrier};req.account={...req.account,provider:carrier==='claude-cli'?'claude':'codex'};
    let command:string;
    if(carrier==='claude-cli') {
      command=await executable(dir,'synthetic-claude.cjs',`
        const cp=require('node:child_process'),readline=require('node:readline');
        const expected=${JSON.stringify(expected)},args=${JSON.stringify(args)};
        if(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'oauth'}));process.exit(0)}
        process.stdin.resume();process.stdin.on('end',()=>{
          const sid=process.argv[process.argv.indexOf('--session-id')+1],send=m=>console.log(JSON.stringify({...m,session_id:sid}));
          const cfg=JSON.parse(process.argv[process.argv.indexOf('--mcp-config')+1]).mcpServers.platform;
          const bridge=cp.spawn(cfg.command,cfg.args,{env:process.env,stdio:['pipe','pipe','inherit']});
          const rpc=(id,method,params={})=>bridge.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');
          const call=id=>rpc(id,'tools/call',{name:'obligation_review_report',arguments:args});
          send({type:'system',subtype:'init'});
          readline.createInterface({input:bridge.stdout}).on('line',line=>{
            const m=JSON.parse(line);
            if(m.id===1)rpc(2,'tools/list');
            if(m.id===2){if(!m.result.tools.some(t=>t.name==='obligation_review_report'))throw Error('review tool missing');call(3);}
            if(m.id>=3&&m.id<3+expected.length){
              const e=expected[m.id-3];if(!!m.result.isError!==e.isError||m.result.content[0].text!==e.text)throw Error('wrong tool reply '+(m.id-3));
              if(m.id<2+expected.length)call(m.id+1);else{send({type:'result',subtype:'success',result:'protocol verified',is_error:false});bridge.stdin.end();}
            }
          });rpc(1,'initialize');
        });`);
    } else {
      command=await executable(dir,'synthetic-codex.cjs',`
        const readline=require('node:readline'),send=m=>console.log(JSON.stringify(m));
        const expected=${JSON.stringify(expected)},args=${JSON.stringify(args)};
        if(process.argv.includes('--version')){console.log('codex-synthetic 1');process.exit(0)}
        if(process.argv.includes('generate-json-schema'))process.exit(1);
        const call=id=>send({id,method:'item/tool/call',params:{threadId:'thread-exact',turnId:'turn-exact',callId:'call-'+id,tool:'obligation_review_report',arguments:args}});
        readline.createInterface({input:process.stdin}).on('line',line=>{
          const m=JSON.parse(line);
          if(m.method==='initialize')send({id:m.id,result:{}});
          if(m.method==='account/read')send({id:m.id,result:{account:{type:'chatgpt'}}});
          if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
          if(m.method==='thread/start'){
            if(!m.params.dynamicTools.some(t=>t.name==='obligation_review_report'))throw Error('review tool missing');
            send({id:m.id,result:{thread:{id:'thread-exact'}}});
          }
          if(m.method==='turn/start'){
            send({method:'turn/started',params:{threadId:'thread-exact',turn:{id:'turn-exact'}}});
            send({id:m.id,result:{turn:{id:'turn-exact'}}});call(91);
          }
          if(m.id>=91&&m.id<91+expected.length&&m.result){
            const e=expected[m.id-91];if(m.result.success===e.isError||m.result.contentItems[0].text!==e.text)throw Error('wrong tool reply '+(m.id-91));
            if(m.id<90+expected.length)call(m.id+1);else{
              send({method:'item/agentMessage/delta',params:{threadId:'thread-exact',turnId:'turn-exact',delta:'protocol verified'}});
              send({method:'turn/completed',params:{threadId:'thread-exact',turn:{id:'turn-exact',status:'completed',items:[]}}});
            }
          }
        });`);
    }
    const result=await createCollaborationRuntime({...(carrier==='claude-cli'?{claudePath:command}:{codexPath:command}),timeoutMs:8000}).invoke(req);
    assert.equal(result.text,'protocol verified');assert.equal(calls.length,expected.length);
    assert.ok(calls.every(c=>c.name==='obligation_review_report'));assert.equal(new Set(calls.map(c=>c.id)).size,expected.length);
    assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='failed').length,errors.length);
    assert.equal(events.filter(e=>e.kind==='tool'&&e.detail.state==='completed').length,1);
    assert.ok(events.some(e=>e.kind==='accepted'));assert.ok(events.some(e=>e.kind==='process_exit'&&e.detail.confirmed));
    assert.doesNotMatch(JSON.stringify(events),/INTERNAL_SECRET|synthetic-test\/key/);
  });
}

for (const guided of [true,false]) test(`R1 project gateway actual MCP reply keeps ${guided?'coded diagnosis':'legacy fallback'}`,async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'hydra-guidance-gateway-')));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const st=await stat(cwd),keyName='HYDRA_SYNTHETIC_'+randomUUID().replaceAll('-','').toUpperCase();process.env[keyName]='synthetic-'+randomUUID();
  t.after(()=>{delete process.env[keyName];});
  const errors=failures();let calls=0;
  const req=request({cwd,projectWork:true,mayRequestProjectReview:true,...(guided&&{toolGuidancePolicy:'capability-v1'}),
    account:{id:'fixture',name:'Synthetic account',provider:'claude',auth:'api',apiKeyEnv:keyName,baseUrl:'https://example.invalid'},
    workspaceGrant:{path:cwd,device:st.dev,inode:st.ino,mode:'project-work',authorizedAt:new Date().toISOString(),revision:1,conversationId:'room-exact',memberIds:['claude']},
    onToolCall:async(name)=>{assert.equal(name,'obligation_review_report');const error=errors[calls++];if(error)throw error;return success;}});
  const gateway=createProjectGateway(req);
  const rpc=async(method:string,params:unknown={},id?:string)=>{
    const r=await gateway({id:randomUUID(),path:'/mcp',bodyBase64:Buffer.from(JSON.stringify({jsonrpc:'2.0',method,params,id})).toString('base64')});
    return {status:r.status,body:r.bodyBase64?JSON.parse(Buffer.from(r.bodyBase64,'base64').toString('utf8')):undefined};
  };
  assert.equal((await rpc('initialize',{protocolVersion:'2025-06-18'},'init')).status,200);
  assert.equal((await rpc('notifications/initialized')).status,202);
  const fallback='Platform tool request failed. Inspect this invocation before retrying.';
  for(const expected of replies(guided,fallback)){
    const r=await rpc('tools/call',{name:'obligation_review_report',arguments:args},randomUUID());
    assert.equal(r.status,200);assert.equal(!!r.body.result.isError,expected.isError);assert.equal(r.body.result.content[0].text,expected.text);
    assert.doesNotMatch(JSON.stringify(r.body),/INTERNAL_SECRET|synthetic-test\/key/);
  }
  assert.equal(calls,replies(guided,fallback).length);
});
