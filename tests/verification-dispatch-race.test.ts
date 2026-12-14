import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AppError, Store } from '../server/store.js';
import { CollaborationStore } from '../server/collaboration/store.js';
import type { ConversationMessage } from '../shared/collaboration.js';
import {CollaborationEngine} from '../server/collaboration/engine.js';

const rid = randomUUID;
const code = (name: string) => (error: unknown) => error instanceof AppError && error.code === name;
const proposal = { subject: '第七批木料账是否与实际数量相符', criteria: [
  { description: '被核验的合计等于单价乘数量' },
  { description: '材料载有签收登记' }
] };

function fixture() {
  const db = new Store(':memory:');
  const store = new CollaborationStore(db, { atomicFollowup: true });
  const room = (title = '独立：木料账') => store.create({requestId:rid(),title,memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const cid = room();
  function begin() {
    const run = store.admitNext()?.invocations[0];
    assert(run);
    store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{source:'independent-synthetic'}});
    return run.id;
  }
  function end(id: string, body = '已处理本轮合成输入。') {
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded',body);
  }
  function send(text: string, options: { attachmentIds?: string[]; privateTo?: string[] } = {}, target = cid) {
    return store.send(target,{content:'@Codex '+text,requestId:rid(),...options}).source;
  }
  const tool = (id: string, name: string, args: Record<string, unknown> = {}) => store.obligations.tool(id,name,args,rid()) as any;
  function dispatch(id: string, materials?: string[]) {
    return store.requestCollaboration(id,rid(),{targets:['claude'],content:'根据准确原件逐项核对。',delivery:{
      goal:'核对木料账并向用户告知',version:'T07',acceptance:'逐项列出实际结论和不知道的部分',
      verification:{...proposal,...(materials && {materials})}
    }});
  }
  function message(sourceId: string, target = cid): ConversationMessage {
    const m = store.detail(target).messages.find(message => message.sourceId === sourceId && message.author === 'user');
    assert(m);
    return m;
  }
  const child = () => store.obligations.list(cid).find(o => o.parentId);
  function wirePack(id: string) {
    const input = store.input(id);
    assert(input);
    const primary = JSON.parse(input.prompt.trimEnd().split('\n').at(-1)!);
    const serialized = primary.content.split('<verification-materials>\n')[1]?.split('\n</verification-materials>')[0];
    assert(serialized, 'the actual rendered request must contain an explicit complete material pack');
    return JSON.parse(serialized);
  }
  return { db, store, cid, room, begin, end, send, tool, dispatch, message, child, wirePack };
}

function pendingVerification(){
  const f=fixture(),original=f.send('待核对原文 DISPATCH-ORIGINAL：单价 123，数量 7。');f.end(f.begin());
  const message=f.message(original.id);f.send('请让同伴核对先前原件。');const author=f.begin();
  const selected=f.tool(author,'obligation_list').verificationMaterials.find((m:{id:string})=>m.id===message.id);assert(selected);
  f.dispatch(author,[selected.handle]);f.end(author);
  const withdraw=()=>f.store.cooperation.withdraw(original.id,{requestId:rid(),expectedRevision:original.revision});
  return {...f,original,withdraw};
}

test('R3 captured material withdrawal rejects cached input, prompt access and launch without rewriting the old input',()=>{
  const f=pendingVerification();try{
    const run=f.store.admitNext()!.invocations[0]!,captured=structuredClone(f.store.prepareInput(run.id));f.withdraw();
    assert.throws(()=>f.store.prepareInput(run.id),code('verification_material_changed'));
    assert.throws(()=>f.store.prompt(run.id),code('verification_material_changed'));
    assert.throws(()=>f.store.startInvocation(run.id),code('verification_material_changed'));
    assert.equal(f.store.invocation(run.id).dispatchStarted,false);assert.deepEqual(f.store.input(run.id),captured);
  }finally{f.db.close();}
});

for(const boundary of ['identity','carrier-exposure'] as const)test('R3 withdrawal during '+boundary+' does not reach the synthetic provider',async()=>{
  const f=pendingVerification();let invoked=0,providerRequests=0,withdrew=false;
  const engine=new CollaborationEngine(f.store,{probe:async()=>[],
    sessionIdentity:async()=>{if(boundary==='identity'){f.withdraw();withdrew=true;}return {supported:false,reason:'synthetic identity'};},
    invoke:async request=>{
      invoked++;if(boundary==='carrier-exposure'){await Promise.resolve();f.withdraw();withdrew=true;}
      try{request.onEvent({kind:'exposed',detail:{transport:'synthetic_provider',beforeSend:true}});providerRequests++;return {text:'should not be reached'};}
      finally{request.onEvent({kind:'process_exit',detail:{confirmed:true,code:0,source:'synthetic'}});}
    }},{workspace:process.cwd()});
  try{
    engine.start();const end=Date.now()+5000;
    while(Date.now()<end){const runs=f.store.detail(f.cid).invocations.filter(i=>i.memberId==='claude');if(runs.some(i=>!['prepared','running','cancel_requested'].includes(i.status)))break;await new Promise(r=>setTimeout(r,10));}
    assert.equal(withdrew,true);assert.equal(providerRequests,0);assert.equal(invoked,boundary==='identity'?0:1);
    assert(f.store.detail(f.cid).invocations.filter(i=>i.memberId==='claude').every(i=>i.status!=='succeeded'));
  }finally{await engine.stop();f.db.close();}
});
