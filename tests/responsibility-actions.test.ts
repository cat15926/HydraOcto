import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import type {ResponsibilityAction} from '../shared/responsibility-actions.js';

function fixture({legacy=false,path=':memory:'}={}){
  const owner=new Store(path),store=new CollaborationStore(owner,{atomicFollowup:true});
  const template=JSON.parse((owner.db.prepare('SELECT value FROM cc_members WHERE id=?').get('codex') as {value:string}).value);
  owner.db.prepare('INSERT INTO cc_members VALUES(?,?,?)').run('gemini',template.accountId,JSON.stringify({...template,id:'gemini',name:'Synthetic Peer'}));
  const cid=store.create({requestId:randomUUID(),title:'R2 exact actions',memberIds:['codex','claude','gemini'],defaultMemberId:'codex'}).conversation.id;
  const source=store.send(cid,{requestId:randomUUID(),content:'@Codex 请同伴核对材料，再向我交付。'}).source;
  const patch=(table:string,id:string,change:(value:any)=>void)=>{
    assert.match(table,/^cc_[a-z_]+$/);const row=JSON.parse((owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}).value);
    change(row);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(row),id);
  };
  if(legacy)patch('cc_sources',source.id,s=>{delete s.actionCustodyPolicy;});
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_R2_custody'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮结束。');};
  const id=start(),service=store.responsibilityActions;
  const perform=(run:string,name:string,args:Record<string,unknown>,key:string)=>name==='collaboration_request'
    ?store.requestCollaboration(run,key,args as Parameters<CollaborationStore['requestCollaboration']>[2])
    :store.obligations.tool(run,name,args,key);
  const call=(name:string,args:Record<string,unknown>,key=randomUUID(),run=id)=>{
    store.bindToolCall(run,name,args,key);return service.execute(run,name,args,key,()=>perform(run,name,args,key));
  };
  const good={targets:['claude'],content:'核对原资料。',delivery:{goal:'核对材料并交付',version:'V1',acceptance:'报告事实与结论'}};
  const rows=()=>store.artifacts.rows<ResponsibilityAction>('cc_responsibility_actions',cid);
  return {owner,store,cid,source,id,service,call,perform,good,rows,patch,start,finish};
}
function snapshot(owner:Store){return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(row=>{
  const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);return [table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
}));}
const code=(name:string)=>(error:unknown)=>error instanceof AppError&&error.code===name;

test('R2 first rejected dispatch creates no root; a corrected committed successor links but does not erase that failure',async()=>{
  const f=fixture();try{
    await assert.rejects(f.call('collaboration_request',{...f.good,content:'PRIVATE_PARAMETER_NEVER_DUPLICATE',delivery:{version:'V1',acceptance:'报告'}}));
    assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.store.tasks.list(f.cid).length,0);
    const rejected=f.rows()[0]!;assert.equal(rejected.state,'rejected');assert.equal(rejected.rootId,undefined);
    assert(!JSON.stringify(rejected).includes('PRIVATE_PARAMETER_NEVER_DUPLICATE'));
    await f.call('collaboration_request',f.good);const rows=f.rows(),success=rows.find(a=>a.state==='committed')!;
    const old=rows.find(a=>a.id===rejected.id)!;assert.equal(old.state,'rejected');assert.equal(old.rootId,success.rootId);assert.ok(success.rootId);
    const root=f.store.obligations.list(f.cid).find(o=>!o.parentId)!;assert.equal(f.service.unresolvedFor(root).length,1);
    assert.throws(()=>f.service.decide(f.id,{operationId:old.id,decision:'supersede',reason:'缺少目标不能借用后来成功。',replacementOperationId:success.id},randomUUID()),code('action_replacement_invalid'));
    f.service.decide(f.id,{operationId:old.id,decision:'cancel',reason:'原请求缺少目标且明确未提交，取消该请求；新请求独立保留。'},randomUUID());
    assert.equal(f.service.unresolvedFor(root).length,0);assert.equal(f.rows().find(a=>a.id===old.id)!.attempts[0]!.state,'rejected');
    const view=f.service.operatorList(f.cid)[0]!;assert.equal('parametersDigest' in view,false);assert.equal('targetDigest' in view,false);
    assert.equal('commandKey' in view.attempts[0]!,false);assert.equal('sourceDigest' in view,false);
  }finally{f.owner.close();}
});

