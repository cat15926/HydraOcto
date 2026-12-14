import assert from 'node:assert/strict';
import test from 'node:test';
import type {AcceptanceEvidence,CollaborationInvocation} from '../shared/collaboration.js';
import {executionInputEvidenceLabel} from '../web/execution-input-evidence.js';
const run={id:'run',contractId:'contract',status:'failed',acceptance:'not_accepted',dispatchStarted:true,executionClose:{policy:'drain-v1',identity:{invocationId:'run',contractId:'contract',lifecycleId:'close',sourceRevision:1,cancelRevision:0}}} as CollaborationInvocation;
const event=(kind:AcceptanceEvidence['kind'],detail:Record<string,unknown>={}):AcceptanceEvidence=>({id:'e',invocationId:'run',kind,detail,createdAt:'2026-12-10T00:00:00Z'});
const label=(kind:AcceptanceEvidence['kind'],detail:Record<string,unknown>={},input=run)=>executionInputEvidenceLabel(event(kind,detail),input);
test('platform prepared and platform_prompt never claim that input reached a carrier',()=>{
 assert.equal(label('prepared',{source:'platform'}),'平台已准备输入');
 for(const providerAcceptance of [false,true,undefined])assert.equal(label('exposed',{source:'platform_prompt',providerAcceptance}),'平台输入已就绪（不代表已发送）');
});
test('process startup and native send boundaries are not acceptance or confirmed delivery',()=>{
 assert.equal(label('prepared',{processStarted:true}),'运行进程已启动（不代表输入已接受）');
 for(const detail of [{transport:'http',round:0},{nativeSessionId:'thread'},{evidence:'stdin prepared'},{transport:'stdio'}])
  assert.equal(label('exposed',detail),'已进入输入发送阶段（不代表已接受）');
});
test('historical exposure without recognized carrier provenance remains uncertain even after success',()=>{
 for(const status of ['succeeded','failed','interrupted'] as const)
  assert.equal(label('exposed',{source:'unrecognized'}, {...run,status}),'输入发送情况待核实');
 assert.equal(label('exposed',{}),'输入发送情况待核实');
});
test('acceptance and explicit rejection require their own distinct receipt kinds',()=>{
 assert.equal(label('accepted'),'运行时已确认接受输入');assert.equal(label('not_accepted'),'运行时明确未接受输入');
 assert.equal(label('session',{nativeSessionId:'thread'}),undefined);assert.equal(label('process_exit',{confirmed:true,code:0}),undefined);
});
test('only an exact no-runtime-start witness can state that this input was not sent',()=>{
 const witness={observation:'execution_not_started',scope:'runtime',lifecycleId:'close',contractId:'contract'};
 assert.equal(label('diagnostic',witness),'本轮承载未启动，输入未发送');
 for(const bad of [{...witness,scope:'platform'},{...witness,lifecycleId:'old'},{...witness,contractId:'other'}])assert.equal(label('diagnostic',bad),undefined);
 assert.equal(label('diagnostic',witness,{...run,executionClose:undefined}),undefined);
 assert.equal(label('diagnostic',witness,{...run,acceptance:'accepted'}),undefined);
 assert.equal(label('diagnostic',witness,{...run,contractId:'other'}),undefined);
 assert.equal(label('diagnostic',witness,{...run,executionClose:{...run.executionClose!,identity:{...run.executionClose!.identity,invocationId:'other'}}}),undefined);
});
test('another invocation receipt cannot describe the selected run',()=>{
 assert.equal(executionInputEvidenceLabel({...event('accepted'),invocationId:'other'},run),undefined);
});
