import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApplication } from '../server/index.js';
import { memberContextTool } from '../server/collaboration/member-context.js';
import type { CollaborationStore } from '../server/collaboration/store.js';
import type { OwnerRoomMaterial } from '../shared/factors.js';

const publicMarker = 'PUBLIC24-ROOM';
const privateMessage = 'PRIVATE24-CHAT-ONLY';
const observation = 'PRIVATE24-OBSERVATION';
const note = 'PRIVATE24-PERSONAL-NOTE';

async function openApp(root: string) {
  const app = await createApplication({ port:0, dataDir:join(root,'data'), workspace:join(root,'work'), startWorker:false,
    collaborationRuntime:{ probe:async()=>[], invoke:async()=>assert.fail('synthetic test must never dispatch a model') } });
  const { url } = await app.start();
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(url+path, body === undefined ? {} : {
      method:'POST',headers:{'content-type':'application/json','x-csrf-token':app.csrfToken}, body:JSON.stringify(body)
    });
    assert.equal(response.status,200,path);
    return response.json();
  };
  return {app, api, url, store:app.collaborationStore};
}

function begin(store: CollaborationStore, cid: string, content: string, privateTo?: string[]) {
  store.send(cid,{content,requestId:randomUUID(),privateTo});
  return take(store);
}
function take(store:CollaborationStore) {
  const run=store.admitNext()!.invocations[0]!;
  store.startInvocation(run.id);
  store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic'}});
  return run;
}
function finish(store: CollaborationStore, id: string, content: string) {
  store.recordEvidence(id,{kind:'process_exit',detail:{code:0,confirmed:true}});
  store.finish(id,'succeeded',content);
}
function excludes(value:unknown, markers:string[]) {
  for (const marker of markers) assert.ok(!JSON.stringify(value).includes(marker),'unexpected leakage of '+marker);
}
async function temp() {
  const root=await mkdtemp(join(tmpdir(),'hydra24-owner-test-'));
  await mkdir(join(root,'work'));
  return root;
}

test('24.4 persisted material stays with the local reader without transitively granting chat, factor, search, export or input access',async()=>{
  const root=await temp(); let h=await openApp(root);
  try {
    const cid=h.store.create({title:'核验',memberIds:['codex','claude'],defaultMemberId:'codex',requestId:randomUUID()}).conversation.id;
    const path='/api/conversations/'+cid;
    const search=(q:string,viewer?:string)=>h.api('/api/collaboration/search?conversationId='+cid+'&q='+encodeURIComponent(q)+(viewer?'&viewer='+viewer:''));
    const publicRun=begin(h.store,cid,publicMarker);
    finish(h.store,publicRun.id,'公开答复。');
    const { factorId }=await h.api(path+'/factors/issue',{requestId:randomUUID(),memberId:'claude',content:observation});
    const writer=begin(h.store,cid,privateMessage,['claude']);
    const {factorId:noteId}=h.store.factors.note(writer.id,{requestId:randomUUID(),content:note,parentIds:[factorId]});
    finish(h.store,writer.id,'已记入个人记录。');
    const ownerBefore=await h.api(path);
    const privateRow=ownerBefore.messages.find((m:{content:string})=>m.content===privateMessage);
    assert(privateRow);
    const markers=[privateMessage,observation,note,factorId,noteId,privateRow.id];
    async function verify(revoked:boolean) {
      const owner=await h.api(path);
      for (const [id,kind,content] of [[factorId,'observation',observation],[noteId,'note',note]]) {
        const material=owner.ownerMaterials.find((m:OwnerRoomMaterial)=>m.id===id);
        assert.equal(material.kind,kind); assert.equal(material.content,content); assert.equal(material.revoked,revoked);
        assert.ok((await search(content)).hits.some((hit:{id:string})=>hit.id===id));
      }
      assert((await search(privateMessage)).hits.some((hit:{id:string})=>hit.id===privateRow.id));
      const uninvited=await h.api(path+'?viewer=codex');
      assert(uninvited.messages.some((m:{content:string})=>m.content===publicMarker));
      assert(!Object.hasOwn(uninvited,'ownerMaterials'));
      excludes(uninvited,markers);
      for (const probe of [observation,note,privateMessage]) assert.deepEqual((await search(probe,'codex')).hits,[]);
      for (const uri of ['/export?viewer=codex','/factors?viewer=codex','/factors','/observer'])
        excludes(await h.api(path+uri),markers);
      const entitledFactors=await h.api(path+'/factors?viewer=claude');
      if (revoked) excludes(entitledFactors,[factorId,noteId,observation,note]);
      else assert(entitledFactors.some((f:{id:string})=>f.id===noteId));
      const reader=begin(h.store,cid,'查看公开资料，继续任务。');
      const input=h.store.input(reader.id)!;
      assert(input.prompt.includes(publicMarker));
      excludes(input,markers);
      assert.deepEqual((await h.store.memory.search({query:note,invocationId:reader.id})).hits,[]);
      finish(h.store,reader.id,'公开核验完成。');
    }
    await verify(false);
    await h.api(path+'/factors/revoke',{requestId:randomUUID(),factorId});
    await verify(true);
    await h.app.close(); h=await openApp(root);
    await verify(true);
  }finally{await h.app.close();await rm(root,{recursive:true,force:true});}
});

