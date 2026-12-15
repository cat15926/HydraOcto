import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { createApplication } from '../server/index.js';
import type { CollaborationRuntime, ConversationDetail } from '../shared/collaboration.js';

async function setup(t: TestContext, probe: CollaborationRuntime['probe'] = async () => []) {
  const dir = await mkdtemp(join(tmpdir(),'conversation-read-')), workspace = join(dir,'workspace');
  await mkdir(workspace);
  const app = await createApplication({port:0,dataDir:join(dir,'private'),workspace,startWorker:false,
    collaborationRuntime:{probe,invoke:async()=>{throw Error('no models');}}});
  const {url} = await app.start(), store = app.collaborationStore;
  t.after(async()=>{await app.close(); await rm(dir,{recursive:true,force:true});});
  const room = () => store.create({requestId:randomUUID(),title:'history',memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
  async function get(path:string, status=200) {
    const res=await fetch(url+'/api/'+path,{signal:AbortSignal.timeout(5000)});
    assert.equal(res.status,status,path);return res.json();
  }
  return {get,room,store};
}

test('local snapshot is independent of slow CLI checks, shares one probe, supports retry and invalidates on configuration change',async t=>{
  let calls=0;
  const gate=Promise.withResolvers<void>();
  const {get,store}=await setup(t,async()=>{
    calls++;
    if(calls===1)await gate.promise;
    if(calls===2)throw Error('private secret');
    return [];
  });
  const boot='collaboration/bootstrap?deferRuntimes=1', runtimes='collaboration/runtimes';
  const first=await get(boot);
  assert.equal(first.runtimesPending,true);
  const pending=get(runtimes), forced=get(runtimes+'?refresh=1');
  try {
    const stamp=await get('collaboration/sync');
    assert.equal(stamp.csrfToken,first.csrfToken);
    assert.equal(stamp.eventCursor,first.eventCursor);
    assert.equal((await get(boot)).runtimesPending,true);
    assert.equal(calls,1);
  } finally {gate.resolve();}
  await Promise.all([pending,forced]);
  assert.equal(calls,1);
  assert(!('runtimesPending' in await get(boot)));
  await get('collaboration/bootstrap');assert.equal(calls,1);
  const failure=await get(runtimes+'?refresh=1');
  assert(failure.failed);assert(!JSON.stringify(failure).includes('private secret'));
  assert.equal((await get(runtimes+'?refresh=1')).failed,undefined);
  store.saveMember({...store.members()[0],instructions:'updated'});
  assert.equal((await get(boot)).runtimesPending,true);
  await get('collaboration/bootstrap');assert.equal(calls,4);
});

test('recent owner messages page backwards by durable row, skip tombstones and preserve live items, references and unread count',async t=>{
  const {get,room,store}=await setup(t),cid=room(),other=room();
  const path='conversations/'+cid+'/chat', insert=store.db.prepare('INSERT INTO cc_messages VALUES(?,?,NULL,?)');
  const add=(roomId:string,n:number,extra={})=>{
    const id=randomUUID(),message={id,conversationId:roomId,author:'user',createdAt:new Date().toISOString(),content:'line-'+n,...extra};
    const r=insert.run(id,roomId,JSON.stringify(message));
    store.db.prepare('UPDATE cc_messages SET value=? WHERE id=?').run(JSON.stringify({...message,sequence:Number(r.lastInsertRowid)}),id);
    return id;
  };
  const waiting=store.send(cid,{requestId:randomUUID(),content:'pending'}).source;
  const foreign=add(other,1),first=add(cid,0),deleted=add(cid,1,{deletedAt:new Date().toISOString()});
  for(let n=2;n<122;n++)add(cid,n);
  const last=add(cid,122,{replyTo:first});
  const latest:ConversationDetail=await get(path);
  assert.equal(latest.messages.length,51);assert.equal(latest.chatPage?.unread,123);
  assert.equal(latest.messages[0].sourceId,waiting.id);assert.equal(latest.messages.at(-1)?.replyTo,first);
  assert(!latest.messages.some(m=>[deleted,first,foreign].includes(m.id)));
  const appended=add(cid,123);
  const more:ConversationDetail=await get(path+'?from='+latest.chatPage?.nextFrom);
  assert.equal(more.messages.length,102);
  assert.deepEqual(more.messages.slice(-51).map(m=>m.id),[...latest.messages.slice(1).map(m=>m.id),appended]);
  const all:ConversationDetail=await get(path+'?anchor='+first);
  assert(all.messages.some(m=>m.id===last));assert.equal(all.messages.length,124);
  await get(path+'?anchor='+foreign,404);await get(path+'?anchor='+deleted,404);
  for(const query of ['from=0','from=1&from=2','from=-2','viewer=codex','scope=public'])await get(path+'?'+query,400);
  await get('collaboration/sync?viewer=codex',400);
});

test('chat coalesces only contiguous text for one invocation and never changes the complete audit trail',async t=>{
  const {get,store,room}=await setup(t),cid=room();
  store.send(cid,{requestId:randomUUID(),content:'hi'});
  const run=store.admitNext()!.invocations[0];
  store.prepareInput(run.id);store.startInvocation(run.id);
  const text=(s:string)=>store.recordEvidence(run.id,{kind:'text',detail:{text:s}});
  text('A');text('B');
  store.recordEvidence(run.id,{kind:'tool',detail:{name:'Read',state:'started',callId:'1'}});
  text('C');
  const path='conversations/'+cid;
  const original:ConversationDetail=await get(path),display:ConversationDetail=await get(path+'/chat');
  const chunks=(d:ConversationDetail)=>d.evidence.filter(e=>e.kind==='text').map(e=>e.detail.text);
  assert.deepEqual(chunks(display),['AB','C']);assert.deepEqual(chunks(original),['A','B','C']);
  assert.equal(display.events.length,0);assert(original.events.length>0);
  assert(!display.inputManifests);assert(original.inputManifests?.length);
  assert.equal(display.contracts?.[0].historySnapshot,undefined);
  assert.equal(display.contracts?.[0].id,run.contractId);
  assert.deepEqual(await get(path),original);
});
