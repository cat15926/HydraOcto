import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {VerificationMaterials} from '../server/collaboration/verification-materials.js';
import {runtimeTools} from '../server/collaboration/runtime-common.js';
import type {Obligation} from '../shared/obligations.js';
import type {VerificationVerdict} from '../shared/verification.js';

function fixture({legacy=false,content='预算表：单价 100，数量 3，合计列为 400。请独立核对并告知结论。'}={}){
  const owner=new Store(':memory:'),store=new CollaborationStore(owner,{atomicFollowup:true});
  const cid=store.create({requestId:randomUUID(),title:'Synthetic verification',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const source=store.send(cid,{requestId:randomUUID(),content:'@Codex '+content}).source;
  const patch=(table:string,id:string,change:(value:any)=>void)=>{
    assert.match(table,/^cc_[a-z_]+$/);const row=JSON.parse((owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}).value);
    change(row);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(row),id);
  };
  if(legacy)patch('cc_sources',source.id,s=>{delete s.verificationPolicy;});
  const start=()=>{const next=store.admitNext();assert(next);const id=next.invocations[0]!.id;store.startInvocation(id);store.recordEvidence(id,{kind:'accepted',detail:{source:'synthetic_verification'}});return id;};
  const end=(id:string,body='此轮处理已结束。')=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded',body);};
  const run=start(),tool=(id:string,name:string,args:Record<string,unknown>,key=randomUUID())=>store.obligations.tool(id,name,args,key) as any;
  const proposal={subject:'预算表的金额是否正确且依据完整',criteria:[{description:'合计等于单价乘数量'},{description:'有正式批准记录'}]};
  const dispatch=(verification:any=proposal,extra:Record<string,unknown>={})=>store.requestCollaboration(run,randomUUID(),{targets:['claude'],content:'请按冻结材料独立核对，并逐项说明。',delivery:{goal:'核对预算表并告知',version:'V1',acceptance:'完整报告事实与不确定项',...extra,...(verification===undefined?{}:{verification})}});
  const children=()=>store.obligations.list(cid).filter(o=>o.parentId);
  const child=()=>children().at(-1)!;
  const root=()=>store.obligations.list(cid).find(o=>!o.parentId)!;
  const assessment=(o:Obligation,verdicts:VerificationVerdict[]=['not_met','unknown'])=>({contractKey:o.verification!.key,
    items:o.verification!.criteria.map((c,index)=>({criterionId:c.id,verdict:verdicts[index],rationale:index===0?'100 × 3 = 300，与表中 400 不符。':'未提供批准记录，不能推断已批准。',
      evidenceRefs:[{kind:'source',id:source.id,locator:index===0?'单价 100':'预算表'}]}))});
  return {owner,store,cid,source,patch,start,end,run,tool,proposal,dispatch,children,child,root,assessment};
}
const code=(name:string)=>(error:unknown)=>error instanceof AppError&&error.code===name;

test('R3 full public text reaches author and reviewer; failed object can have accepted report and completed checking task',()=>{
  const f=fixture();try{
    assert.equal(f.store.contract(f.run).verificationPolicy,'verification-v1');
    assert(f.tool(f.run,'obligation_list',{}).verificationMaterials.some((m:any)=>m.handle==='current_request'));
    f.dispatch();const original=f.child();assert(original.verification);assert(original.verificationMaterials);
    f.end(f.run);const peer=f.start(),child=f.child();
    assert.equal(f.store.contract(peer).verificationSnapshot?.contract.digest,child.verification!.digest);
    assert(f.store.input(peer)!.prompt.includes('单价 100，数量 3，合计列为 400'));
    const report=f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'表中多计 100，批准情况未知。',verification:f.assessment(child)});
    assert.equal(report.obligation.report.verification.assessment.outcome,'failed');assert.equal(report.obligation.report.verification.assessment.unknownCriterionIds.length,1);
    f.end(peer);const returned=f.start(),receipt=f.child().reportReceipts!.at(-1)!;
    assert(f.store.input(returned)!.prompt.includes('单价 100，数量 3，合计列为 400'));
    const decided=f.tool(returned,'obligation_review_report',{childId:child.id,reportRevision:receipt.reportRevision,decision:'accept',reason:'独立复核同样发现多计，批准未知。',reviewedOutcome:'failed',verification:f.assessment(child)});
    assert.equal(decided.obligation.state,'delivered');assert.equal(decided.obligation.report.outcome,'failed');
    assert.notEqual(decided.obligation.report.verification.author.memberId,decided.obligation.reportReceipts.at(-1).decision.verification.reviewer.memberId);
    const summary='预算核对完成：表中多计 100；批准情况尚未知。';
    f.tool(returned,'obligation_deliver',{summary});f.end(returned,summary);assert.equal(f.root().state,'delivered');
  }finally{f.owner.close();}
});

