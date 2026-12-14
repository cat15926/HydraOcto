import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AppError, Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {obligationTools} from '../server/collaboration/obligation-tools.js';
import {safeToolDiagnosticText} from '../server/collaboration/tool-diagnostics.js';
import {failureEvent,remoteFailure,observedFailure} from '../server/collaboration/execution-failure.js';
import {runtimeToolErrorText} from '../server/collaboration/runtime-common.js';

const manuscript='选型 v1：按日百亿条评审；原稿标记 MANUSCRIPT_1。';
function fixture(version?:string,acknowledgePeer=true) {
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'评审交接',memberIds:['claude','codex'],defaultMemberId:'claude'}).conversation.id;
  const start=(accepted=true)=>{
    const run=store.admitNext()!.invocations[0]!;
    store.startInvocation(run.id);
    if(accepted)store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_report_review'}});
    return run.id;
  };
  const finish=(id:string,failed=false)=>{
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:failed?1:0}});
    store.finish(id,failed?'failed':'succeeded',failed?'untrusted_error_detail':'本轮结束。');
  };
  const direct=(id:string,name:string,args:Record<string,unknown>,callId:string=randomUUID())=>store.obligations.tool(id,name,args,callId) as any;
  const call=(id:string,name:string,args:Record<string,unknown>,key:string=randomUUID())=>{
    store.bindToolCall(id,name,args,key);
    return store.responsibilityActions.execute(id,name,args,key,()=>direct(id,name,args,key)) as Promise<any>;
  };
  store.send(cid,{requestId:randomUUID(),content:'@Claude 请写选型方案，交给 Codex 评审后修订交付。'});
  const author=start();
  store.requestCollaboration(author,'delegate',{targets:['codex'],content:manuscript,delivery:{goal:'选型、评审及修订交付',acceptance:'复核规模口径并列出必要修改。',...(version&&{version})}});
  const child=()=>store.obligations.list(cid).find(o=>o.parentId)!;
  const root=()=>store.obligations.list(cid).find(o=>!o.parentId)!;
  finish(author);
  const peer=start(acknowledgePeer),args={obligationId:child().id,version:child().version,outcome:'failed',summary:'口径冲突。'};
  const report=(extra:Record<string,unknown>,key?:string)=>call(peer,'obligation_report',{...args,...extra},key);
  const list=(id:string)=>direct(id,'obligation_list',{});
  const records=()=>store.responsibilityActions.operatorList(cid);
  return {owner,store,cid,start,finish,direct,call,child,root,peer,args,report,list,records};
}

test('28.3 schema and runtime agree on Unicode lengths, owner receives complete report, accepts and delivers',async()=>{
  const f=fixture();try{
    const c=f.store.contract(f.peer);
    const schema=(scope:typeof c)=>obligationTools(scope).find(t=>t.name==='obligation_report')!.inputSchema.properties as any;
    assert.equal(schema(c).summary.maxLength,2000);assert.equal(schema(c).content.maxLength,20000);
    assert.equal(schema({...c,progressPolicy:undefined}).content,undefined);
    assert(!obligationTools({...c,progressPolicy:undefined}).some(t=>t.name==='obligation_retry_report'));
    const content='核'.repeat(19999)+'验', findings=['必改：按交易笔数重新计算。','建议：重测。'];
    const receipt=await f.report({summary:'🔍'.repeat(2000),content,findings});
    assert.equal(receipt.obligation.report.content,content);
    assert.equal(f.child().reportReceipts,undefined);
    f.finish(f.peer);const reviewer=f.start();
    const listed=f.list(reviewer);
    assert.equal(listed.actions[0].originalRequest,manuscript);
    assert.equal(listed.actions[0].retryAvailable,false);
    assert.equal(listed.receipts[0].report.content,content);
    assert.deepEqual(listed.receipts[0].report.findings,findings);
    await f.call(reviewer,'obligation_review_report',{childId:f.child().id,reportRevision:1,decision:'accept',reviewedOutcome:'failed',reason:'不符项已明确。'});
    assert.equal(f.child().reportReceipts![0]!.decision?.kind,'accept');
    assert.equal(f.root().state,'open');
    await f.call(reviewer,'obligation_deliver',{summary:'已按口径修订。'});
    f.finish(reviewer);assert.equal(f.root().state,'delivered');
  }finally{f.owner.close();}
});

