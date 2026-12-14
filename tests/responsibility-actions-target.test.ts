import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import type {ResponsibilityAction} from '../shared/responsibility-actions.js';

const code=(name:string)=>(error:unknown)=>error instanceof AppError&&error.code===name;
function fixture(){
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'Exact requested targets',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  store.send(cid,{requestId:randomUUID(),content:'@Codex 请同伴核对材料，再向我交付。'});
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_target_regression'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮结束。');};
  const id=start(),service=store.responsibilityActions;
  const good={targets:['claude'],content:'核对原资料。',delivery:{goal:'核对材料并交付',version:'合同核对 V1',acceptance:'报告事实与结论'}};
  const perform=(run:string,name:string,args:Record<string,unknown>,key:string)=>name==='collaboration_request'
    ?store.requestCollaboration(run,key,args as Parameters<CollaborationStore['requestCollaboration']>[2]):store.obligations.tool(run,name,args,key);
  const call=(name:string,args:Record<string,unknown>,run=id)=>{const key=randomUUID();store.bindToolCall(run,name,args,key);return service.execute(run,name,args,key,()=>perform(run,name,args,key));};
  const rows=()=>store.artifacts.rows<ResponsibilityAction>('cc_responsibility_actions',cid);
  const reject=async(name:string,args:Record<string,unknown>,run=id)=>{await assert.rejects(service.execute(run,name,args,randomUUID(),()=>{throw new AppError(409,'synthetic known rejection');}));return rows().at(-1)!;};
  const supersede=(run:string,failed:ResponsibilityAction,success:ResponsibilityAction)=>service.decide(run,{operationId:failed.id,decision:'supersede',replacementOperationId:success.id,reason:'仅同一原目标可引用后继回执。'},randomUUID());
  return {owner,store,cid,id,good,service,start,finish,call,rows,reject,supersede};
}
async function childFixture(){const f=fixture();await f.call('collaboration_request',f.good);const child=f.store.obligations.list(f.cid).find(o=>o.parentId)!;f.finish(f.id);return{...f,child,peer:f.start()};}

test('R2 requested V2 report failure cannot be substituted with the actual V1 child report',async()=>{
  const f=await childFixture();try{
    const args={obligationId:f.child.id,outcome:'failed',summary:'核对不一致。'};
    await assert.rejects(f.call('obligation_report',{...args,version:'合同核对 V2'},f.peer));
    await f.call('obligation_report',{...args,version:'合同核对 V1'},f.peer);
    const pair=f.rows().filter(a=>a.name==='obligation_report'),failed=pair.find(a=>a.state==='rejected')!,success=pair.find(a=>a.state==='committed')!;
    assert.notEqual(failed.targetDigest,success.targetDigest);assert.throws(()=>f.supersede(f.peer,failed,success),code('action_replacement_invalid'));
    assert.equal(f.rows().find(a=>a.id===failed.id)!.disposition,undefined);
  }finally{f.owner.close();}
});

test('R2 review request for edition 2 cannot borrow the successful decision about edition 1',async()=>{
  const f=await childFixture();try{
    await f.call('obligation_report',{obligationId:f.child.id,version:f.child.version,outcome:'failed',summary:'负结论。'},f.peer);f.finish(f.peer);const run=f.start();
    const args={childId:f.child.id,decision:'accept',reason:'原报告已核对。',reviewedOutcome:'failed'};
    await assert.rejects(f.call('obligation_review_report',{...args,reportRevision:2},run),code('report_revision_stale'));
    await f.call('obligation_review_report',{...args,reportRevision:1},run);
    const pair=f.rows().filter(a=>a.name==='obligation_review_report');assert.throws(()=>f.supersede(run,pair[0]!,pair[1]!),code('action_replacement_invalid'));
  }finally{f.owner.close();}
});