test('R3 supplied passed cannot override failed criteria, and missing/foreign/old criteria are rejected without saving a report',()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child(),base={obligationId:child.id,version:'V1',outcome:'failed',summary:'核对事实。'};
    assert.throws(()=>f.tool(peer,'obligation_report',{...base,outcome:'passed',verification:f.assessment(child)}),code('verification_outcome_mismatch'));
    for(const verification of [undefined,{...f.assessment(child),contractKey:'old-key'},{...f.assessment(child),items:f.assessment(child).items.slice(0,1)},
      {...f.assessment(child),items:[f.assessment(child).items[0],f.assessment(child).items[0]]}])
      assert.throws(()=>f.tool(peer,'obligation_report',{...base,verification}),code('verification_invalid'));
    assert.equal(f.child().report,undefined);assert.equal(f.child().reportSubmissions,undefined);
  }finally{f.owner.close();}
});

test('R3 citations must identify the actual frozen material and exact quoted text',()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();
    for(const ref of [{kind:'source',id:'foreign-private-id'},{kind:'source',id:f.source.id,locator:'批准已签署'}, {kind:'tool',id:f.source.id}]){
      const verification=f.assessment(child);verification.items[0]!.evidenceRefs=[ref as any];
      assert.throws(()=>f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'核对',verification}),code('verification_evidence_unavailable'));
    }assert.equal(f.child().report,undefined);
  }finally{f.owner.close();}
});

test('R3 independent reviewer disagreement preserves author report and returns same child for correction',()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();
    f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'算术不符且批准未知。',verification:f.assessment(child)});f.end(peer);
    const returned=f.start(),receipt=f.child().reportReceipts!.at(-1)!,author=structuredClone(receipt.report);
    const common={childId:child.id,reportRevision:receipt.reportRevision,reason:'我认为第二项应为不符合，请核对。',reviewedOutcome:'failed',verification:f.assessment(child,['not_met','not_met'])};
    assert.throws(()=>f.tool(returned,'obligation_review_report',{...common,decision:'accept'}),code('verification_disagreement'));
    f.tool(returned,'obligation_review_report',{...common,decision:'supplement'});
    assert.equal(f.child().id,child.id);assert.equal(f.child().state,'open');assert.deepEqual(f.child().reportReceipts!.at(-1)!.report,author);
    assert.equal(f.child().reportReceipts!.at(-1)!.decision!.verification!.disagreements.length,1);
  }finally{f.owner.close();}
});

test('R3 requiredOutcome still blocks delivery of accepted negative assessment',()=>{
  const f=fixture();try{f.dispatch(f.proposal,{requiredOutcome:'passed'});f.end(f.run);const peer=f.start(),child=f.child();
    f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'对象不符',verification:f.assessment(child)});f.end(peer);const returned=f.start();
    f.tool(returned,'obligation_review_report',{childId:child.id,reportRevision:f.child().reportReceipts!.at(-1)!.reportRevision,decision:'accept',reason:'有效的负报告',reviewedOutcome:'failed',verification:f.assessment(child)});
    assert.throws(()=>f.tool(returned,'obligation_deliver',{summary:'任务完成'}));assert.equal(f.root().state,'open');
  }finally{f.owner.close();}
});

