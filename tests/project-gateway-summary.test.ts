import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {AcceptanceEvidence, CollaborationInvocation} from '../shared/collaboration.js';
import {projectGatewaySummary,readProjectGatewayDiagnostic} from '../shared/project-gateway-diagnostics.js';

const diagnostic={observation:'project_gateway_event',policy:'capability-v1',event:'gateway_fenced',reason:'upstream_http',httpStatus:500,fenced:true,
  elapsedMs:1200,modelRequests:3,toolCalls:1,activeModels:1,activeTools:1,rejectedModel:0,rejectedMcp:0,duplicateFrames:0,duplicateBodies:0,upstreamFailures:1};
const row=(detail:Record<string,unknown>,invocationId='run'):AcceptanceEvidence=>({id:'evidence',invocationId,kind:'diagnostic',createdAt:'2026-12-09T00:00:00Z',detail});

test('gateway projection ignores other invocations and malformed or unrecognized diagnostics',()=>{
  assert.equal(projectGatewaySummary('run',[row(diagnostic,'other')]),undefined);
  for(const bad of [{...diagnostic,policy:undefined},{...diagnostic,reason:'private secret'},{...diagnostic,activeTools:-1},{...diagnostic,httpStatus:900},{...diagnostic,event:'invented'}])
    assert.equal(readProjectGatewayDiagnostic(bad),undefined);
  const read=readProjectGatewayDiagnostic({...diagnostic,rawBody:'private',endpoint:'private-url',secret:'token'})!;
  assert.equal(read.httpStatus,500);assert.doesNotMatch(JSON.stringify(read),/private|token|rawBody/);
});

test('gateway summary uses an accessible collapsed detail and separates exit confirmation from side effects',async()=>{
  const vite=await createServer({server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ProjectGatewaySummary}=await vite.ssrLoadModule('/ProjectGatewaySummary.tsx');
    const run={id:'run',status:'interrupted',teardown:'confirmed'} as CollaborationInvocation;
    const html=renderToStaticMarkup(createElement(ProjectGatewaySummary,{run,evidence:[row({...diagnostic,rawBody:'secret-do-not-render'}),row({...diagnostic,event:'diagnostics_limited'})]}));
    assert.match(html,/HTTP 500/);assert.match(html,/<details><summary>查看诊断详情/);assert.doesNotMatch(html,/<details open|secret-do-not-render/);
    assert.match(html,/仍可能完成/);assert.match(html,/确认退出证据/);assert.match(html,/未观测到写入不证明没有副作用/);
    assert.match(html,/不是最终总数/);assert.doesNotMatch(html,/可以安全重跑|已取消所有工具|任务已失败/);
    assert.equal(renderToStaticMarkup(createElement(ProjectGatewaySummary,{run,evidence:[]})),'');
    const unknown=renderToStaticMarkup(createElement(ProjectGatewaySummary,{run:{...run,teardown:'unknown'},evidence:[row(diagnostic)]}));
    assert.match(unknown,/尚未确认退出/);
  } finally {await vite.close();}
});

test('a later HTTP 500 fence is not attributed to an earlier non-fencing HTTP 429',async()=>{
  const vite=await createServer({server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ProjectGatewaySummary}=await vite.ssrLoadModule('/ProjectGatewaySummary.tsx');
    const run={id:'run',status:'interrupted',teardown:'confirmed'} as CollaborationInvocation;
    const evidence=[row({...diagnostic,event:'upstream_failed',fenced:false,httpStatus:429}),
      row({...diagnostic,event:'upstream_failed',httpStatus:500}),row({...diagnostic,httpStatus:500})];
    const html=renderToStaticMarkup(createElement(ProjectGatewaySummary,{run,evidence}));
    assert.match(html,/模型连接已受限制 · HTTP 500/);
    assert.doesNotMatch(html,/HTTP 429/);
    assert.equal(projectGatewaySummary(run.id,evidence)!.failure!.httpStatus,429,'The earlier observation remains in history.');
    assert.equal(projectGatewaySummary(run.id,evidence)!.fence!.httpStatus,500);
    const earlierOnly=renderToStaticMarkup(createElement(ProjectGatewaySummary,{run,evidence:evidence.slice(0,1)}));
    assert.match(earlierOnly,/模型请求诊断 · HTTP 429/);assert.doesNotMatch(earlierOnly,/模型连接已受限制/);
    const truncated=renderToStaticMarkup(createElement(ProjectGatewaySummary,{run,evidence:[evidence[0],row({...diagnostic,httpStatus:undefined,reason:'incomplete_stream'})]}));
    assert.match(truncated,/模型连接已受限制/);assert.doesNotMatch(truncated,/HTTP 429/);
  } finally {await vite.close();}
});