test('28.3 a long rejected summary stays separate, can be reused without retyping, and a same-round receipt resolves that rejection',async()=>{
  const f=fixture();try{
    const summary='PRIVATE_REJECTED_TEXT'+'字'.repeat(2001-'PRIVATE_REJECTED_TEXT'.length);
    await assert.rejects(f.report({summary}),error=>{
      const message=runtimeToolErrorText(f.store.contract(f.peer) as any,'obligation_report',error,'fallback');
      assert.match(message,/summary.*2001.*2000.*content/);
      assert(!message.includes('PRIVATE_REJECTED_TEXT'));
      return true;
    });
    assert.equal(f.child().report,undefined);
    const old=f.records()[0]!;
    assert.match(old.attempts[0]!.errorDetail!,/2001/);
    assert.equal(f.list(f.peer).obligations[0].reportDraft.summary,summary);
    assert.equal(f.store.obligations.operatorList(f.cid).find(o=>o.parentId)?.reportDraft?.summary,summary);
    for(const view of [f.records(),f.store.detail(f.cid),f.store.visibility.view(f.cid,'claude'),f.store.visibility.observer(f.cid),
       f.store.responsibilityActions.inspect(f.peer,{operationId:old.id})])assert(!JSON.stringify(view).includes('PRIVATE_REJECTED_TEXT'));
    const corrected=await f.report({draftOperationId:old.id},'correct');
    assert.equal(corrected.obligation.report.content,summary);
    assert.deepEqual(corrected,await f.report({draftOperationId:old.id},'correct'));
    assert.equal(f.records()[0]!.state,'rejected');
    assert.equal(f.records()[0]!.disposition?.replacementOperationId,f.records()[1]!.id);
    assert.equal(f.store.responsibilityActions.unresolvedFor(f.child()).length,0);
    assert.equal(f.list(f.peer).obligations[0].reportDraft,undefined);
    f.finish(f.peer);
    assert.equal(f.child().reportReceipts!.length,1);
    assert.equal(f.child().reportReceipts![0]!.report.content,summary);
  }finally{f.owner.close();}
});

test('28.3 oversized content and findings are rejected with fixed diagnostics, no arbitrary reflection or partial submission',async()=>{
  const f=fixture();try{
    for(const [input,pattern] of [
      [{content:'文'.repeat(20001)},/content.*20001.*20000/],
      [{findings:['文'.repeat(1001)]},/findings.*1001.*1000/],
      [{findings:Array(21).fill('项')},/findings.*21.*20/],
    ] as const)await assert.rejects(f.report(input),pattern);
    assert.equal(safeToolDiagnosticText(new AppError(400,'SENSITIVE','report_length_exceeded')),undefined);
    assert.equal(f.child().report,undefined);
    await f.report({});
    assert.equal(f.records().filter(r=>r.disposition?.kind==='superseded').length,3);
  }finally{f.owner.close();}
});

test('28.3 a later known success cannot clear an unknown outcome, bad version or previous receipt replay',async()=>{
  const f=fixture();try{
    const key=randomUUID();
    await f.report({},key);
    await assert.rejects(f.report({summary:'长'.repeat(2001)}));
    await f.report({},key);
    assert.equal(f.store.responsibilityActions.unresolvedFor(f.child()).length,1);
    await assert.rejects(f.report({version:'other',summary:'错'.repeat(2001)}));
    await assert.rejects(f.store.responsibilityActions.execute(f.peer,'obligation_report',{...f.args,summary:'unknown'},randomUUID(),()=>{throw new Error('lost');}));
    await f.report({summary:'修正'});
    assert.deepEqual(f.store.responsibilityActions.unresolvedFor(f.child()).map(r=>r.state),['rejected','unknown']);
    f.finish(f.peer);assert.equal(f.child().reportReceipts,undefined);
  }finally{f.owner.close();}
});

