import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { RuntimeRequest, CollaborationInvocation, DispatchBatch, SourceWork } from '../shared/collaboration.js';
import { AppError } from '../server/store.js';
import { assembleContext, type ContextInput } from '../server/collaboration/context.js';
import { deriveToolCapabilities } from '../server/collaboration/capability-guidance.js';
import { runtimeTools, runtimeToolErrorText } from '../server/collaboration/runtime-common.js';
import { safeToolDiagnostic } from '../server/collaboration/tool-diagnostics.js';

const member: RuntimeRequest['member'] = {id:'claude',name:'Claude Code',carrier:'claude-cli',accountId:'account',enabled:true,instructions:'按当前准确委托工作。'};
function request(extra: Partial<RuntimeRequest> = {}): RuntimeRequest {
  return {member,account:{id:'account',name:'Fixture',provider:'claude',auth:'cli'},
    invocationId:'run',conversationId:'room',prompt:'核对当前材料。',cwd:'/tmp',signal:new AbortController().signal,
    onEvent:()=>{},toolGuidancePolicy:'capability-v1',toolPolicyVersion:'cross-action-v1',obligationPolicy:true,
    continuationPolicy:'durable-v1',followupPolicy:'atomic-followup-v1',reportAcceptancePolicy:'owner-review-v1',
    reportOutcomeReviewPolicy:'explicit-v1',responsibilityReferencePolicy:'bound-v1',...extra};
}
function context(req: RuntimeRequest, extra: Partial<ContextInput> = {}): ContextInput {
  const source = {id:'source',conversationId:'room',kind:'user',content:'核对当前材料。',revision:1,
    requestedTargets:['claude'],bindingState:'bound',projectReview:req.projectReview} as SourceWork;
  return {...req,source,invocation:{id:'run',member:req.member,memberId:'claude',conversationId:'room',batchId:'batch'} as CollaborationInvocation,
    batch:{id:'batch',sourceId:'source',targets:['claude'],mode:'serial',historyCutoff:0} as DispatchBatch & {historyCutoff:number},
    roster:[req.member],history:[],crossPolicy:req.toolPolicyVersion==='cross-action-v1',taskPolicy:true,artifactPolicy:true,
    cooperationPolicy:true,memorySnapshot:[],...extra};
}
function names(req: RuntimeRequest) { return runtimeTools(req).map(tool=>tool.name); }
const review = {mode:'project',paths:['orders.ts'],grantRevision:1,npmTest:true} as RuntimeRequest['projectReview'];
const digest = (value: unknown) => createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');

test('R1 read-only report return keeps review actions without author instructions or author schema',()=>{
  // Stale capability booleans alone never confer projectWork on a report return.
  const req=request({mayRunProjectNpmTest:true,mayRequestProjectReview:true,mayExportProjectFile:true});
  const input=context(req);input.source.kind='job_result';
  const prompt=assembleContext(input).prompt;
  assert.doesNotMatch(prompt,/project_npm_test|projectReview\.paths|project_export_request/);
  assert.match(prompt,/本轮接回为只读处理/);assert.match(prompt,/接受前.*supplement.*rework/);
  assert.match(prompt,/决定记录后不可改写/);
  const tools=runtimeTools(req),delegate=tools.find(t=>t.name==='collaboration_request')!;
  assert.equal(delegate.inputSchema.properties.projectReview,undefined);
  assert.ok(names(req).includes('obligation_review_report'));
  assert.ok(!names(req).includes('project_npm_test'));
  assert.equal(deriveToolCapabilities(req).mayRequestProjectReview,false);
});

test('R1 project-author permissions drive both positive instructions and actual tool fields',()=>{
  for(const mayRunProjectNpmTest of [undefined,true] as const) for(const mayRequestProjectReview of [undefined,true] as const) {
    const req=request({projectWork:true,mayRunProjectNpmTest,mayRequestProjectReview});
    const prompt=assembleContext(context(req)).prompt,tools=runtimeTools(req);
    const c=deriveToolCapabilities(req),delegate=tools.find(t=>t.name==='collaboration_request')!;
    assert.equal(names(req).includes('project_npm_test'),c.mayRunProjectNpmTest);
    assert.equal(Object.hasOwn(delegate.inputSchema.properties,'projectReview'),c.mayRequestProjectReview);
    assert.equal(prompt.includes('project_npm_test'),c.mayRunProjectNpmTest);
    assert.equal(prompt.includes('projectReview.paths'),c.mayRequestProjectReview);
    assert.equal(JSON.stringify(delegate.inputSchema).includes('project_npm_test'),c.mayRunProjectNpmTest);
    assert.ok(!names(req).includes('workspace_read'));
    assert.doesNotMatch(prompt,/本轮接回为只读处理/);
  }
});

test('R1 independent project review exposes only its reader/checker and report contract',()=>{
  const req=request({projectReview:review,mayRequestProjectReview:true,mayRunProjectNpmTest:true});
  const prompt=assembleContext(context(req)).prompt;
  assert.match(prompt,/本轮是只读项目评审/);
  assert.doesNotMatch(prompt,/project_npm_test|projectReview\.paths|本轮接回为只读处理/);
  assert.deepEqual(names(req),['project_review_read','project_review_list','project_review_test','obligation_list','obligation_report']);
  const c=deriveToolCapabilities(req);assert.equal(c.projectReviewer,true);assert.equal(c.mayReviewReport,false);
});

