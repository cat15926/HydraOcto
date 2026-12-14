import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ConversationDetail} from '../shared/collaboration.js';
import {projectPermissionBlock,projectPermissionLabel} from '../web/project-permissions-state.js';
const detail=()=>({conversation:{id:'room'},invocations:[],deliveries:[],queue:{sources:[]}} as unknown as ConversationDetail);
test('R5 permission labels distinguish native read-only from legacy material viewing',()=>{
 assert.equal(projectPermissionLabel('project-read-only'),'仅查看');assert.equal(projectPermissionLabel('project-work'),'允许修改');assert.equal(projectPermissionLabel('read-only'),'资料查看');assert.equal(projectPermissionLabel(),'资料查看');
});
test('R5 UI blocks unknown cleanup even for a successful terminal result',()=>{const d=detail();d.invocations=[{status:'succeeded',teardown:'unknown'}] as ConversationDetail['invocations'];assert.match(projectPermissionBlock(d)!,/退出状态/);d.invocations[0]!.teardown='confirmed';assert.equal(projectPermissionBlock(d),undefined);});
test('R5 UI must not infer readiness from cancellation being requested or all deliveries consumed',()=>{const d=detail();d.invocations=[{status:'cancel_requested',teardown:'confirmed'}] as ConversationDetail['invocations'];assert.match(projectPermissionBlock(d)!,/仍在处理/);d.invocations=[];d.queue!.sources=[{id:'queued'}] as ConversationDetail['sources'];assert.match(projectPermissionBlock(d)!,/等待投递/);});
test('R5 UI keeps imported material rooms outside native permission choices',()=>{const d=detail();d.conversation.importedFor='codex';assert.match(projectPermissionBlock(d)!,/历史会话/);});

test('R5 UI distinguishes manager stopping and unknown after author completion',()=>{const d=detail();for(const state of ['running','stopping','unknown'] as const){d.workspaceChangeBlock={owner:'project-preview-manager',state,message:'service '+state};assert.equal(projectPermissionBlock(d),'service '+state);}});
