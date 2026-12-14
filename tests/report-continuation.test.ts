import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AppError,Store} from '../server/store.js';
import {CollaborationStore} from '../server/collaboration/store.js';
import {runtimeTools} from '../server/collaboration/runtime-common.js';
import type {RuntimeRequest} from '../shared/collaboration.js';

// In-memory collaboration domain and synthetic runtime evidence. No model or VM.
async function fixture({project=false,legacy=false,requiredOutcome=false,persisted=false}={}){
  const workspace=mkdtempSync(join(tmpdir(),'hydra-report-continuation-')),database=persisted?join(workspace,'synthetic.sqlite'):':memory:',owner=new Store(database);
  const store=new CollaborationStore(owner,{atomicFollowup:true,workspace,projectWorkAvailability:()=>({available:true})});
  const cid=store.create({requestId:randomUUID(),title:'R2 same report',memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation.id;
  const patch=(table:string,id:string,change:(value:any)=>void)=>{
    assert.match(table,/^cc_[a-z_]+$/);const row=JSON.parse((owner.db.prepare('SELECT value FROM '+table+' WHERE id=?').get(id) as {value:string}).value);
    change(row);owner.db.prepare('UPDATE '+table+' SET value=? WHERE id=?').run(JSON.stringify(row),id);
  };
  const start=()=>{const run=store.admitNext()!.invocations[0]!;store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_R2'}});return run.id;};
  const finish=(id:string)=>{store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(id,'succeeded','本轮已结束。');};
  const tool=(id:string,name:string,args:Record<string,unknown>,callId=randomUUID())=>store.obligations.tool(id,name,args,callId) as any;
  const read=(id:string)=>store.obligations.list(cid).find(o=>o.id===id)!;
  writeFileSync(join(workspace,'f.txt'),'V1');
  const version=project?createHash('sha256').update(Buffer.from('Ff.txt\0')).update(createHash('sha256').update('V1').digest()).digest('hex'):'V1';
  let sourceId:string;
  if(project){
    const preview=store.workbench.previewWorkspace(cid,{path:workspace,mode:'project-work',reviewMode:'project'});
    store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},cid);
    const submitted=store.projects.submit(cid,{requestId:randomUUID(),content:'@Codex 请同伴独立核对文件，再向我汇报。'});
    assert('source' in submitted);sourceId=submitted.source.id;
  }else sourceId=store.send(cid,{requestId:randomUUID(),content:'@Codex 请 Claude 独立核对日期，再汇报。'}).source.id;
  if(legacy)patch('cc_sources',sourceId,s=>{delete s.reportContinuationPolicy;});
  const author=start(),argv=['npm','test'];
  if(project)store.recordEvidence(author,{kind:'tool',detail:{origin:'project_author_test',name:'project_npm_test',state:'tested',treeExited:true,snapshotSha256:version,argv,exitCode:0}});
  const delegated=store.requestCollaboration(author,'initial-delegation',{targets:['claude'],content:'按原件独立核对并说明证据。',...(project&&{projectReview:{paths:['f.txt']}}),
    delivery:{goal:'核对并向用户告知',version,acceptance:'报告原件和实际检查结论',...(requiredOutcome&&{requiredOutcome:'passed' as const})}});
  const root=read(delegated.obligationId!),child=read(delegated.childId!);finish(author);const peer=start();
  const report=async(id:string,summary='检查不符合约定。')=>{
    if(project){await store.projectReviews.read(id,{path:'f.txt'},randomUUID(),new AbortController().signal);
      store.recordEvidence(id,{kind:'tool',detail:{origin:'project_review',name:'project_review_test',state:'tested',treeExited:true,snapshotSha256:version,argv,exitCode:1}});}
    tool(id,'obligation_report',{obligationId:child.id,version,outcome:'failed',summary});finish(id);
  };
  await report(peer);const reviewer=start();
  const accept=(id=reviewer)=>tool(id,'obligation_review_report',{childId:child.id,reportRevision:read(child.id).reportReceipts!.at(-1)!.reportRevision,decision:'accept',reason:'已核对当前证据。',reviewedOutcome:'failed'});
  const cont=(id=reviewer,extra:Record<string,unknown>={},callId=randomUUID())=>store.obligations.continueReport(id,{childId:child.id,reportRevision:read(child.id).reportReceipts!.at(-1)!.reportRevision,reason:'补充原件中审批出处的证据。',...extra},callId);
  const cleanup=()=>{owner.close();rmSync(workspace,{recursive:true,force:true});};
  return {owner,store,cid,workspace,database,patch,sourceId,author,peer,reviewer,root,child,start,finish,tool,read,report,accept,cont,version,cleanup};
}
function snapshot(owner:Store){return Object.fromEntries(owner.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'cc_*' ORDER BY name").all().map(row=>{
  const table=String(row.name);assert.match(table,/^cc_[a-z_]+$/);return[table,owner.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()];
}));}
async function rejected(f:Awaited<ReturnType<typeof fixture>>,work:()=>Promise<unknown>,code?:string){
  const before=snapshot(f.owner);await assert.rejects(work,(error:unknown)=>error instanceof AppError&&(!code||error.code===code));assert.deepEqual(snapshot(f.owner),before);
}