test('R2 an exact rejected retry appends attempts, and a committed reply lost after domain commit is recovered without dispatching twice',async()=>{
  const f=fixture();try{let calls=0;const first=randomUUID();
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,first,()=>{calls++;throw new AppError(409,'temporary synthetic rejection');}));
    const key=randomUUID();const recovered=await f.service.execute(f.id,'collaboration_request',f.good,key,()=>{
      calls++;f.perform(f.id,'collaboration_request',f.good,key);throw new Error('transport disconnected after commit');
    });
    assert.equal(calls,2);assert.ok(recovered);const a=f.rows()[0]!;assert.equal(f.rows().length,1);assert.equal(a.state,'committed');
    assert.deepEqual(a.attempts.map(t=>t.state),['rejected','committed']);const settled=a.attempts[1]!.settledAt;
    const oldSources=f.store.detail(f.cid).sources.length;
    const again=await f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;throw new Error('must not repeat');});
    assert.deepEqual(again,recovered);assert.equal(calls,2);assert.equal(f.store.detail(f.cid).sources.length,oldSources);
    assert.equal(f.rows()[0]!.attempts[1]!.settledAt,settled);assert.equal(f.rows()[0]!.attempts.length,3);
    assert.ok(f.rows()[0]!.attempts[2]!.receiptCommandKey);
    assert.equal('receiptCommandKey' in f.service.operatorList(f.cid)[0]!.attempts[2]!,false);
  }finally{f.owner.close();}
});

test('R2 begin persistence failure prevents business execution; failed rejection persistence stays unresolved and cannot be replayed',async()=>{
  const f=fixture();try{const port=f.store.artifacts as unknown as {save:(...args:any[])=>unknown},original=port.save.bind(port);let calls=0;
    port.save=(table,...args)=>{if(table==='cc_responsibility_actions')throw new Error('synthetic begin failure');return original(table,...args);};
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;}));assert.equal(calls,0);assert.equal(f.rows().length,0);
    port.save=(table,row,...args)=>{if(table==='cc_responsibility_actions'&&row.state==='rejected')throw new Error('synthetic failed rejection write');return original(table,row,...args);};
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;throw new AppError(409,'business refused');}),code('action_unknown'));
    assert.equal(f.rows()[0]!.state,'started');port.save=original;
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;}),code('action_unknown'));assert.equal(calls,1);
    const a=f.rows()[0]!;const inspected=f.service.inspect(f.id,{operationId:a.id});assert.equal(inspected.action.state,'unknown');assert.equal(inspected.receiptAvailable,false);
    assert.throws(()=>f.service.decide(f.id,{operationId:a.id,decision:'cancel',reason:'不能推断未提交'},randomUUID()),code('action_not_rejected'));
    f.service.decide(f.id,{operationId:a.id,decision:'block',reason:'原提交结果仍未知，请核查。'},randomUUID());
    const count=f.rows().length;await assert.rejects(f.call('obligation_wait',{goal:'后续跟进',kind:'timer',condition:'核对',deadline:'2099-01-01T00:00:00.000Z'}),code('action_attention_required'));
    assert.equal(f.rows().length,count);assert.equal(f.store.obligations.list(f.cid).length,0);
  }finally{f.owner.close();}
});

test('R2 domain rollback and ledger success participate in one transaction',async()=>{
  const f=fixture();try{const key=randomUUID();
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,key,()=>f.store.artifacts.port.tx(()=>{
      f.perform(f.id,'collaboration_request',f.good,key);throw new AppError(409,'synthetic rollback after inner command');
    })));
    assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.rows()[0]!.state,'rejected');
    assert.equal(f.owner.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('tool:'+f.id+':'+key),undefined);
  }finally{f.owner.close();}
  const g=fixture();try{const port=g.store.artifacts as unknown as {save:(...args:any[])=>unknown},original=port.save.bind(port);
    port.save=(table,row,...args)=>{if(table==='cc_responsibility_actions'&&row.state==='committed')throw new Error('synthetic commit ledger failure');return original(table,row,...args);};
    await assert.rejects(g.call('collaboration_request',g.good));assert.equal(g.store.obligations.list(g.cid).length,0);
    assert.equal(g.rows()[0]!.state,'unknown');
  }finally{g.owner.close();}
});

