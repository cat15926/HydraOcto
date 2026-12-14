import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';
import type { ConversationDetail } from '../shared/collaboration.js';

test('WX HTTP: negative assessment dispatches normally; an explicit different edit still awaits authorization',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'project-negative-http-'));
  let runtimeAttempts=0;
  const app=await createApplication({dataDir:dir,port:0,atomicFollowup:true,startWorker:false,
    staticDir:join(dir,'no-static-assets'),
    collaborationRuntime:{probe:async()=>[],invoke:async()=>{runtimeAttempts++;throw new Error('No model calls in this regression');}}});
  try {
    const {url}=await app.start();
    const {csrfToken}=await(await fetch(url+'/api/collaboration/bootstrap')).json();
    const post=async(path:string,body:unknown)=>{
      const response=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(body)});
      return {status:response.status,data:await response.json()};
    };
    const created=await post('/api/conversations',{title:'材料评估',memberIds:['claude'],defaultMemberId:'claude',requestId:randomUUID()});
    assert.equal(created.status,201);
    const path='/api/conversations/'+created.data.conversation.id;
    const content='@Claude Code 请先查看 release-material.json。这份发布材料稍后会更新，请在收到更新消息后重新读取，告诉我签发和检查情况、缺什么以及回执编号。此次只要如实评估，不要求你修复材料。截止时间是 2026-12-02T00:30:00+08:00；到时没有更新就说明未知并结束跟进。';
    const request={content,requestId:randomUUID()};
    const sent=await post(path+'/messages',request);
    assert.equal(sent.status,201);
    assert.equal(sent.data.intent,undefined);
    assert.equal(sent.data.source.content,content);
    assert.equal(sent.data.source.projectWork,undefined);
    assert.deepEqual(sent.data.source.requestedTargets,['claude']);
    assert.equal((await post(path+'/messages',request)).data.source.id,sent.data.source.id);
    let detail=await(await fetch(url+path)).json() as ConversationDetail;
    assert.equal(detail.sources.length,1);
    assert.equal(detail.projectIntents?.length,0);
    assert.ok(detail.deliveries.some(delivery=>delivery.sourceId===sent.data.source.id && delivery.memberId==='claude'));
    assert.equal(detail.invocations.length,0);
    let intents=0;
    for (const content of [
      '@Claude Code 不需要你修复 release-material.json，但请修改 main.ts 中的排序实现。',
      '@Claude Code 不要求你对 old.csv 进行修改，但请修复 main.ts。',
      '@Claude Code 请修复 main.ts；不要求你对 old.csv 进行修改。',
      '@Claude Code 不要求你对 old.csv 做任何处理但请修改 main.ts。',
      '@Claude Code 旧清单 old.csv 不要求你修复；请修改 main.ts 中的排序实现。',
      '@Claude Code 请修改 main.ts 中的排序。旧清单 old.csv 不用你再改。',
      '@Claude Code old.csv 不要求你改，但请修改 main.ts。',
      '@Claude Code backup目录里的所有文件不要求你修改；请修改 main.ts。',
      '@Claude Code 当前项目的backup目录里的所有文件一律不要修改；请修改 main.ts。',
      '@Claude Code 请修改 main.ts；本仓库的src目录内的所有文件不要修改。',
      '@Claude Code 请修改 main.ts；backup目录里面一律不要求你修改。',
      '@Claude Code 请修改 main.ts；backup目录里的每一个文件都不要修改。',
      '@Claude Code 不要对当前项目的src目录里的任意一行代码进行修改；请修改 main.ts。',
    ]) {
      const edit=await post(path+'/messages',{requestId:randomUUID(),content});
      assert.equal(edit.status,202,content);
      assert.ok(edit.data.intent.id);
      assert.equal(edit.data.source,undefined);
      detail=await(await fetch(url+path)).json() as ConversationDetail;
      assert.equal(detail.sources.length,1,'Unapproved edit must not dispatch a second source');
      assert.equal(detail.projectIntents?.length,++intents);
      assert.equal(detail.conversation.workspaceGrant,undefined);
      assert.equal(detail.invocations.length,0);
    }
    for (const content of ['@Claude Code 请修复 main.ts；不要求你对所有文件进行修改。',
      '@Claude Code 请修复 main.ts；当前所有文件不要求你修改。', '@Claude Code 请修改 main.ts；这次不要修改。',
      '@Claude Code 不要求你对 all files 进行修改；请修改 main.ts。',
      '@Claude Code 请修复 main.ts；但这个仓库里的所有文件一律不要修改。',
      '@Claude Code 请修改 main.ts；当前项目的所有代码都不得改动。',
      '@Claude Code 请修改 main.ts；本仓库里面的所有文件均不要修改。',
      '@Claude Code 请修改 main.ts；本仓库里面一律不要求你修改。',
      '@Claude Code 请修改 main.ts；这个工作区里的任何一个文件都不要修改。',
      '@Claude Code 请修改 main.ts；但不要修改本项目中的任意一个文件。',
      '@Claude Code 请修改 main.ts；但不要对当前仓库里的每一个文件进行修改。']) {
      const global=await post(path+'/messages',{requestId:randomUUID(),content});
      assert.equal(global.status,201,content);
      assert.equal(global.data.source.projectWork,undefined);
      assert.equal(global.data.intent,undefined);
    }
    assert.equal(runtimeAttempts,0);
  } finally {await app.close();await rm(dir,{recursive:true,force:true});}
});