test('R2 accepted report continues on same root, child and version with append-only historical receipts',async()=>{
  const f=await fixture();try{
    assert.equal(f.store.contract(f.reviewer).reportContinuationPolicy,'same-child-v1');
    assert.equal(f.read(f.root.id).reportContinuationPolicy,'same-child-v1');assert.equal(f.read(f.child.id).reportRound,1);
    f.accept();const old=structuredClone(f.read(f.child.id).reportReceipts![0]);
    const list=f.tool(f.reviewer,'obligation_list',{});assert.equal(list.receipts[0].continuation.allowed,true);
    assert.equal(list.receipts[0].decisionLocked,true);assert.deepEqual(list.receipts[0].allowedDecisions,[]);
    const queued=await f.cont();assert.equal(queued.childId,f.child.id);assert.equal(queued.obligationId,f.root.id);assert.equal(queued.round,2);
    assert.notEqual(queued.sourceId,f.child.originSourceId);assert.equal(f.read(f.root.id).state,'delegated');assert.equal(f.read(f.child.id).state,'open');
    assert.equal(f.read(f.child.id).version,f.version);assert.equal(f.read(f.child.id).reportSourceId,queued.sourceId);
    assert.deepEqual(f.read(f.child.id).reportReceipts![0],old);assert.equal(f.read(f.child.id).reportContinuations!.length,1);
    f.finish(f.reviewer);const second=f.start();assert.equal(f.store.contract(second).projectWork,undefined);
    await f.report(second,'补充了原文件中审批出处，结论仍未通过。');const returned=f.start();
    assert.equal(f.read(f.child.id).report!.round,2);assert.equal(f.read(f.child.id).reportReceipts!.length,2);
    assert.equal(f.read(f.child.id).reportReceipts![1]!.reportRevision,2);assert.deepEqual(f.read(f.child.id).reportReceipts![0],old);
    f.accept(returned);assert.equal(f.read(f.root.id).state,'open');assert.equal(f.store.obligations.list(f.cid).length,2);
  }finally{f.cleanup();}
});

test('R2 same call retries recover one queued receipt; concurrent different calls cannot queue twice',async()=>{
  const f=await fixture();try{f.accept();const key=randomUUID();
    const [a,b]=await Promise.all([f.cont(f.reviewer,{},key),f.cont(f.reviewer,{},key)]);assert.deepEqual(a,b);
    const after=snapshot(f.owner);assert.deepEqual(await f.cont(f.reviewer,{},key),a);assert.deepEqual(snapshot(f.owner),after);
    await rejected(f,()=>f.cont(f.reviewer,{reason:'不同参数'},key),'idempotency_conflict');
    await rejected(f,()=>f.cont(),'report_continuation_unavailable');
    assert.equal(f.read(f.root.id).reportContinuationCount,1);assert.equal(f.read(f.child.id).reportContinuations!.length,1);
  }finally{f.cleanup();}
  const g=await fixture();try{g.accept();const outcomes=await Promise.allSettled([g.cont(),g.cont()]);
    assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);assert.equal(g.read(g.child.id).reportContinuations!.length,1);
  }finally{g.cleanup();}
});