test('R2 unrelated successful target/version cannot supersede failure; cancellation is explicit and immutable',async()=>{
  const f=fixture();try{
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'synthetic rejected');}));
    const old=f.rows()[0]!;await f.call('collaboration_request',{...f.good,targets:['gemini'],delivery:{...f.good.delivery,version:'V2'}});
    const replacement=f.rows().find(a=>a.state==='committed')!;
    assert.throws(()=>f.service.decide(f.id,{operationId:old.id,decision:'supersede',replacementOperationId:replacement.id,reason:'其他目标不能代替'},randomUUID()),code('action_replacement_invalid'));
    const key=randomUUID(),input={operationId:old.id,decision:'cancel',reason:'原安排未提交，明确取消。'};
    const receipt=f.service.decide(f.id,input,key);assert.deepEqual(f.service.decide(f.id,input,key),receipt);
    assert.equal(f.rows().find(a=>a.id===old.id)!.state,'rejected');
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new Error('must not repeat cancelled action');}),code('action_disposed'));
  }finally{f.owner.close();}
});

test('R2 unknown operations cannot be cancelled or substituted, while search and legacy sources are bypassed',async()=>{
  const f=fixture();try{await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new Error('unconfirmed');}));
    const a=f.rows()[0]!;assert.equal(a.state,'unknown');
    for(const decision of ['cancel','supersede'])assert.throws(()=>f.service.decide(f.id,{operationId:a.id,decision,reason:'结果未知'},randomUUID()),code('action_not_rejected'));
    const n=f.rows().length;await assert.rejects(f.service.execute(f.id,'workspace_read',{path:'synthetic'},randomUUID(),()=>{throw new Error('ordinary search failed');}));assert.equal(f.rows().length,n);
  }finally{f.owner.close();}
  const old=fixture({legacy:true});try{assert.equal(old.store.contract(old.id).actionCustodyPolicy,undefined);
    await assert.rejects(old.service.execute(old.id,'collaboration_request',old.good,randomUUID(),()=>{throw new AppError(409,'legacy');}));assert.equal(old.rows().length,0);
  }finally{old.owner.close();}
});

test('R2 missing and foreign operation IDs share a nondisclosing diagnostic and disposition cannot cross rooms',async()=>{
  const f=fixture(),g=fixture();try{
    await assert.rejects(g.service.execute(g.id,'collaboration_request',g.good,randomUUID(),()=>{throw new AppError(409,'DO_NOT_DISCLOSE');}));
    const foreign={...g.rows()[0]!,conversationId:g.cid};
    // A second real room in the same store is required to exercise an existing foreign ID.
    const other=f.store.create({requestId:randomUUID(),title:'Other scope',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
    foreign.conversationId=other.id;f.owner.db.prepare('INSERT INTO cc_responsibility_actions VALUES(?,?,?)').run(foreign.id,other.id,JSON.stringify(foreign));
    let message:string|undefined;
    for(const operationId of [randomUUID(),foreign.id]){
      assert.throws(()=>f.service.inspect(f.id,{operationId}),(error:unknown)=>{assert(error instanceof AppError);assert.equal(error.code,'action_unavailable');message??=error.message;assert.equal(error.message,message);return true;});
      assert.throws(()=>f.service.decide(f.id,{operationId,decision:'cancel',reason:'wrong scope'},randomUUID()),code('action_unavailable'));
    }
    assert.equal(f.service.listForInvocation(f.id).length,0);
  }finally{f.owner.close();g.owner.close();}
});

test('R2 failed child report can submit a real corrected report and explicitly resolve its own prior failure',async()=>{
  const f=fixture();try{await f.call('collaboration_request',f.good);f.finish(f.id);const peer=f.start();
    const child=f.store.obligations.list(f.cid).find(o=>o.parentId)!,root=f.store.obligations.list(f.cid).find(o=>!o.parentId)!;
    const args={obligationId:child.id,version:'wrong',outcome:'failed',summary:'核对发现问题。'};
    await assert.rejects(f.call('obligation_report',args,randomUUID(),peer));const old=f.rows().find(a=>a.name==='obligation_report')!;
    assert.equal(old.responsibilityId,child.id);assert.equal(old.rootId,root.id);assert.equal(f.service.unresolvedFor(child).length,1);
    await f.call('obligation_report',{...args,version:'V1'},randomUUID(),peer);
    const successor=f.rows().find(a=>a.name==='obligation_report'&&a.state==='committed')!;
    assert.throws(()=>f.service.decide(peer,{operationId:old.id,decision:'supersede',reason:'错误版本不能借用当前版本报告。',replacementOperationId:successor.id},randomUUID()),code('action_replacement_invalid'));
    f.service.decide(peer,{operationId:old.id,decision:'cancel',reason:'错误版本请求未提交，明确取消；准确版本报告独立保留。'},randomUUID());
    assert.equal(f.service.unresolvedFor(child).length,0);assert.equal(f.service.unresolvedFor(root).length,0);
    f.finish(peer);const returned=f.start();assert.equal(f.store.invocation(returned).memberId,'codex');
    assert(f.service.listForInvocation(returned).some(a=>a.id===old.id));
  }finally{f.owner.close();}
});

test('R2 explicit root registration associates earlier source failures without creating responsibility during the failure',async()=>{
  const f=fixture();try{await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'first refused');}));
    assert.equal(f.rows()[0]!.rootId,undefined);
    const root=(f.store.obligations.tool(f.id,'obligation_open',{goal:'跟进原工作'},randomUUID()) as any).obligation;
    assert.equal(f.rows()[0]!.rootId,root.id);assert.equal(f.service.unresolvedFor(root).length,1);
  }finally{f.owner.close();}
});

