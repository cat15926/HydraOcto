import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {SourceWork} from '../../shared/collaboration.js';
import type {Obligation,ObligationEndpoint,ReportDraft} from '../../shared/obligations.js';
import type {ResponsibilityAction,ResponsibilityActionAttempt,ResponsibilityActionName,ResponsibilityActionView} from '../../shared/responsibility-actions.js';
import {unresolvedResponsibilityAction} from '../../shared/responsibility-actions.js';
import {AppError,canonical,now} from '../store.js';
import type {CollaborationStore} from './store.js';
import {reportLimits,safeToolDiagnosticText} from './tool-diagnostics.js';

export function migrateResponsibilityActions(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS cc_responsibility_actions(
    id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES cc_conversations(id),value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cc_responsibility_actions_room ON cc_responsibility_actions(conversation_id);
    CREATE TABLE IF NOT EXISTS cc_responsibility_action_attempts(
      command_key TEXT PRIMARY KEY,operation_id TEXT NOT NULL REFERENCES cc_responsibility_actions(id),attempt_id TEXT NOT NULL UNIQUE);
    CREATE INDEX IF NOT EXISTS cc_responsibility_action_attempt_operation ON cc_responsibility_action_attempts(operation_id);`);
}
// Bounded, pre-authorized report drafts have their own private projection.
// They must never be part of operationRecords, inspection, or decision receipts.
type StoredAction = ResponsibilityAction & {privateReportDraft?:ReportDraft};
const tracked=new Set<ResponsibilityActionName>(['collaboration_request','obligation_report','obligation_review_report',
  'obligation_retry_report','obligation_continue_report','obligation_wait','obligation_deliver','obligation_handoff']);
const guarded=new Set(['obligation_retry_report','obligation_wait','obligation_deliver','obligation_handoff']);
const hash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const without=(value:Record<string,unknown>,keys:readonly string[])=>Object.fromEntries(Object.entries(value).filter(([key])=>!keys.includes(key)));
const nonempty=(value:unknown):value is string=>typeof value==='string'&&value.trim().length>0;
const exactTargetPrefix='requested-target-v2:';
const same=(a:ObligationEndpoint,b:ObligationEndpoint)=>a.memberId===b.memberId&&a.instanceId===b.instanceId&&a.generation===b.generation;
const fail=(code:string,message:string):never=>{throw new AppError(409,message,code);};
const unavailable=():never=>{throw new AppError(404,'找不到本轮可处理的责任动作。','action_unavailable');};
const keyFor=(id:string,name:string,callId:string)=>(name==='collaboration_request'?'tool:':'obligation-tool:')+id+':'+callId;
const text=(v:unknown,label:string,max=2000)=>{
  if(typeof v!=='string'||!v.trim()||v.length>max)throw new AppError(400,label+'无效。','action_invalid');return v.trim();
};
export interface ResponsibilityActionFilter {
  excludeAttempt?:{invocationId:string;callId:string};
  includeChildren?:boolean;
}

export class ResponsibilityActionService {
  constructor(private readonly store:CollaborationStore){}
  private get port(){return this.store.artifacts.port;}
  private rows(cid:string){return this.store.artifacts.rows<StoredAction>('cc_responsibility_actions',cid);}
  private row(id:string){const r=this.store.db.prepare('SELECT value FROM cc_responsibility_actions WHERE id=?').get(id) as {value:string}|undefined;return r?JSON.parse(r.value) as StoredAction:undefined;}
  private save(a:ResponsibilityAction){a.updatedAt=now();this.store.artifacts.save('cc_responsibility_actions',a,'responsibility_action.updated');return a;}
  private sequence(a:ResponsibilityAction,t:ResponsibilityActionAttempt,state:ResponsibilityActionAttempt['state']){
    this.port.event(a.conversationId,'responsibility_action.attempt_ordered',{id:a.id,attemptId:t.id,state});
    return this.store.cursor();
  }
  private obligations(cid:string){return this.store.obligations.list(cid);}
  private enabled(id:string){return this.store.contract(id).actionCustodyPolicy==='exact-action-v1';}
  private actor(id:string){
    const run=this.store.invocation(id),c=this.store.contract(id),source=this.store.visibility.primary(id);
    if(!this.enabled(id)||!c.roomMember||c.visibility||source.visibility||source.withdrawnAt||c.roomRuleTurn?.kind==='player'||
       c.memberContext?.mode==='private'||c.memberContext?.publicStatement||run.acceptance!=='accepted')return unavailable();
    this.store.tasks.actor(id);this.store.visibility.validateInvocation(id);this.store.roomMembers.assertCurrent(c.roomMember,run.conversationId,run.memberId);
    if(source.id!==c.primarySourceId||source.revision!==c.sourceRevision||this.store.sourceDigest(source)!==c.sourceDigest)unavailable();
    const issuer:ObligationEndpoint={memberId:run.memberId,instanceId:c.roomMember.id,generation:c.roomMember.generation};
    return {run,c,source,issuer};
  }
  private linked(sourceId:string,cid:string,issuer:ObligationEndpoint){
    const ids=new Set((this.store.db.prepare('SELECT obligation_id FROM cc_obligation_sources WHERE source_id=?').all(sourceId) as {obligation_id:string}[]).map(r=>r.obligation_id));
    return this.obligations(cid).filter(o=>ids.has(o.id)&&same(o.owner,issuer));
  }
  private binding(sourceId:string,cid:string,issuer:ObligationEndpoint){
    const candidates=this.linked(sourceId,cid,issuer);return candidates.length===1?candidates[0]:undefined;
  }
  private associated(a:ResponsibilityAction):ResponsibilityAction{
    if(a.responsibilityId)return a;
    const row=this.store.db.prepare('SELECT value FROM cc_sources WHERE id=?').get(a.sourceId) as {value:string}|undefined;
    if(!row)return a;
    const source=JSON.parse(row.value) as SourceWork;
    if(source.conversationId!==a.conversationId||source.revision!==a.sourceRevision||this.store.sourceDigest(source)!==a.sourceDigest)return a;
    const bound=this.binding(a.sourceId,a.conversationId,a.issuer);
    return bound?.actionCustodyPolicy==='exact-action-v1'?{...a,responsibilityId:bound.id,rootId:bound.parentId??bound.id}:a;
  }
  private current(id:string){
    const actor=this.actor(id);
    const bindings=this.linked(actor.source.id,actor.run.conversationId,actor.issuer).filter(o=>
      o.actionCustodyPolicy==='exact-action-v1'&&o.currentSourceId===actor.source.id);
    return {...actor,bindings};
  }
  private visible(a:ResponsibilityAction,current:ReturnType<ResponsibilityActionService['current']>){
    if(a.conversationId!==current.run.conversationId)return false;
    if(!a.responsibilityId&&same(a.issuer,current.issuer)&&a.sourceId===current.source.id&&a.sourceRevision===current.source.revision&&a.sourceDigest===this.store.sourceDigest(current.source))return true;
    return current.bindings.some(o=>a.responsibilityId===o.id||!o.parentId&&a.rootId===o.id);
  }
  private authorized(id:string,operationId:unknown){
    const current=this.current(id),raw=typeof operationId==='string'?this.row(operationId):undefined;
    if(!raw)return unavailable();const action=this.associated(raw);if(!this.visible(action,current))return unavailable();return {action,current};
  }
  private view(a:StoredAction):ResponsibilityActionView{
    const {privateReportDraft:_draft,sourceDigest:_source,parametersDigest:_parameters,targetDigest:_target,committedCommandKey:_receipt,attempts,...publicFields}=a;
    return {...publicFields,attempts:attempts.map(({commandKey:_key,receiptCommandKey:_alias,startedSequence:_start,settledSequence:_settle,...attempt})=>attempt)};
  }
  /** The operator and the original submitting instance may open the draft separately. */
  reportDraft(child:Obligation):ReportDraft|undefined{
    if(!child.parentId||!child.reviewOrigin||['cancelled','delivered','awaiting_acceptance'].includes(child.state))return;
    const draft=this.rows(child.conversationId).find(a=>a.privateReportDraft&&a.name==='obligation_report'&&
      a.state==='rejected'&&a.responsibilityId===child.id&&a.rootId===child.parentId&&a.targetChildId===child.id&&
      same(a.issuer,child.owner)&&a.privateReportDraft.version===child.version)?.privateReportDraft;
    if(!draft)return;
    const run=this.store.invocation(draft.invocationId);
    if(run.cancelRevision||run.status==='cancelled'||run.conversationId!==child.conversationId||
       run.memberId!==child.owner.memberId||run.roomMember?.id!==child.owner.instanceId||
       run.roomMember.generation!==child.owner.generation)return;
    // Reuse across invocations is limited to the explicit retry chain. A later
    // supplement, acceptance or different version must not inherit this draft.
    const submittedSource=this.store.contract(draft.invocationId).primarySourceId;
    if(submittedSource!==child.currentSourceId&&!child.reportRetries?.some(r=>r.previousSourceId===submittedSource))return;
    if(child.report?.invocationId!==draft.invocationId&&child.report)return;
    return draft;
  }
  private keepDraft(a:StoredAction,id:string,args:Record<string,unknown>){
    if(a.name!=='obligation_report'||!a.targetDigest.startsWith(exactTargetPrefix)||!a.targetChildId||
       typeof args.summary!=='string'||typeof args.version!=='string'||args.draftOperationId!==undefined||
       typeof args.content!=='string'&&args.content!==undefined||args.findings!==undefined&&
       (!Array.isArray(args.findings)||!args.findings.every(f=>typeof f==='string'&&f.trim())))return;
    const chars=[...args.summary].length+(args.content?[...args.content].length:0)+
      (Array.isArray(args.findings)?args.findings.reduce((n,s)=>n+[...s].length,0):0);
    if(chars>reportLimits.content||!args.summary.trim()||args.content!==undefined&&!args.content.trim())return;
    // The rejection is persisted outside the rolled-back tool transaction. Check
    // the live authority again here in case cancellation or revocation won.
    try {
      const {o}=this.store.obligations.authorize(id,a.targetChildId);
      const c=this.store.contract(id);
      if(c.progressPolicy!=='adaptive-v1'||!o.reviewOrigin||o.version!==args.version||!same(o.owner,a.issuer)||
         o.parentId!==a.rootId||o.currentSourceId!==a.sourceId||o.projectReview||c.projectWork||
         c.memberContext?.mode==='private'||c.memberContext?.publicStatement)return;
      this.store.obligations.validateInvocation(id);
    }catch(error){if(error instanceof AppError)return;throw error;}
    for(const old of this.rows(a.conversationId)){
      if(old.privateReportDraft&&old.targetChildId===a.targetChildId&&old.id!==a.id){
        delete old.privateReportDraft;this.save(old);
      }
    }
    a.privateReportDraft={operationId:a.id,invocationId:id,version:args.version,savedAt:now(),summary:args.summary,
      ...(args.content&&{content:args.content}),...(Array.isArray(args.findings)&&{findings:args.findings})};
  }
  listForInvocation(id:string){
    if(!this.enabled(id))return [];
    const current=this.current(id);return this.rows(current.run.conversationId).map(a=>this.associated(a)).filter(a=>this.visible(a,current)).map(a=>this.view(a));
  }
  operatorList(cid:string){return this.rows(cid).map(a=>this.view(this.associated(a)));}
  unresolvedFor(o:Obligation,options:ResponsibilityActionFilter={}){
    if(o.actionCustodyPolicy!=='exact-action-v1')return [];
    const includeChildren=options.includeChildren??!o.parentId;
    return this.rows(o.conversationId).map(a=>this.associated(a)).filter(a=>unresolvedResponsibilityAction(a)&&
      (a.responsibilityId===o.id||includeChildren&&a.rootId===o.id)&&!this.excluded(a,options.excludeAttempt)).map(a=>this.view(a));
  }
  private excluded(a:ResponsibilityAction,exclude:ResponsibilityActionFilter['excludeAttempt']){
    return !!exclude&&a.attempts.some(t=>t.invocationId===exclude.invocationId&&t.callId===exclude.callId&&t.state==='started')&&
      !a.attempts.some(t=>!(t.invocationId===exclude.invocationId&&t.callId===exclude.callId)&&['started','unknown'].includes(t.state));
  }
  assertCanAdvance(id:string,name:string,callId?:string,retryOperationId?:string){
    if(!this.enabled(id)||!guarded.has(name))return;
    const current=this.current(id),rows=this.rows(current.run.conversationId).map(a=>this.associated(a));
    if(rows.some(a=>this.visible(a,current)&&unresolvedResponsibilityAction(a)&&
       !(a.id===retryOperationId&&a.state==='rejected'&&!['cancelled','superseded'].includes(a.disposition?.kind??''))&&
       !this.excluded(a,callId?{invocationId:id,callId}:undefined)))
      fail('action_attention_required','本轮仍有未核查或未处置的责任动作。请先查询原动作和回执，不以等待或交付隐藏失败。');
  }
  private receipt(key:string){const r=this.store.db.prepare('SELECT result FROM cc_commands WHERE request_id=?').get(key) as {result:string}|undefined;return r?{result:JSON.parse(r.result)}:undefined;}
  private restore(a:ResponsibilityAction){
    const keys=[a.committedCommandKey,...a.attempts.flatMap(t=>[t.receiptCommandKey,t.commandKey])].filter((k):k is string=>!!k);
    for(const key of keys){const receipt=this.receipt(key);if(receipt){this.onCommandCommitted(key,receipt.result);return {result:receipt.result,key};}}
    return undefined;
  }
  /** Only an actual later commit can repair a rejected length check. Never infer
   * a correction from wall time, similar prose or replay of an existing receipt. */
  private correctLengthFailures(success:StoredAction,committed:ResponsibilityActionAttempt){
    if(success.name!=='obligation_report'||!success.targetChildId||!success.targetDigest.startsWith(exactTargetPrefix)||
       !success.committedCommandKey||
       !Number.isSafeInteger(committed.startedSequence)||!Number.isSafeInteger(committed.settledSequence)||
       committed.settledSequence!<=committed.startedSequence!||this.store.contract(committed.invocationId).progressPolicy!=='adaptive-v1')return;
    const receipt=this.receipt(success.committedCommandKey)?.result;
    if(!object(receipt)||!object(receipt.obligation)||receipt.obligation.id!==success.targetChildId||
       !object(receipt.obligation.report)||receipt.obligation.report.invocationId!==committed.invocationId)return;
    for(const old of this.rows(success.conversationId)){
      const failure=old.attempts.at(-1);
      if(old.state!=='rejected'||old.disposition||old.name!==success.name||old.targetDigest!==success.targetDigest||
         old.targetChildId!==success.targetChildId||old.rootId!==success.rootId||!same(old.issuer,success.issuer)||
         old.sourceId!==success.sourceId||old.sourceRevision!==success.sourceRevision||old.sourceDigest!==success.sourceDigest||
         failure?.state!=='rejected'||failure.errorCode!=='report_length_exceeded'||failure.invocationId!==committed.invocationId||
         !Number.isSafeInteger(failure.settledSequence)||failure.settledSequence!>=committed.startedSequence!||
         old.attempts.some(t=>t.state!=='rejected'||this.receipt(t.commandKey)))continue;
      const disposition={kind:'superseded' as const,invocationId:committed.invocationId,decidedAt:now(),
        reason:'同次执行已按原委托和版本更正报告长度，后继提交回执已核实。',replacementOperationId:success.id};
      (old.dispositionHistory??=[]).push(disposition);old.disposition=disposition;
      delete old.privateReportDraft;
      this.save(old);
    }
  }
  /** The caller invokes this inside the exact existing domain-command transaction. */
  onCommandCommitted(commandKey:string,_result:unknown,newCommit=false){
    const index=this.store.db.prepare('SELECT operation_id,attempt_id FROM cc_responsibility_action_attempts WHERE command_key=?').get(commandKey) as {operation_id:string;attempt_id:string}|undefined;
    if(index){
      const original=this.row(index.operation_id);if(!original)throw new Error('Responsibility action index is inconsistent.');
      const a=this.associated(original),attempt=a.attempts.find(t=>t.id===index.attempt_id);if(!attempt)throw new Error('Responsibility action attempt is missing.');
      if(attempt.state!=='committed'||a.state!=='committed'||a.committedCommandKey!==commandKey||a.responsibilityId!==original.responsibilityId){
        attempt.state='committed';attempt.settledAt??=now();
        // Only the new command's transaction proves when it committed. Looking
        // up an older receipt must never turn it into a newly committed successor.
        if(newCommit&&attempt.startedSequence!==undefined)attempt.settledSequence=this.sequence(a,attempt,'committed');
        a.state='committed';a.committedCommandKey=commandKey;this.save(a);
        if(newCommit)this.correctLengthFailures(a,attempt);
      }
      // A first successful dispatch may atomically create its root. Associate
      // earlier same-source failures without creating a task or erasing them.
      for(const old of this.rows(a.conversationId).filter(o=>!o.responsibilityId&&o.sourceId===a.sourceId&&o.sourceRevision===a.sourceRevision&&same(o.issuer,a.issuer))){
        const linked=this.associated(old);if(linked.responsibilityId)this.save(linked);
      }
    }
    // Explicit obligation_open has no tracked action, but may bind earlier
    // source-level rejected requests. Only existing exact links are followed.
    if(object(_result)&&object(_result.obligation)&&typeof _result.obligation.conversationId==='string'){
      for(const a of this.rows(_result.obligation.conversationId).filter(a=>!a.responsibilityId)){
        const linked=this.associated(a);if(linked.responsibilityId)this.save(linked);
      }
    }
  }
  private metadata(id:string,name:ResponsibilityActionName,args:Record<string,unknown>){
    const {run,source,issuer}=this.actor(id),bound=this.binding(source.id,run.conversationId,issuer),rows=this.obligations(run.conversationId);
    const root=bound?.parentId?rows.find(o=>o.id===bound.parentId):bound;
    const targetChild=name==='obligation_report'
      ? bound?.parentId && args.obligationId===bound.id?bound:undefined
      : typeof args.childId==='string'?rows.find(o=>o.id===args.childId&&o.parentId===root?.id):undefined;
    const room=this.store.workbench.conversation(run.conversationId),delivery=object(args.delivery)?args.delivery:undefined;
    const suppliedTargets=Array.isArray(args.targets)?args.targets:name==='obligation_handoff'?[args.targetMemberId]:targetChild?[targetChild.owner.memberId]:[];
    const targetMemberIds=[...new Set(suppliedTargets.filter((v):v is string=>typeof v==='string'&&room.memberIds.includes(v)))].sort();
    const suppliedVersion=name==='obligation_report'?args.version:name==='collaboration_request'?delivery?.version:targetChild?.version;
    const version=typeof suppliedVersion==='string'&&/^[\w.:-]{1,256}$/.test(suppliedVersion)?suppliedVersion:undefined;
    const reportRevision=Number.isSafeInteger(args.reportRevision)&&Number(args.reportRevision)>0?Number(args.reportRevision):undefined;
    const receipt=targetChild?.reportReceipts?.find(receipt=>receipt.reportRevision===args.reportRevision);
    const endpoints=suppliedTargets.map(memberId=>{
      if(typeof memberId!=='string'||!room.memberIds.includes(memberId))return {resolved:false};
      try {const endpoint=this.store.roomMembers.resolve(run.conversationId,memberId);return {resolved:true,memberId:endpoint.memberId,instanceId:endpoint.id,generation:endpoint.generation};}
      catch(error){if(!(error instanceof AppError))throw error;return {resolved:false};}
    });
    // Only hash raw target-bearing input, never store its private text. Missing,
    // malformed and explicit values stay distinct; do not default or filter them
    // into a different successful request's target. Only report/decision prose
    // and findings may be corrected without changing the target.
    let requested:Record<string,unknown>,known=false;
    const rootMatches=(input:Record<string,unknown>)=>!!bound && !bound.parentId &&
      (!Object.hasOwn(input,'obligationId')||input.obligationId===bound.id);
    switch(name){
      case 'collaboration_request':
        requested=args;
        known=!!delivery && nonempty(delivery.acceptance) &&
          (bound?rootMatches(delivery):!Object.hasOwn(delivery,'obligationId')&&nonempty(delivery.goal)) &&
          (!Object.hasOwn(delivery,'goal')||nonempty(delivery.goal)&&(!bound||delivery.goal.trim()===bound.goal)) &&
          (!Object.hasOwn(delivery,'version')||nonempty(delivery.version)) &&
          Array.isArray(args.targets)&&args.targets.length===1&&endpoints.every(endpoint=>endpoint.resolved)&&nonempty(args.content);
        break;
      case 'obligation_report':
        requested=without(args,['summary','outcome','evidenceId',...(source.progressPolicy==='adaptive-v1'?['content','findings','draftOperationId']:[])]);
        known=!!targetChild && nonempty(args.version) && args.version===targetChild.version;
        break;
      case 'obligation_review_report':
        requested=without(args,['reason','decision','reviewedOutcome']);
        known=rootMatches(args)&&!!targetChild&&!!receipt;
        break;
      case 'obligation_retry_report':
        requested=without(args,['reason']);known=!!targetChild&&rootMatches(args);break;
      case 'obligation_continue_report':
        requested=without(args,['reason']);known=rootMatches(args)&&!!targetChild&&!!receipt;
        break;
      case 'obligation_wait':
        requested=args;
        known=(bound?rootMatches(args):!Object.hasOwn(args,'obligationId')&&nonempty(args.goal)) &&
          nonempty(args.condition)&&nonempty(args.deadline)&&Number.isFinite(Date.parse(args.deadline));
        break;
      case 'obligation_deliver':
        requested=without(args,['summary']);known=rootMatches(args);break;
      case 'obligation_handoff':
        requested=without(args,['reason']);known=rootMatches(args)&&args.obligationId===bound?.id&&
          nonempty(args.targetMemberId)&&endpoints.length===1&&endpoints.every(endpoint=>endpoint.resolved);break;
    }
    // Verification is an opt-in target contract. A corrected finding is still
    // about that same target; changing its material key or criterion set is not.
    if((name==='obligation_report'||name==='obligation_review_report')&&
       (targetChild?.verification||Object.hasOwn(args,'verification'))){
      const assessment=args.verification;
      if(object(assessment)&&Array.isArray(assessment.items)){
        const items=assessment.items.map(item=>object(item)?without(item,['verdict','rationale','evidenceRefs']):item)
          .sort((a,b)=>canonical(a).localeCompare(canonical(b)));
        requested={...requested,verification:{...without(assessment,['items','outcome']),items}};
        const expected=targetChild?.verification;
        known=known&&!!expected&&assessment.contractKey===expected.key&&items.length===expected.criteria.length&&
          canonical(items)===canonical(expected.criteria.map(c=>({criterionId:c.id})).sort((a,b)=>canonical(a).localeCompare(canonical(b))));
      }else known=false;
    }
    const scope=(o:Obligation|undefined)=>o?{
      id:o.id,parentId:o.parentId,owner:o.owner,returnTo:o.returnTo,goal:o.goal,acceptance:o.acceptance,acceptBy:o.acceptBy,
      version:o.version,versionBasis:o.versionBasis,requiredOutcome:o.requiredOutcome,reportRound:o.reportRound,
      projectReview:o.projectReview,testArgv:o.testArgv,
      ...(o.verification&&{verificationDigest:o.verification.digest,verificationMaterialDigest:o.verificationMaterials?.digest}),
    }:undefined;
    const targetDigest=(known?exactTargetPrefix:'unresolved-target-v2:')+hash({name,requested,
      resolved:{bound:scope(bound),root:scope(root),child:scope(targetChild),endpoints,
        ...(receipt&&{reportRevision:receipt.reportRevision,report:hash(receipt.report)})}});
    const parametersDigest=hash(args),identity={conversationId:run.conversationId,sourceId:source.id,sourceRevision:source.revision,
      sourceDigest:this.store.sourceDigest(source),issuer,name,parametersDigest};
    return {...identity,id:'ra_'+hash(identity),targetMemberIds,targetDigest,...(version&&{version}),...(reportRevision&&{reportRevision}),
      ...(targetChild&&{targetChildId:targetChild.id}),...(bound&&{responsibilityId:bound.id,rootId:bound.parentId??bound.id}),bound};
  }
  async execute(id:string,name:string,args:Record<string,unknown>,callId:string,perform:()=>Promise<unknown>|unknown):Promise<unknown>{
    if(!this.enabled(id)||!tracked.has(name as ResponsibilityActionName)||name==='collaboration_request'&&
       args.publicStatement===true)return perform();
    const metadata=this.metadata(id,name as ResponsibilityActionName,args);
    if(metadata.bound&&metadata.bound.actionCustodyPolicy!=='exact-action-v1')return perform();
    text(callId,'调用编号',160);const commandKey=keyFor(id,name,callId);
    const begin=this.port.tx(()=>{
      const existingIndex=this.store.db.prepare('SELECT operation_id FROM cc_responsibility_action_attempts WHERE command_key=?').get(commandKey) as {operation_id:string}|undefined;
      if(existingIndex&&existingIndex.operation_id!==metadata.id)fail('idempotency_conflict','同一调用编号不能用于不同责任动作。');
      let a=this.row(metadata.id);if(a){
        const recovered=this.restore(a);a=this.row(metadata.id)!;
        if(recovered){
          if(!existingIndex){const attempt:ResponsibilityActionAttempt={id:randomUUID(),invocationId:id,callId,commandKey,receiptCommandKey:recovered.key,
            sourceId:metadata.sourceId,sourceRevision:metadata.sourceRevision,state:'committed',startedAt:now(),settledAt:now()};
            a.attempts.push(attempt);this.save(a);this.store.db.prepare('INSERT INTO cc_responsibility_action_attempts VALUES(?,?,?)').run(commandKey,a.id,attempt.id);}
          return {recovered:true as const,result:recovered.result};
        }
        if(a.state==='started'||a.state==='unknown'||a.state==='committed')fail('action_unknown','原动作结果尚未确认。请查询原命令回执，不能自动重放。');
        if(a.disposition?.kind==='cancelled'||a.disposition?.kind==='superseded')fail('action_disposed','原动作已明确取消或替代，不得以重复调用重新启动。');
        if(existingIndex)fail('action_rejected','本次调用已有明确拒绝记录。请核对原动作；有意重试须使用新的工具调用。');
        if(a.targetDigest!==metadata.targetDigest)fail('action_replacement_invalid','原动作的目标或成员实例已经变化，请核对原记录并明确处置，不能将它作为原目标重试。');
      }else{
        const {bound:_bound,...fields}=metadata;a={...fields,policy:'exact-action-v1',state:'started',attempts:[],createdAt:now(),updatedAt:now()};
      }
      // An intentional retry of this exact known-rejected operation may repair
      // it. Other unresolved operations still gate waiting/delivery/handoff.
      this.assertCanAdvance(id,name,callId,metadata.id);
      const attempt:ResponsibilityActionAttempt={id:randomUUID(),invocationId:id,callId,commandKey,sourceId:metadata.sourceId,
        sourceRevision:metadata.sourceRevision,state:'started',startedAt:now()};
      attempt.startedSequence=this.sequence(a,attempt,'started');
      a.state='started';a.attempts.push(attempt);this.save(a);
      this.store.db.prepare('INSERT INTO cc_responsibility_action_attempts VALUES(?,?,?)').run(commandKey,a.id,attempt.id);
      return {recovered:false as const,operationId:a.id,attemptId:attempt.id};
    });
    if(begin.recovered)return begin.result;
    let failure:unknown;
    try{await perform();}catch(error){failure=error;}
    try{
      const settled=this.port.tx(()=>{
        const a=this.row(begin.operationId);if(!a)throw new Error('Responsibility action disappeared.');
        const recovered=this.restore(a);if(recovered)return recovered;
        const attempt=a.attempts.find(t=>t.id===begin.attemptId);if(!attempt)throw new Error('Responsibility action attempt disappeared.');
        const rejected=failure instanceof AppError&&[400,403,404,409].includes(failure.status);
        attempt.state=rejected?'rejected':'unknown';attempt.settledAt=now();
        if(rejected)attempt.settledSequence=this.sequence(a,attempt,'rejected');
        attempt.errorCode=rejected?(failure instanceof AppError&&safeToolDiagnosticText(failure)!==undefined?failure.code:'business_rejected'):failure?'execution_unconfirmed':'receipt_missing';
        if(attempt.errorCode==='report_binding_mismatch')attempt.errorDetail=safeToolDiagnosticText(failure);
        if(attempt.errorCode==='report_length_exceeded'&&this.store.contract(id).progressPolicy==='adaptive-v1'){
          attempt.errorDetail=safeToolDiagnosticText(failure);
          this.keepDraft(a,id,args);
        }
        a.state=attempt.state;this.save(a);return undefined;
      });
      if(settled)return settled.result;
    }catch{fail('action_unknown','动作结果登记未能确认。请核对原命令和执行，不要重复提交。');}
    if(failure)throw failure;
    fail('action_unknown','执行没有可核对的原命令回执。结果仍未知，请先查询，不要重放。');
  }
  inspect(id:string,input:Record<string,unknown>){
    if(Object.keys(input).some(k=>k!=='operationId'))throw new AppError(400,'只可查询准确责任动作。','action_invalid');
    return this.port.tx(()=>{
      const {action}=this.authorized(id,input.operationId);this.restore(action);
      const fresh=this.row(action.id)!;
      if(fresh.state==='started'){
        fresh.state='unknown';for(const attempt of fresh.attempts)if(attempt.state==='started'){attempt.state='unknown';attempt.errorCode='execution_unconfirmed';}
        this.save(fresh);
      }
      return {action:this.view(this.associated(fresh)),receiptAvailable:!!fresh.committedCommandKey&&!!this.receipt(fresh.committedCommandKey)};
    });
  }
  decide(id:string,input:Record<string,unknown>,callId:string){
    this.actor(id);
    if(Object.keys(input).some(k=>!['operationId','decision','reason','replacementOperationId'].includes(k)))throw new AppError(400,'责任动作处置参数无效。','action_invalid');
    const reason=text(input.reason,'处置依据'),decision=input.decision;
    if(!['cancel','supersede','block'].includes(String(decision)))throw new AppError(400,'请选择取消、替代或说明受阻。','action_invalid');
    return this.port.tx(()=>this.port.command('responsibility-action-decision:'+id+':'+text(callId,'调用编号',160),input,()=>{
      let {action}=this.authorized(id,input.operationId);this.restore(action);action=this.associated(this.row(action.id)!);
      if(action.state==='committed')fail('action_disposed','原动作已提交，不能将已发生的动作取消或替代。');
      if(action.disposition?.kind==='cancelled'||action.disposition?.kind==='superseded')fail('action_disposed','这项失败动作已有固定处置，请查看原决定。');
      if(decision!=='block'&&action.state!=='rejected')fail('action_not_rejected','动作结果未知，不能声称未提交或将它取消、替代。请先核查原回执。');
      let replacementOperationId:string|undefined;
      if(decision==='supersede'){
        const authorized=this.authorized(id,input.replacementOperationId);this.restore(authorized.action);
        const replacement=this.associated(this.row(authorized.action.id)!);
        const sameScope=action.rootId&&replacement.rootId?action.rootId===replacement.rootId:
          action.sourceId===replacement.sourceId&&action.sourceRevision===replacement.sourceRevision&&action.sourceDigest===replacement.sourceDigest;
        const failedAttempt=action.attempts.at(-1),committedAttempt=replacement.attempts.find(t=>t.commandKey===replacement.committedCommandKey);
        const afterFailure=failedAttempt?.state==='rejected'&&Number.isSafeInteger(failedAttempt.settledSequence)&&
          committedAttempt?.state==='committed'&&Number.isSafeInteger(committedAttempt.startedSequence)&&Number.isSafeInteger(committedAttempt.settledSequence)&&
          committedAttempt.startedSequence!>failedAttempt.settledSequence!&&committedAttempt.settledSequence!>committedAttempt.startedSequence!;
        if(replacement.id===action.id||replacement.state!=='committed'||!replacement.committedCommandKey||!this.receipt(replacement.committedCommandKey)||
           !sameScope||!same(action.issuer,replacement.issuer)||action.name!==replacement.name||!action.targetDigest.startsWith(exactTargetPrefix)||action.targetDigest!==replacement.targetDigest||
           !afterFailure)fail('action_replacement_invalid','替代必须引用同一责任、目标和版本下真实已提交的后继动作；其他成功不能消除本次失败。');
        replacementOperationId=replacement.id;
      }else if(input.replacementOperationId!==undefined)throw new AppError(400,'仅替代动作需要后继编号。','action_invalid');
      const disposition:NonNullable<ResponsibilityAction['disposition']>={kind:decision==='cancel'?'cancelled':decision==='supersede'?'superseded':'blocked',invocationId:id,decidedAt:now(),reason,...(replacementOperationId&&{replacementOperationId})};
      (action.dispositionHistory??=[]).push(disposition);action.disposition=disposition;this.save(action);return {action:this.view(action)};
    }).result);
  }
}
