import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SendMessage } from '../shared/collaboration.js';
import { Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import { requestsProjectWork } from '../server/collaboration/project-intents.js';
import { textDigest } from '../server/collaboration/visibility.js';

const query='@Claude Code 查一下当前数据库订单的数据量，告诉我统计口径。';
function fixture(atomicFollowup?:boolean) {
  const dir=mkdtempSync(join(tmpdir(),'atomic-project-entry-')),project=join(dir,'project');mkdirSync(project);
  const owner=new Store(join(dir,'private','state.sqlite'));let available=true;
  const options={atomicFollowup,workspace:project,projectWorkAvailability:()=>({available,reason:'合成承载不可用'})};
  const store=new CollaborationStore(owner,options);
  const room=store.create({requestId:randomUUID(),title:'25-A 已授权项目上下文',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation;
  const grant=(mode:'project-work'|'read-only'='project-work')=>{
    const preview=store.workbench.previewWorkspace(room.id,{path:project,mode});
    store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},room.id);
    return store.workbench.conversation(room.id).workspaceGrant!;
  };
  const finish=(target=store,content='独立答复完成。')=>{
    const run=target.admitNext()!.invocations[0]!;
    target.startInvocation(run.id);target.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_project_entry_test'}});
    target.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});target.finish(run.id,'succeeded',content);
    return run;
  };
  const submit=(input:Partial<SendMessage>={},target=store)=>target.projects.submit(room.id,{requestId:randomUUID(),content:query,...input});
  return {dir,project,owner,store,room,options,grant,finish,submit,unavailable(){available=false;},close(){owner.close();rmSync(dir,{recursive:true,force:true});}};
}

for(const content of [query,'@Claude Code 当前数据库有多少条订单？','@Codex 能核对一下这里的资料吗？','@Claude Code 这个项目的数据口径是什么？'])
  test('25-A authorized project context does not require action keywords or reject questions: '+content,()=>{
    const h=fixture(true);
    try{
      const original=h.grant();assert.equal(requestsProjectWork(content,h.store.members()),false);
      const result=h.submit({content});assert.ok('source' in result);assert.equal(result.source.projectWork,true);
      assert.equal(result.source.projectGrantRevision,original.revision);assert.equal(result.source.followupPolicy,'atomic-followup-v1');
      const run=h.store.admitNext()!.invocations[0]!,contract=h.store.contract(run.id);
      assert.equal(contract.projectWork,true);assert.equal(contract.workspaceScope,original.path);
      assert.deepEqual(h.store.workbench.conversation(h.room.id).workspaceGrant,original);
      assert.deepEqual(h.store.obligations.list(h.room.id),[]);assert.equal(h.store.projects.pending(h.room.id).length,0);
    }finally{h.close();}
  });

test('25-A the project environment leaves an ordinary answer with no collaboration or persistent responsibility',()=>{
  const h=fixture(true);
  try{
    h.grant();const result=h.submit({content:'@Claude Code 解释一下升序和降序的区别。'});
    assert.ok('source' in result && result.source.projectWork);
    h.finish(h.store,'升序从小到大，降序从大到小。');
    const d=h.store.detail(h.room.id);
    assert.equal(d.sources.length,1);assert.equal(d.invocations.length,1);assert.deepEqual(d.obligations,[]);assert.equal(d.tasks!.length,0);
    assert.equal(d.evidence.some(e=>e.kind==='tool'),false);assert.equal(h.store.admitNext(),undefined);
  }finally{h.close();}
});

for(const mode of ['default','read-only','unselected','unavailable','revoked','member-changed','account-changed'] as const)
  test('25-A ordinary messages cannot acquire project tools with '+mode+' authority',()=>{
    const h=fixture(mode==='default'?undefined:true);
    try{
      if(mode!=='unselected')h.grant(mode==='read-only'?'read-only':'project-work');
      if(mode==='unavailable')h.unavailable();
      if(mode==='revoked')h.store.workbench.revokeWorkspace(h.room.id,h.store.workbench.conversation(h.room.id).revision!,randomUUID());
      if(mode==='member-changed')h.store.saveMember({...h.store.members().find(m=>m.id==='claude')!,instructions:'已变化的成员配置'});
      if(mode==='account-changed')h.store.saveAccount({...h.store.accounts().find(a=>a.id==='claude-cli')!,name:'已变化的账户配置'});
      const grant=h.store.workbench.conversation(h.room.id).workspaceGrant;
      const result=h.submit();assert.ok('source' in result);assert.equal(result.source.projectWork,undefined);
      assert.deepEqual(h.store.workbench.conversation(h.room.id).workspaceGrant,grant);
      assert.equal(h.store.projects.pending(h.room.id).length,0);
    }finally{h.close();}
  });