test('R2 before acceptance retains supplement/rework, and old unmarked accepted reports remain locked',async()=>{
  const f=await fixture();try{await rejected(f,()=>f.cont(),'report_continuation_not_accepted');
    f.tool(f.reviewer,'obligation_review_report',{childId:f.child.id,reportRevision:1,decision:'supplement',reason:'补充依据。'});
    assert.equal(f.read(f.child.id).state,'open');assert.equal(f.read(f.root.id).reportContinuationCount,undefined);
  }finally{f.cleanup();}
  const old=await fixture({legacy:true});try{old.accept();const c=old.store.contract(old.reviewer);
    assert.equal(c.reportContinuationPolicy,undefined);assert.equal(runtimeTools(c as unknown as RuntimeRequest).some(t=>t.name==='obligation_continue_report'),false);
    assert.equal(old.tool(old.reviewer,'obligation_list',{}).receipts[0].continuation,undefined);
    await rejected(old,()=>old.cont());assert.equal(old.read(old.child.id).state,'delivered');
  }finally{old.cleanup();}
});

test('R2 unavailable/foreign identifiers, wrong report editions and stale policies do not change state',async()=>{
  for(const mutate of [
    (f:any)=>f.patch('cc_sources',f.child.originSourceId,(s:any)=>{s.withdrawnAt=new Date().toISOString();}),
    (f:any)=>f.patch('cc_sources',f.child.originSourceId,(s:any)=>{s.content+='Changed material';s.revision++;}),
    (f:any)=>{f.store.roomMembers.sync(f.cid,['codex']);f.store.roomMembers.sync(f.cid,['codex','claude']);},
    (f:any)=>f.patch('cc_obligations',f.child.id,(o:any)=>{delete o.reportContinuationPolicy;}),
    (f:any)=>f.patch('cc_obligations',f.root.id,(o:any)=>{o.state='cancelled';}),
    (f:any)=>f.patch('cc_obligations',f.root.id,(o:any)=>{o.state='delivered';}),
  ]){const f=await fixture();try{f.accept();mutate(f);await rejected(f,()=>f.cont());}finally{f.cleanup();}}
  const f=await fixture();try{f.accept();for(const childId of [randomUUID(),f.root.id])await rejected(f,()=>f.cont(f.reviewer,{childId}),'report_continuation_unavailable');
    for(const reportRevision of [undefined,0,2,'1'])await rejected(f,()=>f.cont(f.reviewer,{reportRevision}),'report_revision_stale');
  }finally{f.cleanup();}
});

test('R2 a committed continuation survives reopening the same database with one pending source and old acceptance intact',async()=>{
  const f=await fixture({persisted:true});let reopened:Store|undefined;
  try{f.accept();const original=structuredClone(f.read(f.child.id).reportReceipts![0]);const queued=await f.cont();f.finish(f.reviewer);f.owner.close();
    reopened=new Store(f.database);const store=new CollaborationStore(reopened,{atomicFollowup:true,workspace:f.workspace});
    const child=store.obligations.list(f.cid).find(o=>o.id===f.child.id)!;
    assert.equal(child.reportRound,2);assert.equal(child.reportSourceId,queued.sourceId);assert.deepEqual(child.reportReceipts![0],original);
    assert.equal(store.detail(f.cid).deliveries.filter(d=>d.sourceId===queued.sourceId).length,1);
    const run=store.admitNext()!.invocations[0]!;assert.equal(store.contract(run.id).primarySourceId,queued.sourceId);
    store.startInvocation(run.id);store.recordEvidence(run.id,{kind:'accepted',detail:{source:'synthetic_R2_reopened'}});
    store.obligations.tool(run.id,'obligation_report',{obligationId:child.id,version:f.version,outcome:'failed',summary:'重启后补充证据。'},randomUUID());
    store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true,code:0}});store.finish(run.id,'succeeded','已补充。');
    assert.equal(store.obligations.list(f.cid).find(o=>o.id===child.id)!.reportReceipts!.length,2);
  }finally{reopened?.close();f.cleanup();}
});