test('R2 missing delivery is tracked, public statements bypass, and only fixed validated diagnostics enter the ledger',async()=>{
  const f=fixture();try{
    await assert.rejects(f.call('collaboration_request',{targets:['claude'],content:'缺少委托契约'}));
    assert.equal(f.rows().length,1);assert.equal(f.rows()[0]!.state,'rejected');assert.equal(f.store.obligations.list(f.cid).length,0);
    assert.equal(await f.service.execute(f.id,'collaboration_request',{publicStatement:true},randomUUID(),()=>42),42);assert.equal(f.rows().length,1);
    for(const [code,status,expected] of [['report_revision_stale',409,'report_revision_stale'],['report_revision_stale',400,'business_rejected'],['PRIVATE_ERROR_CODE',409,'business_rejected']] as const){
      await assert.rejects(f.service.execute(f.id,'obligation_review_report',{childId:randomUUID()},randomUUID(),()=>{throw new AppError(status,'PRIVATE_ERROR_MESSAGE',code);}));
      const latest=f.rows().at(-1)!;assert.equal(latest.attempts[0]!.errorCode,expected);
      assert(!JSON.stringify(latest).includes('PRIVATE_ERROR'));
    }
  }finally{f.owner.close();}
});

test('R2 a concurrent same operation cannot dispatch twice and its new-call recovery aliases survive restart',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hydra-action-restart-')),path=join(dir,'synthetic.sqlite');
  const f=fixture({path});let reopened:Store|undefined;try{
    let release!:()=>void,calls=0;const gate=new Promise<void>(resolve=>release=resolve),key=randomUUID();
    const first=f.service.execute(f.id,'collaboration_request',f.good,key,async()=>{calls++;await gate;return f.perform(f.id,'collaboration_request',f.good,key);});
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{calls++;}),code('action_unknown'));
    assert.equal(calls,1);assert.equal(f.rows()[0]!.attempts.length,1);release();const receipt=await first;
    const alias=randomUUID();assert.deepEqual(await f.service.execute(f.id,'collaboration_request',f.good,alias,()=>{calls++;}),receipt);assert.equal(calls,1);
    const before=f.rows()[0]!;f.owner.close();reopened=new Store(path);const restored=new CollaborationStore(reopened,{atomicFollowup:true});
    assert.deepEqual(await restored.responsibilityActions.execute(f.id,'collaboration_request',f.good,alias,()=>{calls++;}),receipt);assert.equal(calls,1);
    const inspected=restored.responsibilityActions.inspect(f.id,{operationId:before.id});assert.equal(inspected.receiptAvailable,true);assert.equal(inspected.action.state,'committed');
    assert.equal(inspected.action.attempts.length,2);assert.equal(inspected.action.attempts[0]!.settledAt,before.attempts[0]!.settledAt);
  }finally{reopened?.close();try{f.owner.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

test('R2 a new root in the same room does not gain authority over the previous root actions',async()=>{
  const f=fixture();try{
    const root=(f.store.obligations.tool(f.id,'obligation_open',{goal:'原责任'},randomUUID()) as any).obligation;
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'拒绝');}));const old=f.rows()[0]!;
    assert.equal(old.rootId,root.id);f.finish(f.id);
    f.store.send(f.cid,{requestId:randomUUID(),content:'@Codex 另一件独立的工作。'});const next=f.start();
    const second=(f.store.obligations.tool(next,'obligation_open',{goal:'另一责任'},randomUUID()) as any).obligation;assert.notEqual(second.id,root.id);
    assert.throws(()=>f.service.inspect(next,{operationId:old.id}),code('action_unavailable'));
    assert.throws(()=>f.service.decide(next,{operationId:old.id,decision:'cancel',reason:'无权跨根取消'},randomUUID()),code('action_unavailable'));
    assert.equal(f.service.listForInvocation(next).length,0);assert.equal(f.service.unresolvedFor(second).length,0);
  }finally{f.owner.close();}
});

