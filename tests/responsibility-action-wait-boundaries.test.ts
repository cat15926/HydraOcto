import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import type {Obligation} from '../shared/obligations.js';

// Store/SQLite boundary tests. No provider, CLI, VM or fabricated business success.
function fixture(legacy=false) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const template=JSON.parse((owner.db.prepare('SELECT value FROM cc_members WHERE id=?').get('codex') as {value:string}).value);
  owner.db.prepare('INSERT INTO cc_members VALUES(?,?,?)').run('third',template.accountId,JSON.stringify({...template,id:'third',name:'Synthetic Third'}));
  const cid=store.create({requestId:randomUUID(),title:'R2 wait boundary',memberIds:['codex','claude','third'],defaultMemberId:'codex'}).conversation.id;
  const source=store.send(cid,{requestId:randomUUID(),content:'@Codex 核对后向我交付。'}).source;
  if(legacy){delete source.actionCustodyPolicy;owner.db.prepare('UPDATE cc_sources SET value=? WHERE id=?').run(JSON.stringify(source),source.id);}
  const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);
  store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_wait_boundary'}});
  const root=(store.obligations.tool(run.id,'obligation_open',{goal:'核对后交付'},randomUUID()) as {obligation:Obligation}).obligation;
  const failDispatch=async()=>{
    const args={targets:['claude'],content:'',delivery:{obligationId:root.id,acceptance:'核对材料'}},key=randomUUID();
    store.bindToolCall(run.id,'collaboration_request',args,key);
    await assert.rejects(store.responsibilityActions.execute(run.id,'collaboration_request',args,key,
      ()=>store.requestCollaboration(run.id,key,args)));
  };
  const group=()=>store.cooperation.createGroup(cid,{requestId:randomUUID(),obligationId:root.id,
    targets:['claude','third'],question:'分别核对材料',timeoutMs:60_000},run.id);
  const opinion=()=>store.obligations.opinions.tool(run.id,'opinion_open',{obligationId:root.id,targets:['claude','third'],
    question:'分别核对材料',minimum:2,lockMode:'early',deadline:'2099-01-01T00:00:00.000Z'},randomUUID());
  const statement=()=>store.requestCollaboration(run.id,randomUUID(),{targets:['claude'],content:'请独立说明核对结果',
    publicStatement:true,statementTo:['codex','claude']});
  const state=()=>store.obligations.list(cid).find(o=>o.id===root.id)!;
  const finish=()=>{store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded','本轮结束。');};
  return {owner,store,cid,run,root,failDispatch,group,opinion,statement,state,finish};
}
const attention=(error:unknown)=>error instanceof AppError&&error.code==='action_attention_required';

for(const name of ['group','opinion','statement'] as const) test(`R2 unresolved action blocks a newly registered ${name} wait transaction`,async()=>{
  const f=fixture();try{
    await f.failDispatch();assert.equal(f.store.responsibilityActions.unresolvedFor(f.state()).length,1);
    const before=f.store.detail(f.cid).sources.length;
    assert.throws(()=>f[name](),attention);
    assert.equal(f.state().state,'open');assert.equal(f.state().wait,undefined);assert.equal(f.state().activeGroupId,undefined);
    assert.equal(f.store.detail(f.cid).sources.length,before); // no leaked invitations after rollback
    assert.equal(f.store.cooperation.groups(f.cid).length,0);
  }finally{f.owner.close();}
});

for(const name of ['group','opinion','statement'] as const) test(`R2 ordinary ${name} wait remains available without unresolved actions`,()=>{
  const f=fixture();try{assert.doesNotThrow(()=>f[name]());assert.equal(f.state().state,'waiting');}finally{f.owner.close();}
});

test('R2 an already registered group survives a later rejected action; terminal settlement records attention',async()=>{
  const f=fixture();try{
    const original=f.group().group;await f.failDispatch();f.finish();
    const root=f.state();assert.equal(root.state,'waiting');assert.equal(root.activeGroupId,original.id);
    assert.equal(root.actionAttentionIds?.length,1);assert.equal(f.store.cooperation.groups(f.cid)[0]!.state,'collecting');
    f.store.obligations.reconcile();
    assert.equal(f.state().state,'waiting');assert.equal(f.state().activeGroupId,original.id);
    assert.deepEqual(f.state().actionAttentionIds,root.actionAttentionIds);
    assert.equal(f.store.detail(f.cid).invocations.length,1); // no hidden retry
  }finally{f.owner.close();}
});

test('R2 old unmarked source is not silently upgraded at alternate waiting entry points',async()=>{
  const f=fixture(true);try{
    await f.failDispatch();assert.equal(f.store.contract(f.run.id).actionCustodyPolicy,undefined);
    assert.equal(f.store.responsibilityActions.operatorList(f.cid).length,0);
    assert.doesNotThrow(()=>f.group());assert.equal(f.state().state,'waiting');
  }finally{f.owner.close();}
});