test('24.4 deleting an input hides its message and disables the dependent private note while the operator retains that independent note',async()=>{
  const root=await temp(),h=await openApp(root);
  try {
    const cid=h.store.create({title:'已撤回资料',memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    const path='/api/conversations/'+cid;
    await h.api(path+'/factors/issue',{requestId:randomUUID(),memberId:'claude',content:observation});
    const origin=begin(h.store,cid,privateMessage,['claude']);
    const {factorId}=h.store.factors.note(origin.id,{requestId:randomUUID(),content:note});
    finish(h.store,origin.id,'已处理。');
    const message=(await h.api(path)).messages.find((m:{content:string})=>m.content===privateMessage);
    assert(message);
    await h.api(path+'/messages/'+message.id+'/visibility',{requestId:randomUUID(),expectedRevision:message.revision??1,action:'delete'});
    const detail=await h.api(path);
    excludes(detail.messages,[privateMessage,message.id]);
    assert.deepEqual((await h.api('/api/collaboration/search?conversationId='+cid+'&q='+privateMessage)).hits,[]);
    excludes((await h.api(path+'/export')).messages,[message.id,privateMessage]);
    const retained=detail.ownerMaterials.find((m:OwnerRoomMaterial)=>m.id===factorId);
    assert(retained,'retained note must remain independently inspectable');assert.equal(retained.content,note);assert.equal(retained.sourceUnavailable,true);
    excludes(await h.api(path+'/factors?viewer=claude'),[note,factorId,privateMessage]);
    const follow=begin(h.store,cid,'根据当前可用资料核对。',['claude']);
    excludes([h.store.input(follow.id),memberContextTool(h.store,follow.id,'member_context_read',{},randomUUID())],[note,factorId,privateMessage]);
    finish(h.store,follow.id,'核对完成。');
  }finally{await h.app.close();await rm(root,{recursive:true,force:true});}
});

test('24.4 malformed or unsupported viewer and public selectors cannot silently open owner HTTP surfaces',async()=>{
  const root=await temp(),h=await openApp(root);
  try {
    const cid=h.store.create({title:'范围校验',memberIds:['claude','codex'],defaultMemberId:'claude',requestId:randomUUID()}).conversation.id;
    const writer=begin(h.store,cid,privateMessage,['claude']);
    finish(h.store,writer.id,'私密回执。');
    const path='/api/conversations/'+cid;
    const input='/api/invocations/'+writer.id+'/input';
    assert(JSON.stringify(await h.api(input)).includes(privateMessage));
    for (const endpoint of [path,path+'/export','/api/collaboration/search?q='+privateMessage+'&conversationId='+cid,
      input,'/api/collaboration/events','/api/collaboration/event-page']) {
      for (const query of ['viewer=', 'scope=public','viewer=codex&viewer=','viewer=codex&scope=public']) {
        const uri=endpoint+(endpoint.includes('?')?'&':'?')+query;
        const response=await fetch(h.url+uri);
        try {assert.equal(response.status,400,uri);excludes(await response.json(),[privateMessage]);}
        finally{if(!response.bodyUsed)await response.body?.cancel();}
      }
    }
    for (const endpoint of [input,'/api/collaboration/events','/api/collaboration/event-page']) {
      const response=await fetch(h.url+endpoint+'?viewer=codex');
      try {assert.equal(response.status,400,endpoint);}
      finally {if(!response.bodyUsed)await response.body?.cancel();}
    }
  }finally{await h.app.close();await rm(root,{recursive:true,force:true});}
});

test('24.4 local report search returns both delivered editions and their signed decisions anchored to the original user message',async()=>{
  const root=await temp(),h=await openApp(root);
  try {
    const cid=h.store.create({title:'查找验证结论',memberIds:['codex','claude'],defaultMemberId:'codex',requestId:randomUUID()}).conversation.id;
    const request='请核对清单并回报。',writer=begin(h.store,cid,request);
    const goal=h.store.obligations.tool(writer.id,'obligation_open',{goal:'核对所有项目'},randomUUID()).obligation!;
    h.store.requestCollaboration(writer.id,randomUUID(),{targets:['claude'],content:'独立核对。',delivery:{obligationId:goal.id,version:'v1',acceptance:'列出核对结果'}});
    const child=h.store.obligations.list(cid).find(row=>row.parentId===goal.id)!;
    finish(h.store,writer.id,'已发出核对请求。');
    const edition1='REPORT24-FIRST',edition2='REPORT24-SECOND',reason1='DECISION24-REWORK',reason2='DECISION24-ACCEPT';
    const submit=(detail:string)=>{
      const run=take(h.store);
      h.store.obligations.tool(run.id,'obligation_report',{obligationId:child.id,version:'v1',outcome:'passed',summary:detail},randomUUID());
      return run;
    };
    const search=(marker:string,viewer=false)=>h.api('/api/collaboration/search?conversationId='+cid+'&kinds=docs&q='+marker+(viewer?'&viewer=claude':''));
    const first=submit(edition1);
    assert.deepEqual((await search(edition1)).hits,[],'a report still awaiting confirmed release is not a delivered edition');
    finish(h.store,first.id,'已提交第一版。');
    const author=take(h.store);
    h.store.obligations.tool(author.id,'obligation_review_report',{obligationId:goal.id,childId:child.id,reportRevision:1,decision:'rework',reason:reason1},randomUUID());
    finish(h.store,author.id,'请补充遗漏项。');
    const second=submit(edition2);
    finish(h.store,second.id,'已补充。');
    const decision=take(h.store);
    h.store.obligations.tool(decision.id,'obligation_review_report',{obligationId:goal.id,childId:child.id,reportRevision:2,decision:'accept',reason:reason2},randomUUID());
    const originMessage=h.store.detail(cid).messages.find(m=>m.author==='user'&&m.content===request)!;
    const receipts=h.store.obligations.list(cid).find(o=>o.id===child.id)!.reportReceipts!;
    for(const [revision,marker] of [[1,edition1],[1,reason1],[2,edition2],[2,reason2]] as const){
      const hits=(await search(marker)).hits;
      assert.equal(hits.length,1);assert.equal(hits[0].originMessageId,originMessage.id);
      assert.equal(hits[0].id,receipts[revision-1]!.returnSourceId);
      assert.ok(hits[0].excerpt.includes(marker));
      assert.deepEqual((await search(marker,true)).hits,[]);
      assert.deepEqual((await h.store.memory.search({query:marker,kinds:['docs'],invocationId:decision.id})).hits,[]);
    }
    finish(h.store,decision.id,'已处理验收。');
  }finally{await h.app.close();await rm(root,{recursive:true,force:true});}
});