test('R3 same-child continuation retains material/version contract and all prior judgments',async()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'对象不符',verification:f.assessment(child)});f.end(peer);const returned=f.start();
    f.tool(returned,'obligation_review_report',{childId:child.id,reportRevision:1,decision:'accept',reason:'准确负报告',reviewedOutcome:'failed',verification:f.assessment(child)});
    const before=structuredClone(f.child());await f.store.obligations.continueReport(returned,{childId:child.id,reportRevision:1,reason:'请补充算式说明'},randomUUID());
    assert.deepEqual(f.child().verification,before.verification);assert.deepEqual(f.child().verificationMaterials,before.verificationMaterials);assert.deepEqual(f.child().reportReceipts,before.reportReceipts);
    f.end(returned);const again=f.start();assert(f.store.input(again)!.prompt.includes('单价 100，数量 3，合计列为 400'));
  }finally{f.owner.close();}
});

test('R3 ordinary question and creation do not create verification; legacy contracts reject new opt-in',()=>{
  const f=fixture();try{f.end(f.run,'这是一段普通答复。');assert.equal(f.store.obligations.list(f.cid).length,0);}finally{f.owner.close();}
  const old=fixture({legacy:true});try{
    assert.equal(old.store.contract(old.run).verificationPolicy,undefined);
    assert.throws(()=>old.dispatch(),code('verification_material_unavailable'));assert.equal(old.store.obligations.list(old.cid).length,0);
    const tools=runtimeTools(old.store.contract(old.run));const schema=tools.find(t=>t.name==='collaboration_request')!.inputSchema;
    assert(!JSON.stringify(schema).includes('verification'));
  }finally{old.owner.close();}
});

test('R3 unsupported materials cannot create a half-delegation; stale material does not retain read access',()=>{
  const f=fixture();try{
    for(const materials of [['workspace_read'],['foreign-id'],[],['current_request','current_request']])assert.throws(()=>f.dispatch({...f.proposal,materials}),code('verification_material_unavailable'));
    assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.store.detail(f.cid).sources.filter(s=>s.kind==='a2a').length,0);
    f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();f.patch('cc_sources',f.source.id,s=>{s.withdrawnAt=new Date().toISOString();});
    assert.throws(()=>f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome:'failed',summary:'核对',verification:f.assessment(child)}),(error:unknown)=>error instanceof AppError&&['verification_material_changed','obligation_conflict'].includes(error.code));
  }finally{f.owner.close();}
});

test('R3 material digest excludes execution/prompt identity; immutable captured input rejects uncaptured history',()=>{
  const f=fixture();try{
    const resolver=new VerificationMaterials(f.store),a=resolver.freeze(f.run,undefined,'claude'),b=resolver.freeze(f.run,['current_request'],'claude');assert.equal(a.digest,b.digest);
    assert.throws(()=>resolver.freeze(f.run,['material_not_actually_sent'],'claude'),code('verification_material_unavailable'));
    f.patch('cc_sources',f.source.id,s=>{s.content+='changed';});assert.throws(()=>resolver.freeze(f.run,undefined,'claude'));
  }finally{f.owner.close();}
});

for(const [verdicts,outcome] of [[['met','met'],'passed'],[['met','unknown'],'blocked'],[['not_met','met'],'failed']] as const){
  test('R3 product report aggregates '+verdicts.join('/')+' as '+outcome,()=>{
    const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();
      const result=f.tool(peer,'obligation_report',{obligationId:child.id,version:'V1',outcome,summary:'合成判据真值；不代表真实模型核对。',verification:f.assessment(child,[...verdicts])});
      assert.equal(result.obligation.report.verification.assessment.outcome,outcome);
    }finally{f.owner.close();}
  });
}