for(const content of [
  '@Claude Code 只读分析当前数据。','@Claude Code 仅讨论当前数据。','@Claude Code 不要修改任何文件，核对当前数据。',
  '@Claude Code 先解释统计方法。','@Claude Code 仅咨询，这些数据来自哪里？','@Codex Do not edit files. Count the rows.',
  '@Codex Read-only consultation about the project.',
  '@Claude Code 请勿修改任何文件，仅查看订单数量。',
  '@Claude Code 统计订单数量，不要写文件。',
  '@Claude Code 核对订单数量，不要更改任何文件。',
  '@Codex Count the orders. Do not change any files.',
  '@Claude Code 请不要编辑文件，只查看结果。',
  '@Claude Code 切勿写入任何文件，核对当前数据。',
  '@Claude Code 禁止改动代码，核对当前数据。',
  '@Claude Code 不得删除文件，查看数据即可。',
  '@Claude Code 请勿对任何文件进行修改，查看当前数据。',
  '@Claude Code 不要做任何修改，核对数据即可。',
  '@Claude Code 不修改文件，先核对数据。',
  '@Codex Check the data, don’t change any files.',
  '@Codex Check the data. Please do not write to any files.',
  '@Codex Check the data; do not make any changes.',
  '@Codex Check the data without modifying files.',
  '@Codex Avoid editing files; inspect the current data.',
  '@Claude Code 不必修改表格，只要核对结论。',
  '@Claude Code 无需修改 report.csv，给出核对结论。',
  '@Claude Code 不需要编辑文件，核对数据即可。',
  '@Codex No need to modify report.csv; check the figures.',
])test('R5 natural-language constraints preserve the explicit native RW authority: '+content,()=>{
  const h=fixture(true);
  try{
    h.grant();const first=h.submit();assert.ok('source' in first && first.source.projectWork);
    const run=h.store.admitNext()!.invocations[0]!;h.store.startInvocation(run.id);
    h.store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_project_entry_test'}});
    const next=h.submit({content,deliveryMode:'continue_current'});assert.ok('source' in next);
    assert.equal(next.source.projectWork,true);
    assert.equal(next.source.projectAccessMode,'project-work');
    assert.equal(h.store.contract(run.id).workspaceGrant?.mode,'project-work');
    assert.equal(next.source.content,content);
    h.store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    h.store.finish(run.id,'succeeded','前一轮项目工作已完成。');
    const consultation=h.store.admitNext()!.invocations[0]!;
    assert.equal(h.store.contract(consultation.id).projectWork,true);
    assert.equal(h.store.contract(consultation.id).projectAccessMode,'project-work');
    assert.deepEqual(h.store.obligations.list(h.room.id),[]);
  }finally{h.close();}
});

test('25-D a restriction on one object does not discard an explicit request to edit another authorized object',()=>{
  for(const content of [
    '@Claude Code 不要修改测试，但请修复源码。',
    '@Claude Code 修复 main.ts，不必修改测试。',
    '@Codex Do not edit tests, but fix source.ts.',
  ]){
    const h=fixture(true);
    try{
      const grant=h.grant();const result=h.submit({content});
      assert.ok('source' in result);assert.equal(result.source.projectWork,true,content);
      assert.equal(result.source.content,content);assert.equal(result.source.projectGrantRevision,grant.revision);
      const run=h.store.admitNext()!.invocations[0]!;assert.equal(h.store.contract(run.id).projectWork,true);
      assert.equal(h.store.contract(run.id).workspaceScope,grant.path);
    }finally{h.close();}
  }
});