test('R2 continuation schema and guidance are opt-in and unavailable to peers with a project review scope',async()=>{
  const f=await fixture();try{
    const contract=f.store.contract(f.reviewer),req=contract as unknown as RuntimeRequest;
    const spec=runtimeTools(req).find(t=>t.name==='obligation_continue_report')!;assert.ok(spec);
    assert.deepEqual(spec.inputSchema.required,['childId','reportRevision','reason']);assert.equal(spec.inputSchema.additionalProperties,false);
    for(const override of [{reportContinuationPolicy:undefined},{toolGuidancePolicy:undefined},{responsibilityReferencePolicy:undefined},
      {visibility:{kind:'private',memberIds:['codex']}},{memberContextMode:'private'},{projectReview:{paths:['f.txt'],originalSourceId:'synthetic',grantRevision:1}}] as Partial<RuntimeRequest>[])
      assert.equal(runtimeTools({...req,...override}).some(t=>t.name==='obligation_continue_report'),false);
    assert.match(f.store.prepareInput(f.reviewer).prompt,/obligation_continue_report/);
  }finally{f.cleanup();}
});

test('R2 continuation budget is four explicit requests per root, with no fifth dispatch or reminder reset',async()=>{
  const f=await fixture();try{let reviewer=f.reviewer;f.accept(reviewer);f.patch('cc_obligations',f.child.id,o=>{o.reminderCount=1;});
    for(let round=2;round<=5;round++){
      const response=await f.cont(reviewer);assert.equal(response.round,round);assert.equal(response.remaining,5-round);assert.equal(f.read(f.child.id).reminderCount,1);
      f.finish(reviewer);const next=f.start();await f.report(next,'补充第 '+round+' 轮');reviewer=f.start();f.accept(reviewer);
    }
    assert.equal(f.read(f.root.id).reportContinuationCount,4);assert.equal(f.read(f.child.id).reportReceipts!.length,5);
    assert.equal(f.tool(reviewer,'obligation_list',{}).receipts[0].continuation.allowed,false);
    await rejected(f,()=>f.cont(reviewer),'report_continuation_limit');
  }finally{f.cleanup();}
});

test('R2 continuation refuses pending waits and old reporter executions cannot submit to a new round',async()=>{
  const f=await fixture();try{f.accept();f.patch('cc_obligations',f.root.id,o=>{o.wait={id:'wait',condition:'其他事实',deadline:'2099-01-01T00:00:00.000Z'};});
    await rejected(f,()=>f.cont(),'report_continuation_conflict');f.patch('cc_obligations',f.root.id,o=>{delete o.wait;});
    await f.cont();const before=snapshot(f.owner);
    assert.throws(()=>f.tool(f.peer,'obligation_report',{obligationId:f.child.id,version:f.version,outcome:'passed',summary:'旧轮迟到'}));
    assert.deepEqual(snapshot(f.owner),before);
  }finally{f.cleanup();}
});

test('R2 project continuation verifies the current snapshot outside the transaction and preserves original readonly scope',async()=>{
  const f=await fixture({project:true,requiredOutcome:true});try{f.accept();const original=f.store.contract(f.peer).projectReview;
    assert.equal(f.tool(f.reviewer,'obligation_list',{}).receipts[0].continuation.projectSnapshotCheckRequired,true);
    const queued=await f.cont();f.finish(f.reviewer);const resumed=f.start();assert.equal(f.store.contract(resumed).primarySourceId,queued.sourceId);
    assert.deepEqual(f.store.contract(resumed).projectReview,original);assert.equal(f.store.contract(resumed).projectWork,undefined);
    await f.report(resumed);const owner=f.start();f.accept(owner);
    assert.throws(()=>f.tool(owner,'obligation_deliver',{summary:'已经修复。'}));
    assert.equal(f.read(f.child.id).requiredOutcome,'passed');
  }finally{f.cleanup();}
});