test('R3 report command replay is idempotent and explicit amendment preserves prior author assessment',()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child(),key=randomUUID();
    const args={obligationId:child.id,version:'V1',outcome:'failed',summary:'初报',verification:f.assessment(child)};
    const first=f.tool(peer,'obligation_report',args,key);assert.deepEqual(f.tool(peer,'obligation_report',args,key).obligation,first.obligation);
    assert.throws(()=>f.tool(peer,'obligation_report',{...args,summary:'同调用改正文'},key));
    const next=f.tool(peer,'obligation_report',{...args,summary:'补充原算式，不改判据。'});
    assert.equal(next.obligation.reportSubmissions.length,2);assert.deepEqual(next.obligation.reportSubmissions[0],first.obligation.report);
    assert.equal(next.obligation.report.verification.reportRevision,2);
  }finally{f.owner.close();}
});

test('R3 unavailable historical text and private material handles cannot be selected',()=>{
  const f=fixture();try{
    const input=f.store.input(f.run)!;
    const raw=f.owner.db.prepare('SELECT value FROM cc_manifests WHERE id=?').get(input.manifest.id) as {value:string};
    const manifest=JSON.parse(raw.value);manifest.items=manifest.items.map((item:any)=>item.kind==='request'?{...item,representation:'omitted',complete:false}:item);
    f.owner.db.prepare('UPDATE cc_manifests SET value=? WHERE id=?').run(JSON.stringify(manifest),manifest.id);
    assert.throws(()=>f.dispatch(),code('verification_material_unavailable'));
    assert.equal(f.store.obligations.list(f.cid).length,0);
  }finally{f.owner.close();}
});

test('R3 actual tool catalog has optional verification, complete assessment schema, and no trusted machine input',()=>{
  const f=fixture();try{const catalog=runtimeTools(f.store.contract(f.run));
    const request=catalog.find(t=>t.name==='collaboration_request')!.inputSchema as any;
    assert(request.properties.delivery.properties.verification);assert(!request.properties.delivery.required.includes('verification'));
    for(const name of ['obligation_report','obligation_review_report']){
      const schema=catalog.find(t=>t.name===name)!.inputSchema as any;
      assert(schema.properties.verification);assert(!schema.required.includes('verification'));
      assert(!JSON.stringify(schema).includes('machineGate'));assert(!JSON.stringify(schema).includes('materialDigest'));
    }
  }finally{f.owner.close();}
});

test('R3 selected complete public history is delivered verbatim; unrelated prompt changes do not change its material digest',()=>{
  const f=fixture();try{f.end(f.run,'已收到材料，等待下一步。');
    const originalMessage=f.store.detail(f.cid).messages.find(m=>m.sourceId===f.source.id&&m.author==='user')!;
    f.store.send(f.cid,{requestId:randomUUID(),content:'@Codex 请基于刚才预算原文请同伴核对。'});const next=f.start();
    const resolver=new VerificationMaterials(f.store),entry=resolver.catalog(next).find(m=>m.id===originalMessage.id);assert(entry);
    const frozen=resolver.freeze(next,[entry.handle],'claude');assert.equal(frozen.items[0]!.content,originalMessage.content);
    f.store.requestCollaboration(next,randomUUID(),{targets:['claude'],content:'请只核对指定的原材料。',delivery:{goal:'预算复核',version:'V1',acceptance:'报告证据',verification:{...f.proposal,materials:[entry.handle]}}});
    f.end(next);const peer=f.start();assert(f.store.input(peer)!.prompt.includes(originalMessage.content));assert.equal(f.child().verificationMaterials!.digest,frozen.digest);
  }finally{f.owner.close();}
});

test('R3 same edition name cannot conceal changed frozen source bytes',()=>{
  const f=fixture();try{
    const resolver=new VerificationMaterials(f.store),a=resolver.freeze(f.run,undefined,'claude');
    f.dispatch();const oldContract=f.child().verification!;
    // A changed live source cannot be silently adopted by the already captured invocation.
    f.patch('cc_sources',f.source.id,s=>{s.content=s.content.replace('400','300');});
    assert.throws(()=>resolver.validate(a,f.cid,'claude'),code('verification_material_changed'));
    assert.equal(f.child().verification!.digest,oldContract.digest);assert.equal(f.child().verification!.sourceVersion,'V1');
    assert.throws(()=>resolver.freeze(f.run,undefined,'claude'));
  }finally{f.owner.close();}
});