test('R1 negative capability combinations cannot expose author tools, review parameters or return instructions',()=>{
  for(const extra of [
    {visibility:{kind:'private',memberIds:['claude']}},
    {visibility:{kind:'private',memberIds:['claude'],revealedAt:'2026-12-09T00:00:00.000Z'}},
    {toolPolicyVersion:'readonly-tasks-v1'},
    {projectReview:review},
    {memberContextMode:'private'}, {memberContextMode:'writing'},
    {roomRuleTurn:{kind:'player',sessionId:'fixture'}},
  ] as Partial<RuntimeRequest>[]) {
    const req=request({projectWork:true,mayRunProjectNpmTest:true,mayRequestProjectReview:true,mayExportProjectFile:true,...extra});
    const c=deriveToolCapabilities(req),tools=runtimeTools(req);
    assert.equal(c.projectAuthor,false);assert.equal(c.mayRunProjectNpmTest,false);assert.equal(c.mayRequestProjectReview,false);
    assert.ok(!tools.some(t=>['project_npm_test','project_export_request'].includes(t.name)));
    assert.equal(tools.find(t=>t.name==='collaboration_request')?.inputSchema.properties.projectReview,undefined);
    if(!req.memberContextMode && !req.roomRuleTurn) assert.doesNotMatch(assembleContext(context(req)).prompt,/project_npm_test|projectReview\.paths/);
  }
});

test('R1 private and writing contexts ignore stale public project capabilities',()=>{
  for(const mode of ['private','public'] as const) {
    const req=request({projectWork:true,mayRunProjectNpmTest:true,mayRequestProjectReview:true});
    const input=context(req,{memberContext:{mode,instanceId:'instance',generation:1,cutoff:0,factors:[],obligations:[],...(mode==='public'&&{publicStatement:true})}});
    const prompt=assembleContext(input).prompt;
    assert.doesNotMatch(prompt,/project_npm_test|projectReview\.paths|obligation_review_report/);
  }
});

test('R1 environment-probe capability requires the exact Codex carrier, not just a project grant',()=>{
  const workspaceGrant={mode:'project-work',nativeFileApprovals:true} as RuntimeRequest['workspaceGrant'];
  for(const carrier of ['claude-cli','codex-app-server',undefined] as const){
    const selected=carrier?{...member,carrier}:undefined;
    const req=request({projectWork:true,workspaceGrant,member:selected as RuntimeRequest['member']});
    const expected=carrier==='codex-app-server';
    assert.equal(deriveToolCapabilities(req).mayCheckProjectEnvironment,expected);
    assert.equal(names(req).includes('project_environment_check'),expected);
    if(selected)assert.equal(assembleContext(context(req)).prompt.includes('project_environment_check'),expected);
  }
});

test('R1 capability guidance never changes the old unmarked prompt and schema snapshots',()=>{
  // Digests generated from the frozen pre-R1 implementation, not from the code under test.
  const fixtures: [Partial<RuntimeRequest>,string,string][] = [
    [{},'5d8b09067960a9f35743431024dcce1a753ae67d0b6c8bc58d5c529d7c7e14b0','5a705d198db67851fe5c37d4d23969f1e61cd0d332d23e83917469b7b9dd026d'],
    [{projectWork:true,mayRunProjectNpmTest:true,mayRequestProjectReview:true},'45a68e7cf078e47ecd28e39a362d1cf0d05d8ce071911ff318adc4679c15fad4','43ba4281fa35dd37aa54e505bc8f3c76a6e55881633dff57c209d87a6a5577fa'],
    [{projectReview:review},'8accada4ae21ffbac8c09e24924cf5b3661592e48356f44b0cc63725a245f36e','e4a5be079ead134531c5d0945a4ec25cf94e96e103c1fcf51fb0b97c492bcb94'],
  ];
  for(const [extra,promptHash,toolsHash] of fixtures) {
    const req=request({...extra,toolGuidancePolicy:undefined});
    assert.equal(digest(assembleContext(context(req)).prompt),promptHash);
    assert.equal(digest(runtimeTools(req)),toolsHash);
  }
});

test('R1 coded diagnostics are gated, sanitized, and do not invent absent author capabilities',()=>{
  const req=request(),old=request({toolGuidancePolicy:undefined});
  const failure=safeToolDiagnostic('report_already_decided');
  assert.match(runtimeToolErrorText(req,'obligation_review_report',failure,'generic'),/固定验收决定/);
  assert.equal(runtimeToolErrorText(old,'obligation_review_report',failure,'generic'),'generic');
  assert.equal(runtimeToolErrorText(req,'workspace_read',failure,'generic'),'generic');
  assert.equal(runtimeToolErrorText(req,'obligation_review_report',new AppError(409,'/private/secret/token','unregistered'),'generic'),'generic');
  assert.doesNotMatch(runtimeToolErrorText(req,'obligation_review_report',new AppError(409,'/private/secret/token','report_already_decided'),'generic'),/private|secret|token/);
  const version=new AppError(409,'受验版本无效。');
  assert.doesNotMatch(runtimeToolErrorText(req,'collaboration_request',version,'generic'),/project_npm_test/);
  assert.match(runtimeToolErrorText(old,'collaboration_request',version,'generic'),/project_npm_test/);
});