test('R2 changed project files, revoked grants and mutation during async preflight cannot commit a continuation',async()=>{
  const changed=await fixture({project:true});try{changed.accept();writeFileSync(join(changed.workspace,'f.txt'),'V2');
    await rejected(changed,()=>changed.cont(),'report_continuation_snapshot_changed');
  }finally{changed.cleanup();}
  const revoked=await fixture({project:true});try{revoked.accept();revoked.patch('cc_conversations',revoked.cid,c=>{c.workspaceGrant.revision++;});
    await rejected(revoked,()=>revoked.cont(),'project_review_authority_changed');
  }finally{revoked.cleanup();}
  const raced=await fixture({project:true});try{raced.accept();let release!:()=>void;
    const service=raced.store.obligations as unknown as {currentVersion:(child:unknown,signal?:AbortSignal)=>Promise<string>};
    const original=service.currentVersion.bind(service);let started!:()=>void;const entered=new Promise<void>(r=>{started=r;});
    service.currentVersion=async(child,signal)=>{started();await new Promise<void>(r=>{release=r;});return original(child,signal);};
    const pending=raced.cont();await entered;raced.patch('cc_obligations',raced.root.id,o=>{o.revision++;});
    const before=snapshot(raced.owner);release();await assert.rejects(pending,(e:unknown)=>e instanceof AppError&&e.code==='report_continuation_changed');
    assert.deepEqual(snapshot(raced.owner),before);
  }finally{raced.cleanup();}
});

test('R2 concurrent asynchronous project preflights preserve same-call idempotency and distinct-call exclusivity',async()=>{
  for(const sameCall of [true,false]){
    const f=await fixture({project:true});try{f.accept();const key=randomUUID();
      const outcomes=await Promise.allSettled([f.cont(f.reviewer,{},key),f.cont(f.reviewer,{},sameCall?key:randomUUID())]);
      assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,sameCall?2:1);
      if(sameCall)assert.deepEqual(outcomes[0],outcomes[1]);
      assert.equal(f.read(f.root.id).reportContinuationCount,1);assert.equal(f.read(f.child.id).reportContinuations!.length,1);
      const sourceId=f.read(f.child.id).reportSourceId;assert.equal(f.store.detail(f.cid).deliveries.filter(d=>d.sourceId===sourceId).length,1);
    }finally{f.cleanup();}
  }
});

test('R2 cancel during snapshot preflight and mid-commit failure leave no half-created report round',async()=>{
  const f=await fixture({project:true});try{f.accept();let release!:()=>void,started!:()=>void;
    const entered=new Promise<void>(r=>{started=r;}),abort=new AbortController();
    const service=f.store.obligations as unknown as {currentVersion:(child:unknown,signal?:AbortSignal)=>Promise<string>};
    const original=service.currentVersion.bind(service);
    service.currentVersion=async(child,signal)=>{started();await new Promise<void>(r=>{release=r;});return original(child,signal);};
    const before=snapshot(f.owner),pending=f.store.obligations.continueReport(f.reviewer,{childId:f.child.id,reportRevision:1,reason:'补证'},randomUUID(),abort.signal);
    await entered;abort.abort();release();await assert.rejects(pending);assert.deepEqual(snapshot(f.owner),before);
  }finally{f.cleanup();}
  const g=await fixture();try{g.accept();const port=g.store.artifacts as unknown as {save:(...args:any[])=>unknown};
    const original=port.save.bind(port),key=randomUUID();
    port.save=(table,row,...args)=>{if(table==='cc_obligations'&&row.id===g.root.id&&row.state==='delegated')throw new Error('synthetic_commit_fault');return original(table,row,...args);};
    const before=snapshot(g.owner);await assert.rejects(g.cont(g.reviewer,{},key),/synthetic_commit_fault/);assert.deepEqual(snapshot(g.owner),before);
    port.save=original;const queued=await g.cont(g.reviewer,{},key);assert.equal(queued.round,2);assert.equal(g.read(g.root.id).reportContinuationCount,1);
  }finally{g.cleanup();}
});