test('R2 a source-level shortcut cannot let a former owner edit an action after responsibility ownership changes',async()=>{
  const f=fixture();try{
    const root=(f.store.obligations.tool(f.id,'obligation_open',{goal:'需要真实移交的责任'},randomUUID()) as any).obligation;
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'拒绝');}));const old=f.rows()[0]!;
    // A synthetic authority mutation isolates the endpoint check without
    // bypassing the product's unresolved-action gate to perform a handoff.
    f.patch('cc_obligations',root.id,o=>{o.owner={...o.owner,memberId:'claude',instanceId:'different-instance'};});
    assert.throws(()=>f.service.inspect(f.id,{operationId:old.id}),code('action_unavailable'));
    assert.throws(()=>f.service.decide(f.id,{operationId:old.id,decision:'cancel',reason:'旧来源不能覆盖当前负责人'},randomUUID()),code('action_unavailable'));
  }finally{f.owner.close();}
});

test('R2 legacy schema 18 migration creates only empty ledger tables and preserves every existing row and unmarked contract',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hydra-action-migration-')),path=join(dir,'synthetic.sqlite');
  const f=fixture({path,legacy:true});let reopened:Store|undefined;try{
    const root=(f.store.obligations.tool(f.id,'obligation_open',{goal:'旧来源仍按旧契约处理'},randomUUID()) as any).obligation;
    assert.equal(root.actionCustodyPolicy,undefined);
    f.owner.db.exec('DROP TABLE cc_responsibility_action_attempts; DROP TABLE cc_responsibility_actions; UPDATE cc_schema SET version=18');
    const before=snapshot(f.owner);delete before.cc_schema;f.owner.close();
    reopened=new Store(path);const store=new CollaborationStore(reopened,{atomicFollowup:true});
    assert.equal(reopened.db.prepare('SELECT version FROM cc_schema').get()!.version,22);
    const after=snapshot(reopened);assert.deepEqual(after.cc_responsibility_actions,[]);assert.deepEqual(after.cc_responsibility_action_attempts,[]);
    delete after.cc_schema;delete after.cc_responsibility_actions;delete after.cc_responsibility_action_attempts;assert.deepEqual(after,before);
    assert.equal(store.contract(f.id).actionCustodyPolicy,undefined);assert.equal(store.obligations.list(f.cid)[0]!.actionCustodyPolicy,undefined);
    await assert.rejects(store.responsibilityActions.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'old contract refusal');}));
    assert.deepEqual(store.responsibilityActions.operatorList(f.cid),[]);
  }finally{reopened?.close();try{f.owner.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

test('R2 a persisted started action remains unknown after closing and reopening the database without a domain receipt',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hydra-action-unknown-')),path=join(dir,'synthetic.sqlite');
  const f=fixture({path});let reopened:Store|undefined;try{
    const original=f.store.artifacts.save.bind(f.store.artifacts);let performed=0;
    (f.store.artifacts as any).save=(table:string,row:any,...args:any[])=>{
      if(table==='cc_responsibility_actions'&&row.state==='unknown')throw new Error('synthetic loss before unknown persistence');
      return (original as any)(table,row,...args);
    };
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{performed++;throw new Error('unconfirmed interruption');}),code('action_unknown'));
    const before=f.rows()[0]!;assert.equal(before.state,'started');f.owner.close();
    reopened=new Store(path);const store=new CollaborationStore(reopened,{atomicFollowup:true}),service=store.responsibilityActions;
    const result=service.inspect(f.id,{operationId:before.id});assert.equal(result.action.state,'unknown');assert.equal(result.receiptAvailable,false);
    await assert.rejects(service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{performed++;}),code('action_unknown'));
    assert.equal(performed,1);assert.equal(store.obligations.list(f.cid).length,0);
    assert.throws(()=>service.decide(f.id,{operationId:before.id,decision:'cancel',reason:'没有回执不等于未提交'},randomUUID()),code('action_not_rejected'));
    const persisted=store.artifacts.rows<ResponsibilityAction>('cc_responsibility_actions',f.cid)[0]!;
    assert.equal(persisted.attempts.length,1);assert.equal(persisted.attempts[0]!.state,'unknown');assert.equal(persisted.parametersDigest,before.parametersDigest);
  }finally{reopened?.close();try{f.owner.close();}catch{}rmSync(dir,{recursive:true,force:true});}
});

