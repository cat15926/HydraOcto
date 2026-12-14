import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {RuntimeRequest,WorkspaceGrant} from '../shared/collaboration.js';
import {assertNativeProjectAccess,claudeProjectTools,isNativeProjectReadOnly} from '../server/collaboration/native-project-access.js';
import {deriveToolCapabilities} from '../server/collaboration/capability-guidance.js';
import {runtimeTools} from '../server/collaboration/runtime-common.js';

const grant:WorkspaceGrant={mode:'project-read-only',path:'/synthetic/project',device:1,inode:2,revision:1,authorizedAt:'2026-12-10T00:00:00Z',conversationId:'room',memberIds:['codex']};
const reader={projectWork:true as const,projectAccessMode:'project-read-only' as const,workspaceGrant:grant};

test('native RO requires matching source access and workspace grant; historical RW remains compatible',()=>{
  assertNativeProjectAccess(reader);assert.equal(isNativeProjectReadOnly(reader),true);
  assert.throws(()=>assertNativeProjectAccess({...reader,projectAccessMode:undefined}));
  assert.throws(()=>assertNativeProjectAccess({...reader,projectAccessMode:'project-work'}));
  assert.throws(()=>assertNativeProjectAccess({...reader,workspaceGrant:{...grant,mode:'project-work'}}));
  assert.throws(()=>assertNativeProjectAccess({...reader,workspaceGrant:{...grant,mode:'read-only'}}));
  assertNativeProjectAccess({projectWork:true,workspaceGrant:{...grant,mode:'project-work'}});
  assertNativeProjectAccess({projectWork:undefined,workspaceGrant:{...grant,mode:'read-only'}});
});

test('malformed contradictory RO authority never projects writable capabilities',()=>{
  for(const source of [reader,{...reader,projectAccessMode:'project-work' as const},{...reader,workspaceGrant:{...grant,mode:'project-work' as const}}]){
    const scope={...source,toolGuidancePolicy:'capability-v1' as const,toolPolicyVersion:'cross-action-v1',
      mayRunProjectNpmTest:true as const,mayExportProjectFile:true as const,mayRequestProjectReview:true as const,gitDelivery:true as const};
    const c=deriveToolCapabilities(scope);assert.equal(c.projectReader,true);assert.equal(c.projectAuthor,false);
    assert.equal(c.mayDeliverGit,false);assert.equal(c.mayExportProjectFile,false);assert.equal(c.mayRequestProjectReview,false);assert.equal(c.mayRunProjectNpmTest,false);
    const names=runtimeTools(scope as RuntimeRequest).map(t=>t.name);
    for(const name of ['project_git_deliver','project_file_export','project_npm_test'])assert(!names.includes(name));
  }
});

test('Claude native RO removes direct edit/write while retaining read and terminal, even with stale approval flags',()=>{
  assert.deepEqual(claudeProjectTools(true,false,false,true),['Read','Glob','Grep','Bash']);
  assert.deepEqual(claudeProjectTools(true,false,true,true),['Read','Glob','Grep','Bash']);
  assert.deepEqual(claudeProjectTools(true,true,false,true),[]);
  assert.deepEqual(claudeProjectTools(false,false,false,true),[]);
  assert.deepEqual(claudeProjectTools(true,false,false,false),['Read','Glob','Grep','Edit','Write','Bash']);
});