test('28.3 retry is an explicit owner decision with original text, same child and no new version or duplicate dispatch',async()=>{
  const f=fixture();try{
    const original=f.child(),summary='DRAFT'+ '文'.repeat(6000);
    await assert.rejects(f.report({summary}));
    f.finish(f.peer,true);const reviewer=f.start();
    const before=f.list(reviewer);
    assert(!JSON.stringify(before).includes('DRAFT'));
    assert.equal(before.actions[0].retryAvailable,false);
    const old=f.records()[0]!;
    f.store.responsibilityActions.decide(reviewer,{operationId:old.id,decision:'cancel',reason:'已确认未提交，保留原稿。'},randomUUID());
    assert.equal(f.list(reviewer).actions[0].retryAvailable,true);
    const retry=()=>f.call(reviewer,'obligation_retry_report',{childId:original.id,reason:'请提交短摘要和全文。'},'same');
    const result=await retry();assert.deepEqual(await retry(),result);
    assert.equal(result.version,original.version);assert.equal(result.childId,original.id);
    assert.equal(f.child().reportRetries?.length,1);
    assert(f.store.artifacts.get<any>('cc_sources',result.sourceId).content.includes(manuscript));
    assert.equal(f.store.obligations.list(f.cid).length,2);
    f.finish(reviewer);const next=f.start();
    const draft=f.list(next).obligations[0].reportDraft;
    assert.equal(draft.summary,summary);
    await f.call(next,'obligation_report',{...f.args,draftOperationId:draft.operationId});
    f.finish(next);
    assert.equal(f.child().reportReceipts![0]!.report.content,summary);
    assert.equal(f.child().reportReceipts![0]!.report.version,original.version);
  }finally{f.owner.close();}
});

test('28.3 known provider reason returns to owner, no arbitrary error text, changed original prevents retry',()=>{
  const f=fixture('版本 A');try{
    f.store.recordEvidence(f.peer,failureEvent(remoteFailure('provider','request',429)));
    f.finish(f.peer,true);const reviewer=f.start();
    const returned=f.store.visibility.primary(reviewer);
    assert.match(returned.content,/HTTP 429/);
    assert(!returned.content.includes('untrusted_error_detail'));
    assert.equal(f.list(reviewer).actions[0].retryAvailable,true);
    f.owner.db.prepare("UPDATE cc_sources SET value=json_set(value,'$.content','modified') WHERE id=?").run(f.child().originSourceId);
    assert.throws(()=>f.direct(reviewer,'obligation_retry_report',{childId:f.child().id,reason:'重试原稿。'}));
    assert.equal(f.child().reportRetries,undefined);
  }finally{f.owner.close();}
});

test('28.3 a changed manuscript must have a new edition, preserving the original review history',()=>{
  const f=fixture('选型-v1');try{
    f.finish(f.peer,true);const reviewer=f.start(),prior=f.child();
    const request=(version:string)=>f.store.requestCollaboration(reviewer,randomUUID(),{
      targets:['codex'],content:'选型 v2：改为按交易笔数估算。',delivery:{version,acceptance:'重新核算。'}});
    assert.throws(()=>request('选型-v1'),(e:unknown)=>e instanceof AppError&&e.code==='report_version_changed');
    assert.equal(f.child().state,'blocked');
    const next=request('选型-v2');
    assert.notEqual(next.childId,prior.id);
    const children=f.store.obligations.list(f.cid).filter(o=>o.parentId);
    assert.deepEqual(children.map(o=>o.version),['选型-v1','选型-v2']);
    assert.equal(children[0]!.goal,manuscript);
    assert.equal(children[0]!.state,'cancelled');
    assert.notEqual(children[0]!.reviewOrigin!.sourceDigest,children[1]!.reviewOrigin!.sourceDigest);
  }finally{f.owner.close();}
});

