import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import type {WorkspaceGrant} from '../shared/collaboration.js';

function captured(mode:WorkspaceGrant['mode'],atomicFollowup:boolean){
 const dir=mkdtempSync(join(realpathSync(tmpdir()),'r5-context-')),project=join(dir,'project');mkdirSync(project);const owner=new Store(':memory:');
 try{
  // Only the capability probe is synthetic. The grant UI flow, source admission,
  // contract freeze and captured input are the real Store API without patched rows.
  const store=new CollaborationStore(owner,{atomicFollowup,workspace:project,projectWorkAvailability:()=>({available:true,projectReadOnly:true})});
  const room=store.create({requestId:randomUUID(),title:'Read-only input contract',memberIds:['claude'],defaultMemberId:'claude'}).conversation;
  const preview=store.workbench.previewWorkspace(room.id,{path:project,mode});store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},room.id);
  const sent=store.projects.submit(room.id,{requestId:randomUUID(),content:mode==='project-work'?'@Claude Code 请修改项目中的 README.md。':'@Claude Code 请核对当前项目。'});assert('source'in sent);
  const invocation=store.admitNext()!.invocations[0]!,contract=store.contract(invocation.id),input=store.prepareInput(invocation.id);
  assert.equal(contract.primarySourceId,sent.source.id);assert.equal(input.manifest.contractId,contract.id);
  assert.deepEqual(store.prepareInput(invocation.id),input,'captured input must be reused, not regenerated');
  return {source:sent.source,contract,input};
 }finally{owner.close();rmSync(dir,{recursive:true,force:true});}
}
for(const marker of [false,true])test('R5 real frozen native RO input never inherits author instructions; capability-v1='+marker,()=>{
 const {source,contract,input}=captured('project-read-only',marker);
 assert.equal(source.projectAccessMode,'project-read-only');assert.equal(contract.projectAccessMode,'project-read-only');assert.equal(contract.workspaceGrant?.mode,'project-read-only');
 assert.equal(contract.toolGuidancePolicy,marker?'capability-v1':undefined);
 assert.match(input.prompt,/本轮是原生只读项目执行/);assert.match(input.prompt,/可以读取项目并使用终端查询/);
 assert.match(input.prompt,/终端可用于项目查询，文件写入仍受本轮只读隔离限制/);
 assert.doesNotMatch(input.prompt,/本轮可在用户授权的项目原目录读取[、和]修改|已写文件直接可见|项目验证先用 project_npm_test|项目验证时，先调用 project_npm_test/);
});
for(const marker of [false,true])test('R5 real RW freeze retains its prior author wording; capability-v1='+marker,()=>{
 const {contract,input}=captured('project-work',marker);
 assert.equal(contract.workspaceGrant?.mode,'project-work');assert.equal(contract.projectAccessMode,'project-work');assert.equal(contract.toolGuidancePolicy,marker?'capability-v1':undefined);
 assert.doesNotMatch(input.prompt,/本轮是原生只读项目执行/);
 assert.match(input.prompt,marker?/本轮可在用户授权的项目原目录读取和修改文件/:/本轮可在用户授权的项目原目录读取、修改文件和运行项目测试/);
});
for(const marker of [false,true])test('R5 text-only freeze remains text consultation; capability-v1='+marker,()=>{
 const {contract,input}=captured('read-only',marker);
 assert.equal(contract.workspaceGrant?.mode,'read-only');assert.equal(contract.projectWork,undefined);assert.equal(contract.projectAccessMode,undefined);
 assert.equal(contract.toolGuidancePolicy,marker?'capability-v1':undefined);
 assert.doesNotMatch(input.prompt,/本轮是原生只读项目执行|本轮可在用户授权的项目原目录读取[、和]修改/);
 assert.match(input.prompt,/工作区仍只读/);
});