for(const scenario of ['private','excerpt','public-statement','multiple-targets','imported','unresolved'] as const)
  test('25-A '+scenario+' input cannot use the generic project-context entry',()=>{
    const h=fixture(true);
    try{
      const grant=h.grant();let input:Partial<SendMessage>={};
      if(scenario==='private')input={privateTo:['claude']};
      if(scenario==='public-statement')input={publicStatementFor:'claude'};
      if(scenario==='multiple-targets')input={content:'@Claude Code @Codex 请核对当前数据？'};
      if(scenario==='unresolved')input={resolveWhenIdle:true};
      if(scenario==='imported')h.store.visibility.put('cc_conversations',{...h.store.workbench.conversation(h.room.id),importedFor:'claude'});
      if(scenario==='excerpt'){
        h.store.send(h.room.id,{requestId:randomUUID(),content:'合成私密材料',privateTo:['claude']});
        const m=h.store.detail(h.room.id).messages[0]!;
        input={excerptRefs:[{messageId:m.id,revision:m.revision??1,digest:textDigest(m.content),start:0,end:m.content.length}],excerptTargets:['claude']};
      }
      const result=h.submit(input);assert.ok('source' in result);assert.equal(result.source.projectWork,undefined);
      assert.deepEqual(h.store.workbench.conversation(h.room.id).workspaceGrant,grant);
      assert.equal(h.store.projects.pending(h.room.id).length,0);
    }finally{h.close();}
  });

test('25-A a model API chat member does not inherit native CLI access from the room grant',()=>{
  const h=fixture(true);
  try{
    h.store.saveAccount({id:'chat-account',name:'合成API账户',provider:'anthropic',auth:'api',apiKeyEnv:'SYNTHETIC_NO_NETWORK_KEY'});
    h.store.saveMember({id:'chat',name:'聊天成员',instructions:'',carrier:'anthropic-api',accountId:'chat-account',model:'synthetic',enabled:true});
    h.store.updateConversation(h.room.id,{memberIds:['claude','codex','chat'],defaultMemberId:'claude'});
    const grant=h.grant();assert.equal(grant.memberIds!.includes('chat'),false);
    const result=h.submit({content:'@聊天成员 当前有多少行数据？'});assert.ok('source' in result);assert.equal(result.source.projectWork,undefined);
    assert.deepEqual(result.source.requestedTargets,['chat']);assert.deepEqual(h.store.workbench.conversation(h.room.id).workspaceGrant,grant);
  }finally{h.close();}
});

test('25-A changed physical directory rejects the context entry without a source or grant update',()=>{
  const h=fixture(true);
  try{
    const grant=h.grant();renameSync(h.project,h.project+'-original');mkdirSync(h.project);
    assert.throws(()=>h.submit(),/身份/);
    assert.equal(h.store.detail(h.room.id).sources.length,0);assert.equal(h.store.projects.pending(h.room.id).length,0);
    assert.deepEqual(h.store.workbench.conversation(h.room.id).workspaceGrant,grant);
  }finally{h.close();}
});

test('25-A an ordinary source replay after project authorization is never upgraded',()=>{
  const h=fixture(true);
  try{
    const input={requestId:randomUUID(),content:query},before=h.store.projects.submit(h.room.id,input);
    assert.ok('source' in before);assert.equal(before.source.projectWork,undefined);h.finish();h.grant();
    const replay=h.store.projects.submit(h.room.id,input);assert.ok('source' in replay);
    assert.equal(replay.source.id,before.source.id);assert.equal(replay.source.projectWork,undefined);
    assert.equal(h.store.detail(h.room.id).sources.length,1);
  }finally{h.close();}
});

test('25-A a legacy ordinary source replay remains ordinary after enabling the candidate',()=>{
  const h=fixture();
  try{
    h.grant();const input={requestId:randomUUID(),content:query},before=h.store.projects.submit(h.room.id,input);
    assert.ok('source' in before);assert.equal(before.source.projectWork,undefined);h.finish();
    const enabled=new CollaborationStore(h.owner,{...h.options,atomicFollowup:true});
    const replay=enabled.projects.submit(h.room.id,input);assert.ok('source' in replay);
    assert.equal(replay.source.id,before.source.id);assert.equal(replay.source.projectWork,undefined);assert.equal(replay.source.followupPolicy,undefined);
    assert.equal(enabled.detail(h.room.id).sources.length,1);
    const next=h.submit({},enabled);assert.ok('source' in next && next.source.projectWork);
  }finally{h.close();}
});