test('28.3 cancellation prevents draft reuse and same-manuscript retry',async()=>{
  const f=fixture();try{
    await assert.rejects(f.report({summary:'文'.repeat(2001)}));
    assert.ok(f.list(f.peer).obligations[0].reportDraft);
    f.store.recordEvidence(f.peer,{kind:'process_exit',detail:{confirmed:true,code:0}});
    f.store.finish(f.peer,'cancelled','取消。');
    const reviewer=f.start();
    const action=f.records()[0]!;
    f.store.responsibilityActions.decide(reviewer,{operationId:action.id,decision:'cancel',reason:'执行已取消，未提交。'},randomUUID());
    assert.equal(f.store.obligations.operatorList(f.cid).find(o=>o.parentId)?.reportDraft,undefined);
    assert.equal(f.list(reviewer).actions[0].retryAvailable,false);
    assert.throws(()=>f.direct(reviewer,'obligation_retry_report',{childId:f.child().id,reason:'重试原稿。'}));
    assert.equal(f.child().reportRetries,undefined);
  }finally{f.owner.close();}
});

test('28 child receives an exact version even when the visible title says V1 and record revision is 1',async()=>{
  const f=fixture();
  try{
    const child=f.child(),contract=f.store.contract(f.peer);
    const binding=contract.memberContext?.obligations.find(o=>o.id===child.id)?.reportBinding;
    assert.deepEqual(binding,{obligationId:child.id,version:child.version});
    assert(f.store.prompt(f.peer).includes(JSON.stringify(binding)));
    await assert.rejects(f.report({version:String(child.revision)}),error=>
      error instanceof AppError && error.code==='report_binding_mismatch' &&
      /version.*revision.*取消/.test(safeToolDiagnosticText(error)!));
    const rejected=f.records()[0]!;
    assert.equal(rejected.state,'rejected');
    f.store.responsibilityActions.decide(f.peer,{operationId:rejected.id,decision:'cancel',reason:'误填记录修订号，已核对本轮原稿和准确版本。'},randomUUID());
    await f.report({...binding});
    f.finish(f.peer);
    assert.equal(f.child().reportReceipts?.length,1);
    assert.equal(f.records()[0]?.disposition?.kind,'cancelled');
  }finally{f.owner.close();}
});

for (const explicit of [true,false]) test('28 early failure is reported without granting author rights, rejection='+explicit,()=>{
  const f=fixture(undefined,false);
  try{
    if(explicit)f.store.recordEvidence(f.peer,{kind:'not_accepted',detail:{status:429}});
    const event={kind:'process_exit' as const,detail:{code:37,confirmed:true}};
    f.store.recordEvidence(f.peer,failureEvent(explicit?remoteFailure('provider','request',429):observedFailure(event)!));
    assert.throws(()=>f.direct(f.peer,'obligation_report',f.args));
    f.store.recordEvidence(f.peer,event);
    f.store.finish(f.peer,'failed','sensitive outbound diagnostic');
    assert.notEqual(f.store.invocation(f.peer).acceptance,'accepted');
    const reviewer=f.start(),returned=f.store.visibility.primary(reviewer);
    assert.match(returned.content,explicit?/未被接受.*HTTP 429/:/尚未确认成员接受.*退出码为 37/);
    assert(!returned.content.includes('sensitive outbound diagnostic'));
    assert.equal(f.child().report,undefined);
    assert.equal(f.child().state,'blocked');
    assert.equal(f.child().reportRetries,undefined);
  }finally{f.owner.close();}
});
