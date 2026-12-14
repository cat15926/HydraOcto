import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import type {ResponsibilityAction} from '../shared/responsibility-actions.js';

function fixture(){
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'Synthetic action order',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  store.send(cid,{requestId:randomUUID(),content:'@Codex 请同伴核对并交付。'});
  const start=()=>{const id=store.admitNext()!.invocations[0]!.id;store.startInvocation(id);store.recordEvidence(id,{kind:'accepted',detail:{source:'synthetic'}});return id;};
  const author=start();store.requestCollaboration(author,randomUUID(),{targets:['claude'],content:'独立核对。',delivery:{goal:'核对并告知',version:'V1',acceptance:'有效的事实报告'}});
  store.recordEvidence(author,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(author,'succeeded','已安排。');
  const id=start(),child=store.obligations.list(cid).find(o=>o.parentId)!,base={obligationId:child.id,version:'V1',outcome:'failed',summary:'核对发现不符合。'};
  const call=(args:Record<string,unknown>,perform?:(key:string)=>Promise<unknown>|unknown)=>{const key=randomUUID();store.bindToolCall(id,'obligation_report',args,key);
    return store.responsibilityActions.execute(id,'obligation_report',args,key,()=>perform?perform(key):store.obligations.tool(id,'obligation_report',args,key));};
  const rows=()=>store.artifacts.rows<ResponsibilityAction>('cc_responsibility_actions',cid).filter(a=>a.name==='obligation_report');
  const decide=(a:ResponsibilityAction,b:ResponsibilityAction)=>store.responsibilityActions.decide(id,{operationId:a.id,decision:'supersede',replacementOperationId:b.id,reason:'引用真实后继。'},randomUUID());
  return {owner,store,cid,id,child,base,call,rows,decide};
}
const invalid=(e:unknown)=>e instanceof AppError&&e.code==='action_replacement_invalid';

test('R2 equal-millisecond earlier success cannot supersede a later rejected report',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-10T00:00:00Z')});const f=fixture();try{
    await f.call(f.base);await assert.rejects(f.call({...f.base,outcome:'invalid'}));
    const [success,rejected]=f.rows();assert.equal(success!.createdAt,rejected!.createdAt);
    assert(success!.attempts[0]!.settledSequence!<rejected!.attempts[0]!.settledSequence!);
    assert.throws(()=>f.decide(rejected!,success!),invalid);assert.equal(f.rows()[1]!.disposition,undefined);
  }finally{f.owner.close();}
});

test('R2 equal-millisecond actual later successor is allowed; wall clock moving backward does not reorder commits',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-10T00:00:00Z')});const f=fixture();try{
    await assert.rejects(f.call({...f.base,outcome:'invalid'}));const rejected=f.rows()[0]!;
    t.mock.timers.setTime(new Date('2026-12-09T23:00:00Z').getTime());await f.call(f.base);const success=f.rows()[1]!;
    assert(success.createdAt<rejected.createdAt);f.decide(rejected,success);assert.equal(f.rows()[0]!.disposition!.kind,'superseded');
  }finally{f.owner.close();}
});

test('R2 a new failed attempt cannot borrow a success preceding that attempt',async()=>{
  const f=fixture();try{
    const bad={...f.base,outcome:'invalid'};await assert.rejects(f.call(bad));await f.call(f.base);await assert.rejects(f.call(bad));
    const [rejected,success]=f.rows();assert.equal(rejected!.attempts.length,2);assert.throws(()=>f.decide(rejected!,success!),invalid);
  }finally{f.owner.close();}
});

test('R2 an already in-flight success is not a newly initiated successor after another action fails',async()=>{
  const f=fixture();try{
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
    const pending=f.call(f.base,async key=>{await gate;return f.store.obligations.tool(f.id,'obligation_report',f.base,key);});
    await assert.rejects(f.call({...f.base,outcome:'invalid'}));release();await pending;
    const [success,rejected]=f.rows();assert(success!.attempts[0]!.settledSequence!>rejected!.attempts[0]!.settledSequence!);
    assert.throws(()=>f.decide(rejected!,success!),invalid);
  }finally{f.owner.close();}
});

test('R2 replaying an old committed receipt never refreshes its durable commit order',async()=>{
  const f=fixture();try{
    await f.call(f.base);const sequence=f.rows()[0]!.attempts[0]!.settledSequence!;
    await assert.rejects(f.call({...f.base,outcome:'invalid'}));await f.call(f.base,()=>{throw Error('Must not repeat committed report');});
    const [success,rejected]=f.rows();assert.equal(success!.attempts[0]!.settledSequence,sequence);assert.equal(success!.attempts[1]!.settledSequence,undefined);
    assert.throws(()=>f.decide(rejected!,success!),invalid);
    assert(!('settledSequence' in f.store.responsibilityActions.listForInvocation(f.id)[0]!.attempts[0]!));
  }finally{f.owner.close();}
});

test('R2 historical attempts without durable order cannot gain a successor proof by inspecting old receipts',async()=>{
  const f=fixture();try{
    await assert.rejects(f.call({...f.base,outcome:'invalid'}));await f.call(f.base);const [rejected,success]=f.rows();
    for(const action of [rejected!,success!]){for(const attempt of action.attempts){delete attempt.startedSequence;delete attempt.settledSequence;}
      f.owner.db.prepare('UPDATE cc_responsibility_actions SET value=? WHERE id=?').run(JSON.stringify(action),action.id);}
    f.store.responsibilityActions.inspect(f.id,{operationId:success!.id});assert.equal(f.rows()[1]!.attempts[0]!.settledSequence,undefined);
    assert.throws(()=>f.decide(rejected!,success!),invalid);
  }finally{f.owner.close();}
});
