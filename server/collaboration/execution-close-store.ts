import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AcceptanceEvidence, CollaborationInvocation, ExecutionContractSnapshot } from '../../shared/collaboration.js';
import type { ExecutionCloseIdentity, ExecutionCloseReceipt, ExecutionLifecycleEvent, ManagedJobOwnerReceipt, ManagedJobTransfer, ResourceConfirmation, ResourceKind, ResourceObservation } from '../../shared/execution-lifecycle.js';
import { AppError, canonical } from '../store.js';
import {rejectExecutionResourceAdmission} from './execution-resource-admission.js';

/** Internal capability. Never returned from a model tool or an HTTP endpoint. */
export interface ExecutionReleasePermit {
  policy:'drain-v1'; identity:ExecutionCloseIdentity; receiptId:string; receiptDigest:string;
  cancelRevisionAtClose:number; nonce:string;
}
interface CloseRow {
  identity:ExecutionCloseIdentity; observedCancelRevision:number; lastSequence:number;
  phase:'open'|'protected'|'persisted'|'released'; receiptId?:string; receiptDigest?:string;
  permit?:ExecutionReleasePermit; releaseId?:string;
}
interface Port {
  db:DatabaseSync; tx<T>(fn:()=>T):T;
  invocation(id:string):CollaborationInvocation; contract(id:string):ExecutionContractSnapshot;
  saveInvocation(value:CollaborationInvocation):void;
  event(conversationId:string,type:string,data:Record<string,unknown>):void;
  released(invocation:CollaborationInvocation):void;
  validateJobAuthorization?(invocationId:string):void;
}
const same=(a:unknown,b:unknown)=>canonical(a)===canonical(b);
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const token=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9._:-]{1,200}$/.test(value);
const count=(value:unknown):value is number=>Number.isSafeInteger(value)&&(value as number)>=0;
function fail(message='执行收尾证据不完整或不属于这次执行。'):never {throw new AppError(409,message,'execution_close_conflict');}
const proofKinds:Record<ResourceKind,ResourceConfirmation['proof'][]>={native:['not_started','native_tree_exit'],host:['not_started','host_tree_exit','host_request_settled'],tool:['not_started','tool_callback_settled'],job:['not_started','managed_job_exit']};
const stops=['user_cancel','service_stop','execution_deadline','execution_stalled','gateway_grace','external_abort','control_lost','persistence_failed','resource_conflict'];
const unknowns=['control_lost','exit_unconfirmed','callback_unfinished','evidence_unavailable'];
const fences=['upstream_http','unexpected_content_type','response_unavailable','incomplete_stream','invalid_response','transport_exception','request_aborted','sensitive_response','prior_delivery_unresolved'];
const seals=['native_terminal','adapter_finished','stop_requested','not_started'];
function identityValid(value:ExecutionCloseIdentity) {
  return value&&token(value.invocationId)&&token(value.contractId)&&token(value.lifecycleId)&&count(value.sourceRevision)&&count(value.cancelRevision);
}
export function migrateExecutionCloses(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS cc_execution_closes(invocation_id TEXT PRIMARY KEY REFERENCES cc_invocations(id),value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cc_execution_close_events(invocation_id TEXT NOT NULL REFERENCES cc_invocations(id),sequence INTEGER NOT NULL,digest TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(invocation_id,sequence));
    CREATE TABLE IF NOT EXISTS cc_execution_close_receipts(id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL REFERENCES cc_invocations(id),digest TEXT NOT NULL,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cc_execution_managed_job_receipts(id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL REFERENCES cc_invocations(id),resource_id TEXT NOT NULL,digest TEXT NOT NULL,value TEXT NOT NULL,UNIQUE(invocation_id,resource_id))`);
}

/** Replays trusted local observations. It does not independently re-probe an OS
 * process or infer no side effects from absent tool logs. Only Engine's bound
 * lifecycle callback writes here; arbitrary RuntimeEvents never enter this log. */
export class ExecutionCloseStore {
  constructor(private readonly port:Port) {}
  enabled(id:string) { return this.port.contract(id).executionClosePolicy==='drain-v1'; }
  private row(id:string):CloseRow|undefined {
    const raw=this.port.db.prepare('SELECT value FROM cc_execution_closes WHERE invocation_id=?').get(id) as {value:string}|undefined;
    return raw&&JSON.parse(raw.value) as CloseRow;
  }
  private invocation(id:string,identity:ExecutionCloseIdentity) {
    const i=this.port.invocation(id),c=this.port.contract(id);
    if(!identityValid(identity)||identity.invocationId!==id||c.executionClosePolicy!=='drain-v1'||c.id!==identity.contractId||
      c.invocationId!==id||c.sourceRevision!==identity.sourceRevision||(i.cancelRevision??0)<identity.cancelRevision)fail();
    return i;
  }
  private save(id:string,row:CloseRow) {
    this.port.db.prepare('INSERT INTO cc_execution_closes VALUES(?,?) ON CONFLICT(invocation_id) DO UPDATE SET value=excluded.value').run(id,JSON.stringify(row));
    const i=this.invocation(id,row.identity);
    i.executionClose={policy:'drain-v1',identity:structuredClone(row.identity),phase:row.phase,
      observedCancelRevision:row.observedCancelRevision,lastSequence:row.lastSequence,
      ...(row.receiptId?{receiptId:row.receiptId}:{}),...(row.releaseId?{releaseId:row.releaseId}:{})};
    i.teardown=row.phase==='released'?'confirmed':'unknown';this.port.saveInvocation(i);
  }
  open(id:string,identity:ExecutionCloseIdentity) {
    return this.port.tx(()=>{
      const i=this.invocation(id,identity),old=this.row(id);
      if(old) {if(!same(old.identity,identity))fail();return structuredClone(i.executionClose);}
      if(!['prepared','running'].includes(i.status)||(i.cancelRevision??0)!==identity.cancelRevision)fail('已经取消或结束的执行不能新建收尾域。');
      const row:CloseRow={identity:structuredClone(identity),phase:'open',observedCancelRevision:i.cancelRevision??0,lastSequence:0};
      this.save(id,row);this.port.event(i.conversationId,'execution_close.opened',{invocationId:id,lifecycleId:identity.lifecycleId});
      return structuredClone(this.port.invocation(id).executionClose);
    });
  }
  private events(id:string) {
    return (this.port.db.prepare('SELECT sequence,digest,value FROM cc_execution_close_events WHERE invocation_id=? ORDER BY sequence').all(id) as {sequence:number;digest:string;value:string}[]).map(raw=>{
      const event=JSON.parse(raw.value) as ExecutionLifecycleEvent;
      if(event.sequence!==raw.sequence||digest(event)!==raw.digest)fail('已保存的收尾事件摘要不一致。');return event;
    });
  }
  private jobAccepted(id:string,resourceId:string,transfer:ManagedJobTransfer,identity:ExecutionCloseIdentity) {
    const raw=this.port.db.prepare('SELECT digest,value FROM cc_execution_managed_job_receipts WHERE id=? AND invocation_id=? AND resource_id=?').get(transfer.evidenceId,id,resourceId) as {digest:string;value:string}|undefined;
    if(!raw)return false;
    const receipt=JSON.parse(raw.value) as ManagedJobOwnerReceipt;
    return digest(receipt)===raw.digest&&same(receipt.identity,identity)&&receipt.policy==='drain-v1'&&receipt.id===transfer.evidenceId&&
      receipt.managedJobId===transfer.managedJobId&&receipt.ownerId===transfer.ownerId;
  }
  recordManagedJob(id:string,receipt:ManagedJobOwnerReceipt,resourceId:string) {
    this.port.tx(()=>{
      const i=this.invocation(id,receipt.identity),row=this.row(id),c=this.port.contract(id);
      if(!row||!same(row.identity,receipt.identity)||receipt.policy!=='drain-v1'||!token(receipt.id)||!token(receipt.managedJobId)||
        receipt.ownerId!=='project-preview-manager'||!Number.isFinite(Date.parse(receipt.createdAt))||!c.workspaceGrant||
        receipt.grantRevision!==c.workspaceGrant.revision||receipt.grantDigest!==digest(c.workspaceGrant))fail('后台接收回执与原项目授权不匹配。');
      const old=this.port.db.prepare('SELECT id,digest,value FROM cc_execution_managed_job_receipts WHERE invocation_id=? AND resource_id=?').get(id,resourceId) as {id:string;digest:string;value:string}|undefined;
      if(old){if(old.id!==receipt.id||old.digest!==digest(receipt)||!same(JSON.parse(old.value),receipt))fail('同一后台工作已有不同接收记录。');return;}
      const {state,resources}=this.replay(id,row.identity,this.events(id)),resource=resources.find(r=>r.id===resourceId);
      if(row.receiptId||state.closed||state.fencedAt!==undefined||state.stoppedAt!==undefined||(i.cancelRevision??0)!==receipt.identity.cancelRevision||
        i.status!=='running'||!resource||resource.kind!=='job'||resource.local!=='active')fail('执行停止后不能再移交后台工作。');
      if(!this.port.validateJobAuthorization)fail('后台工作缺少授权核对。');
      this.port.validateJobAuthorization(id);
      this.port.db.prepare('INSERT INTO cc_execution_managed_job_receipts VALUES(?,?,?,?,?)').run(receipt.id,id,resourceId,digest(receipt),JSON.stringify(receipt));
      this.port.event(i.conversationId,'execution_close.job_accepted',{invocationId:id,resourceId,receiptId:receipt.id,managedJobId:receipt.managedJobId});
    });
  }
  private replay(id:string,identity:ExecutionCloseIdentity,events:ExecutionLifecycleEvent[]) {
    const resources=new Map<string,ResourceObservation>();
    const state:{fencedAt?:number;fenceReason?:ExecutionCloseReceipt['fenceReason'];stoppedAt?:number;stopReason?:ExecutionCloseReceipt['stopReason'];sealedAt?:number;sealReason?:ExecutionCloseReceipt['sealReason'];nativeTerminalAt?:number;noExecutionStartedEvidenceId?:string;forcedUnknown?:boolean;closed?:Extract<ExecutionLifecycleEvent,{type:'close_recorded'}>}={};
    const witnessIds=new Set<string>();
    const witness=(value:string)=>{if(!token(value)||witnessIds.has(value))fail('收尾事实标识缺失或重复。');witnessIds.add(value);};
    const resource=(rid:string)=>{const row=resources.get(rid);if(!row)fail('收尾事实缺少预登记资源。');return row;};
    for(let n=0;n<events.length;n++) {
      const event=events[n]!;
      if(event.policy!=='drain-v1'||!same(event.identity,identity)||event.sequence!==n+1||!count(event.at)||state.closed)fail();
      if(n===0&&event.type!=='opened')fail('收尾事件缺少准确开启记录。');
      switch(event.type) {
        case 'opened':if(n!==0)fail();break;
        case 'resource_started': {
          const r=event.resource;
          if(state.fencedAt!==undefined||state.sealedAt!==undefined||state.stoppedAt!==undefined||!r||!token(r.id)||resources.has(r.id)||
            !Object.hasOwn(proofKinds,r.kind)||!['tracked','not_tracked'].includes(r.business)||resources.size>=4096)fail();
          resources.set(r.id,{...r,local:'active',businessState:r.business==='tracked'?'pending':'not_tracked'});break;
        }
        case 'resource_dispatch_started': {
          const r=resource(event.resourceId);if(r.local!=='active'||r.startedEvidenceId)fail();
          witness(event.evidenceId);r.startedEvidenceId=event.evidenceId;break;
        }
        case 'resource_settled': {
          const r=resource(event.resourceId),p=event.confirmation;
          if(r.local!=='active'||!p||!proofKinds[r.kind].includes(p.proof)||
            (r.business==='tracked'?!['committed','not_committed','unknown'].includes(p.business as string):p.business!==undefined)||
            (p.proof==='not_started'&&(!!r.startedEvidenceId||r.business==='tracked'&&p.business!=='not_committed')))fail();
          witness(p.evidenceId);r.local='settled';r.confirmation=structuredClone(p);r.businessState=p.business??'not_tracked';break;
        }
        case 'resource_unknown': {
          const r=resource(event.resourceId);if(r.local!=='active'||!unknowns.includes(event.reason))fail();
          r.local='unknown';r.unknownReason=event.reason;if(r.business==='tracked')r.businessState='unknown';break;
        }
        case 'resource_transferred': {
          const r=resource(event.resourceId),p=event.transfer;
          if(r.kind!=='job'||r.local!=='active'||state.fencedAt!==undefined||state.stoppedAt!==undefined||!p||!token(p.ownerId)||!token(p.managedJobId)||
            !this.jobAccepted(id,r.id,p,identity))fail('后台工作尚未由准确的持久负责人接收。');
          witness(p.evidenceId);r.local='transferred';r.transfer=structuredClone(p);break;
        }
        case 'fenced':if(state.fencedAt!==undefined||state.sealedAt!==undefined||!fences.includes(event.reason)||event.graceMs!==15000)fail();state.fencedAt=event.at;state.fenceReason=event.reason;break;
        case 'stop_requested':if(state.stoppedAt!==undefined||!stops.includes(event.reason))fail();state.stoppedAt=event.at;state.stopReason=event.reason;break;
        case 'sealed':if(state.sealedAt!==undefined||!seals.includes(event.reason))fail();state.sealedAt=event.at;state.sealReason=event.reason;break;
        case 'native_terminal_observed':if(state.nativeTerminalAt!==undefined)fail();state.nativeTerminalAt=event.at;break;
        case 'not_started':if(resources.size||state.fencedAt!==undefined||state.noExecutionStartedEvidenceId)fail();witness(event.evidenceId);state.noExecutionStartedEvidenceId=event.evidenceId;break;
        case 'quarantined':if(state.forcedUnknown||!unknowns.includes(event.reason))fail();state.forcedUnknown=true;break;
        case 'close_recorded': {
          const localProtected=[...resources.values()].filter(r=>!['settled','transferred'].includes(r.local)).map(r=>r.id);
          const businessProtected=[...resources.values()].filter(r=>r.local!=='transferred'&&['pending','unknown'].includes(r.businessState)).map(r=>r.id);
          const localSettled=!localProtected.length&&(resources.size>0||!!state.noExecutionStartedEvidenceId);
          if(state.sealedAt===undefined||event.localSettled!==localSettled||!same(event.protectedResourceIds,localProtected)||!same(event.protectedBusinessIds,businessProtected))fail();
          state.closed=event;break;
        }
        default:fail('不支持的执行收尾事件。');
      }
    }
    return {state,resources:[...resources.values()]};
  }
  record(id:string,event:ExecutionLifecycleEvent) {
    this.port.tx(()=>{
      const i=this.invocation(id,event.identity),row=this.row(id);if(!row||!same(row.identity,event.identity))fail();
      if(!count(event.sequence)||event.sequence<1||event.sequence>32768)fail('执行收尾事件数量或序列无效。');
      const old=this.port.db.prepare('SELECT digest FROM cc_execution_close_events WHERE invocation_id=? AND sequence=?').get(id,event.sequence) as {digest:string}|undefined;
      if(old) {if(old.digest!==digest(event))fail('同一收尾事件重放内容不同。');return;}
      if(row.receiptId||event.sequence!==row.lastSequence+1)fail('收尾事件已关闭或序列不连续。');
      if(event.type==='resource_started'&&((i.cancelRevision??0)!==row.identity.cancelRevision||!['prepared','running'].includes(i.status)))
        rejectExecutionResourceAdmission(event,(i.cancelRevision??0)>row.identity.cancelRevision?'user_cancel':'external_abort');
      const events=this.events(id);events.push(event);this.replay(id,row.identity,events);
      this.port.db.prepare('INSERT INTO cc_execution_close_events VALUES(?,?,?,?)').run(id,event.sequence,digest(event),JSON.stringify(event));
      row.lastSequence=event.sequence;row.observedCancelRevision=i.cancelRevision??0;
      if(event.type==='quarantined'||event.type==='resource_unknown')row.phase='protected';
      this.save(id,row);
    });
  }
  private hasRuntimeClose(id:string,identity:ExecutionCloseIdentity,resources:ResourceObservation[]) {
    const i=this.port.invocation(id),cli=!i.member.carrier.endsWith('-api');
    const carrierResources=resources.filter(r=>cli?r.kind==='native':r.kind==='host'&&r.id.startsWith('api-loop:'));
    if(carrierResources.some(r=>r.local==='settled'&&!!r.startedEvidenceId&&r.confirmation?.proof===(cli?'native_tree_exit':'host_request_settled')))return true;
    // No native lane or no observed Write is not a no-start proof. This exact
    // integration observation is emitted only after the runtime checked its
    // dispatch boundary (or Engine proved invoke was never called).
    const evidence=(this.port.db.prepare('SELECT value FROM cc_evidence WHERE invocation_id=?').all(id) as {value:string}[]).map(row=>JSON.parse(row.value) as AcceptanceEvidence);
    const exposed=evidence.some(e=>e.kind==='accepted'||e.kind==='exposed'&&!(e.detail.source==='platform_prompt'&&e.detail.providerAcceptance===false)||e.kind==='prepared'&&e.detail.processStarted===true);
    return !exposed&&!carrierResources.some(r=>r.startedEvidenceId)&&evidence.some(e=>e.kind==='diagnostic'&&e.detail.observation==='execution_not_started'&&
      e.detail.scope==='runtime'&&e.detail.lifecycleId===identity.lifecycleId&&e.detail.contractId===identity.contractId);
  }
  commit(id:string,receipt:ExecutionCloseReceipt):ExecutionReleasePermit {
    const answer=this.port.tx(()=>{
      const i=this.invocation(id,receipt.identity),row=this.row(id);if(!row||!same(row.identity,receipt.identity))fail();
      if(row.receiptId) {if(row.receiptDigest!==digest(receipt))fail('收尾回执与已签记录冲突。');return row.permit;}
      const {state,resources}=this.replay(id,row.identity,this.events(id)),closed=state.closed;
      if(!closed||receipt.policy!=='drain-v1'||!count(receipt.closedAt)||receipt.closedAt!==closed.at||!same(receipt.resources,resources)||receipt.persistenceFailed||receipt.closePersisted!==true)fail('未取得完整持久收尾记录。');
      for(const key of ['fencedAt','fenceReason','stoppedAt','stopReason','sealedAt','sealReason','nativeTerminalAt','noExecutionStartedEvidenceId'] as const)
        if(receipt[key]!==state[key])fail();
      const eligible=!state.forcedUnknown&&closed.localSettled&&!closed.protectedBusinessIds.length;
      if(receipt.localSettled!==closed.localSettled||!same(receipt.protectedResourceIds,closed.protectedResourceIds)||!same(receipt.protectedBusinessIds,closed.protectedBusinessIds)||
        receipt.releaseEligible!==eligible||receipt.phase!==(eligible?'closed':'quarantined'))fail('调用方的释放判断与持久资源事实不一致。');
      if(eligible&&!this.hasRuntimeClose(id,row.identity,resources))fail('缺少准确承载退出或明确未启动证据，工具回调结束不能替代承载退出。');
      const receiptId=randomUUID(),receiptDigest=digest(receipt);
      this.port.db.prepare('INSERT INTO cc_execution_close_receipts VALUES(?,?,?,?)').run(receiptId,id,receiptDigest,JSON.stringify(receipt));
      row.receiptId=receiptId;row.receiptDigest=receiptDigest;row.observedCancelRevision=i.cancelRevision??0;row.phase=eligible?'persisted':'protected';
      if(eligible)row.permit={policy:'drain-v1',identity:structuredClone(row.identity),receiptId,receiptDigest,cancelRevisionAtClose:i.cancelRevision??0,nonce:randomUUID()};
      this.save(id,row);this.port.event(i.conversationId,'execution_close.persisted',{invocationId:id,receiptId,eligible,protectedResources:closed.protectedResourceIds.length,protectedBusiness:closed.protectedBusinessIds.length});
      return row.permit;
    });
    if(!answer)throw new AppError(409,'执行仍有未结清工作或未知结果；保留保护占用，不自动重跑。','execution_close_protected');
    return Object.freeze(structuredClone(answer));
  }
  release(id:string,permit:ExecutionReleasePermit,confirmed:boolean) {
    return this.port.tx(()=>{
      if(typeof confirmed!=='boolean')fail();
      const i=this.invocation(id,permit.identity),row=this.row(id);
      if(!row?.permit||!same(row.permit,permit)||!row.receiptId||(i.cancelRevision??0)<permit.cancelRevisionAtClose)fail('释放许可不属于这次准确收尾。');
      if(row.phase==='released') {if(!confirmed)fail('已释放事实不能回退为未确认。');return;}
      // Re-read the exact stored receipt, not an envelope or an inspector claim.
      const saved=this.port.db.prepare('SELECT digest,value FROM cc_execution_close_receipts WHERE id=? AND invocation_id=?').get(permit.receiptId,id) as {digest:string;value:string}|undefined;
      if(!saved||saved.digest!==permit.receiptDigest||digest(JSON.parse(saved.value))!==saved.digest||JSON.parse(saved.value).releaseEligible!==true)fail();
      row.observedCancelRevision=i.cancelRevision??0;row.phase=confirmed?'released':'protected';
      if(confirmed)row.releaseId=randomUUID();this.save(id,row);
      this.port.event(i.conversationId,'execution_close.release_observed',{invocationId:id,receiptId:permit.receiptId,confirmed,...(row.releaseId?{releaseId:row.releaseId}:{})});
      if(confirmed)this.port.released(this.port.invocation(id));
    });
  }
  isReleased(id:string) {
    const row=this.row(id);if(row?.phase!=='released'||!row.permit||!row.releaseId)return false;
    try {
      this.invocation(id,row.identity);
      const saved=this.port.db.prepare('SELECT digest,value FROM cc_execution_close_receipts WHERE id=? AND invocation_id=?').get(row.receiptId!,id) as {digest:string;value:string}|undefined;
      return !!saved&&saved.digest===row.receiptDigest&&digest(JSON.parse(saved.value))===saved.digest&&JSON.parse(saved.value).releaseEligible===true;
    }catch{return false;}
  }
}