test('R2 late association never attaches an old source revision failure to a differently revised responsibility',async()=>{
  const f=fixture();try{
    await assert.rejects(f.service.execute(f.id,'collaboration_request',f.good,randomUUID(),()=>{throw new AppError(409,'拒绝');}));const old=f.rows()[0]!;
    const root=(f.store.obligations.tool(f.id,'obligation_open',{goal:'真实创建的责任'},randomUUID()) as any).obligation;
    assert.equal(f.rows()[0]!.rootId,root.id);
    // Restore the exact pre-association value and simulate a later source
    // edition. An ID-only link must not upgrade the old failed action.
    f.owner.db.prepare('UPDATE cc_responsibility_actions SET value=? WHERE id=?').run(JSON.stringify(old),old.id);
    f.patch('cc_sources',f.source.id,s=>{s.revision++;s.content='另一个修订版本';});
    assert.equal(f.service.operatorList(f.cid)[0]!.responsibilityId,undefined);
    assert.equal(f.service.unresolvedFor(root).length,0);
    assert.equal(f.rows()[0]!.sourceRevision,old.sourceRevision);
  }finally{f.owner.close();}
});

test('R2 Chinese and space-containing versions retain exact compatibility hashes and cannot substitute different editions',async()=>{
  const f=fixture();try{
    const first={...f.good,delivery:{...f.good.delivery,version:'预算表 V1'}};
    await assert.rejects(f.service.execute(f.id,'collaboration_request',first,randomUUID(),()=>{throw new AppError(409,'拒绝');}));const failed=f.rows()[0]!;
    const next={...f.good,delivery:{...f.good.delivery,version:'预算表 V2'}};await f.call('collaboration_request',next);
    const committed=f.rows().find(a=>a.state==='committed')!;assert.notEqual(failed.targetDigest,committed.targetDigest);
    assert.throws(()=>f.service.decide(f.id,{operationId:failed.id,decision:'supersede',reason:'不同版次不能消除失败',replacementOperationId:committed.id},randomUUID()),code('action_replacement_invalid'));
    assert.equal(f.rows().find(a=>a.id===failed.id)!.disposition,undefined);
  }finally{f.owner.close();}
});

test('R2 an invalid additional recipient is hashed without disclosure and cannot be erased by success to another target set',async()=>{
  const f=fixture();try{
    await assert.rejects(f.call('collaboration_request',{...f.good,targets:['claude','PRIVATE_UNKNOWN_RECIPIENT']}));const failed=f.rows()[0]!;
    assert.deepEqual(failed.targetMemberIds,['claude']);assert(!JSON.stringify(failed).includes('PRIVATE_UNKNOWN_RECIPIENT'));
    await f.call('collaboration_request',f.good);const successor=f.rows().find(a=>a.state==='committed')!;
    assert.notEqual(failed.targetDigest,successor.targetDigest);
    assert.throws(()=>f.service.decide(f.id,{operationId:failed.id,decision:'supersede',reason:'不同目标集合不能覆盖',replacementOperationId:successor.id},randomUUID()),code('action_replacement_invalid'));
  }finally{f.owner.close();}
});