test('R3 scalar proposal, unknown fields and oversized selection roll back domain changes',()=>{
  const f=fixture();try{
    for(const verification of [null,'rating',[],{...f.proposal,machinePass:true},{subject:'object',criteria:[]}])assert.throws(()=>f.dispatch(verification));
    assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.store.detail(f.cid).sources.filter(s=>s.kind==='a2a').length,0);
  }finally{f.owner.close();}
});

test('R3 action replacement binds criteria and material key while allowing corrected per-criterion findings',async()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();
    const base={obligationId:child.id,version:'V1',outcome:'failed',summary:'核对对象结论。'};
    const call=(args:Record<string,unknown>)=>{const key=randomUUID();f.store.bindToolCall(peer,'obligation_report',args,key);
      return f.store.responsibilityActions.execute(peer,'obligation_report',args,key,()=>f.tool(peer,'obligation_report',args,key));};
    await assert.rejects(call({...base,verification:f.assessment(child,['met','unknown'])}),code('verification_outcome_mismatch'));
    const failed=f.store.responsibilityActions.listForInvocation(peer).find(a=>a.state==='rejected')!;
    await call({...base,verification:f.assessment(child)});
    const committed=f.store.responsibilityActions.listForInvocation(peer).find(a=>a.state==='committed')!;
    f.store.responsibilityActions.decide(peer,{operationId:failed.id,decision:'supersede',replacementOperationId:committed.id,reason:'同一材料和判据，已提交更正后的逐项判断。'},randomUUID());
    assert.equal(f.store.responsibilityActions.unresolvedFor(f.child()).length,0);
  }finally{f.owner.close();}
});

test('R3 stale material key cannot be silently corrected through replacement of a failed action',async()=>{
  const f=fixture();try{f.dispatch();f.end(f.run);const peer=f.start(),child=f.child();
    const base={obligationId:child.id,version:'V1',outcome:'failed',summary:'核对。'};
    const call=(verification:unknown)=>{const key=randomUUID(),args={...base,verification};f.store.bindToolCall(peer,'obligation_report',args,key);
      return f.store.responsibilityActions.execute(peer,'obligation_report',args,key,()=>f.tool(peer,'obligation_report',args,key));};
    await assert.rejects(call({...f.assessment(child),contractKey:'a-different-material-contract'}),code('verification_invalid'));
    const rejected=f.store.responsibilityActions.listForInvocation(peer).find(a=>a.state==='rejected')!;
    await call(f.assessment(child));const success=f.store.responsibilityActions.listForInvocation(peer).find(a=>a.state==='committed')!;
    assert.throws(()=>f.store.responsibilityActions.decide(peer,{operationId:rejected.id,decision:'supersede',replacementOperationId:success.id,reason:'不能借新版消除旧目标。'},randomUUID()),code('action_replacement_invalid'));
    f.store.responsibilityActions.decide(peer,{operationId:rejected.id,decision:'cancel',reason:'原错误版本提交已明确拒绝，取消该安排。'},randomUUID());
  }finally{f.owner.close();}
});

test('R3 oversized complete public material refuses delegation atomically rather than silently truncating',()=>{
  const f=fixture({content:'核验原始长材料：'+'预算'.repeat(4200)});try{
    assert(f.store.input(f.run)!.manifest.items.some(item=>item.kind==='request'&&item.complete));
    assert.throws(()=>f.dispatch(),code('verification_material_budget'));
    assert.equal(f.store.obligations.list(f.cid).length,0);assert.equal(f.store.detail(f.cid).sources.filter(s=>s.kind==='a2a').length,0);
  }finally{f.owner.close();}
});