test('R2 explicit unknown or omitted report responsibility cannot silently resolve to the bound child',async()=>{
  for(const wrong of ['unknown-private-obligation',undefined]){
    const f=await childFixture();try{
      const args={version:f.child.version,summary:'原件核对',outcome:'failed'};
      await assert.rejects(f.call('obligation_report',{...args,...(wrong===undefined?{}:{obligationId:wrong})},f.peer));
      await f.call('obligation_report',{...args,obligationId:f.child.id},f.peer);
      const pair=f.rows().filter(a=>a.name==='obligation_report');assert.throws(()=>f.supersede(f.peer,pair[0]!,pair[1]!),code('action_replacement_invalid'));
      assert(!JSON.stringify(pair[0]).includes('unknown-private-obligation'));
    }finally{f.owner.close();}
  }
});

test('R2 dispatch target includes original goal, acceptance, outcome requirement and project scope without filling omissions',async()=>{
  const variants=[{goal:'核对审批签字'},{acceptance:'核对另外一种交付物'},{requiredOutcome:'passed'}, {acceptance:''}, {goal:undefined}];
  for(const delta of variants){const f=fixture();try{
    const args={...f.good,delivery:{...f.good.delivery,...delta}},failed=await f.reject('collaboration_request',args);
    await f.call('collaboration_request',f.good);const success=f.rows().find(a=>a.state==='committed')!;
    assert.throws(()=>f.supersede(f.id,failed,success),code('action_replacement_invalid'));
  }finally{f.owner.close();}}
  const f=fixture();try{const failed=await f.reject('collaboration_request',{...f.good,projectReview:{paths:['private-path']}});
    await f.call('collaboration_request',f.good);assert.throws(()=>f.supersede(f.id,failed,f.rows().find(a=>a.state==='committed')!),code('action_replacement_invalid'));
  }finally{f.owner.close();}
});

test('R2 a same-target report may correct outcome or summary without erasing the rejected attempt',async()=>{
  const f=await childFixture();try{
    const args={obligationId:f.child.id,version:f.child.version,summary:'原核对结论'};
    await assert.rejects(f.call('obligation_report',{...args,outcome:'invalid'},f.peer));
    await f.call('obligation_report',{...args,outcome:'failed',summary:'原核对结论的完整说明'},f.peer);
    const pair=f.rows().filter(a=>a.name==='obligation_report');assert.equal(pair[0]!.targetDigest,pair[1]!.targetDigest);
    f.supersede(f.peer,pair[0]!,pair[1]!);assert.equal(f.rows().find(a=>a.id===pair[0]!.id)!.attempts[0]!.state,'rejected');
  }finally{f.owner.close();}
});

test('R2 changed recipient generation cannot reuse a rejected action identity or substitute its failure',async()=>{
  const f=fixture();try{
    const failed=await f.reject('collaboration_request',f.good);const old=f.store.roomMembers.resolve(f.cid,'claude');
    f.store.roomMembers.sync(f.cid,['codex']);f.store.roomMembers.sync(f.cid,['codex','claude']);
    assert.notEqual(f.store.roomMembers.resolve(f.cid,'claude').id,old.id);let calls=0;
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;}),code('action_replacement_invalid'));assert.equal(calls,0);
    await f.call('collaboration_request',{...f.good,content:'核对原资料，成员实例已变更。'});
    const success=f.rows().find(a=>a.state==='committed')!;assert.throws(()=>f.supersede(f.id,failed,success),code('action_replacement_invalid'));
  }finally{f.owner.close();}
});

test('R2 old weak compatibility hashes are not sufficient for superseding a failure',async()=>{
  const f=await childFixture();try{
    const args={obligationId:f.child.id,version:f.child.version,summary:'报告'};
    await assert.rejects(f.call('obligation_report',{...args,outcome:'invalid'},f.peer));await f.call('obligation_report',{...args,outcome:'failed'},f.peer);
    const pair=f.rows().filter(a=>a.name==='obligation_report');for(const action of pair){action.targetDigest='a'.repeat(64);f.owner.db.prepare('UPDATE cc_responsibility_actions SET value=? WHERE id=?').run(JSON.stringify(action),action.id);}
    assert.throws(()=>f.supersede(f.peer,pair[0]!,pair[1]!),code('action_replacement_invalid'));
  }finally{f.owner.close();}
});
