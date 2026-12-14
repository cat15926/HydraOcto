import {latestFailureMessage} from './execution-failure.js';
import {supportsBoundResponsibility, supportsExplicitWait, supportsReportContinuation, supportsFullReport, supportsReportRetry} from './obligation-tools.js';
import {checkItemEvidence, type EvidenceField} from './item-evidence.js';
import { externalTargets, type ExternalReceipt } from './external-operations.js';
import { expandDeliveryReply } from './delivery-reply.js';
import { OpinionService } from './opinions.js';
import type { OpinionRound } from '../../shared/opinions.js';
import { userAcceptanceQuote } from './user-acceptance.js';
import { ciTargets, observedCi, referencesCi } from './obligation-ci.js';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import type { AcceptanceEvidence, CollaborationInvocation, ConversationMessage, Delivery, MentionGroup, OrdinaryTask, ProjectReviewCheck, SourceWork, TaskHandoff } from '../../shared/collaboration.js';
import type { Obligation, ObligationDelegation, ObligationDelegationInput, ObligationEndpoint, ObligationReport, ObligationVersionBasis, ObligationWaitPlan, OperatorObligation } from '../../shared/obligations.js';
import { AppError, canonical, now } from '../store.js';
import type { CollaborationStore } from './store.js';
import { reportLimits, reportLengthError, safeToolDiagnostic, type SafeToolDiagnosticCode } from './tool-diagnostics.js';
import { deriveToolCapabilities } from './capability-guidance.js';
import { runtimeMemberContextMode } from './member-context.js';
import {VerificationMaterials} from './verification-materials.js';
import {VerificationError, freezeVerification, recordVerificationReport, recordVerificationReview, evaluateVerificationGates} from './verification.js';
import type {VerificationAssessmentInput, VerificationInputSnapshot} from '../../shared/verification.js';

export function migrateObligations(db: DatabaseSync) {
  db.exec([
    'CREATE TABLE IF NOT EXISTS cc_obligations(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS cc_obligations_room ON cc_obligations(conversation_id)',
    "CREATE UNIQUE INDEX IF NOT EXISTS cc_obligation_root_task ON cc_obligations(json_extract(value,'$.taskId')) WHERE json_extract(value,'$.taskId') IS NOT NULL",
    'CREATE TABLE IF NOT EXISTS cc_obligation_sources(source_id TEXT NOT NULL REFERENCES cc_sources(id), obligation_id TEXT NOT NULL REFERENCES cc_obligations(id), PRIMARY KEY(source_id,obligation_id))',
    'CREATE INDEX IF NOT EXISTS cc_obligation_source_owner ON cc_obligation_sources(obligation_id)'
  ].join(';'));
}

export const legacyResponsibilityReferenceError='这条责任沿用旧契约，请从 obligation_list 复制 obligationId 后重试。本次未登记。';
export const boundResponsibilityError='当前执行无法定位唯一且有权的主责任。请调用 obligation_list 核对；本轮可省略 obligationId，由平台仅使用当前准确来源绑定的主责任，显式错误编号不会自动更正。';

const terminal = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);
const ended = (o: Obligation) => o.state === 'delivered' || o.state === 'cancelled';
function conflict(message: string): never { throw new AppError(409, message, 'obligation_conflict'); }
function value(input: unknown, label: string, max = 2000): string {
  if (typeof input !== 'string' || !input.trim() || input.length > max) throw new AppError(400, label + '无效。');
  return input.trim();
}
// JSON Schema maxLength counts Unicode code points, not UTF-16 code units.
function reportText(field:'summary'|'content'|'findings[]', input:unknown) {
  if (typeof input!=='string' || !input.trim()) throw safeToolDiagnostic('report_invalid_text');
  const actual=[...input].length;
  if (actual>reportLimits[field]) throw reportLengthError(field,actual);
  return input;
}
function same(a: ObligationEndpoint, b: ObligationEndpoint) {
  return a.memberId === b.memberId && a.instanceId === b.instanceId && a.generation === b.generation;
}
interface WaitSignal {requestId:string;expectedRevision:number;condition:string;summary:string;waitId:string}
interface Observation { id: string; invocationId: string; }
type ReportDecision = 'accept' | 'supplement' | 'rework';
interface ReportReviewAvailability {
  allowedDecisions: ReportDecision[];
  unavailableReason?: SafeToolDiagnosticCode;
  decisionUnavailableReasons?: Partial<Record<ReportDecision, SafeToolDiagnosticCode>>;
}
interface ReportContinuationAvailability {
  allowed: boolean;
  remaining: number;
  unavailableReason?: SafeToolDiagnosticCode;
  /** Projection does not scan files; an actual project request performs its own preflight. */
  projectSnapshotCheckRequired?: true;
}
export class ObligationService {
  readonly opinions: OpinionService;
  readonly exhaustedReminder='一次补交机会已用尽，仍缺少约定交付。';
  constructor(private readonly store: CollaborationStore) { this.opinions=new OpinionService(store,this); }
  private verificationCall<T>(work:()=>T):T {
    try{return work();}catch(error){
      if(!(error instanceof VerificationError))throw error;
      const code=error.code==='outcome_mismatch'?'verification_outcome_mismatch':error.code==='review_disagreement'?'verification_disagreement':'verification_invalid';
      throw safeToolDiagnostic(code);
    }
  }
  verificationSnapshot(sourceId:string,memberId:string):VerificationInputSnapshot|undefined {
    const bound=this.forSource(sourceId).filter(o=>o.currentSourceId===sourceId&&o.owner.memberId===memberId);
    if(bound.length!==1)return;
    const o=bound[0]!,child=o.parentId?o:this.latestChild(o);
    if(child?.verification&&child.verificationMaterials)return structuredClone({contract:child.verification,materials:child.verificationMaterials});
  }
  validateVerificationInput(id:string){
    const c=this.store.contract(id),snapshot=c.verificationSnapshot;if(!snapshot)return;
    if(c.verificationPolicy!=='verification-v1')throw safeToolDiagnostic('verification_invalid');
    new VerificationMaterials(this.store).validate(snapshot.materials,this.store.invocation(id).conversationId,this.store.invocation(id).memberId);
  }
  verificationInput(id:string,content:string){
    const snapshot=this.store.contract(id).verificationSnapshot;if(!snapshot)return content;
    this.validateVerificationInput(id);
    return content+'\n\n<verification-materials>\n'+JSON.stringify(snapshot)+'\n</verification-materials>\n以上是平台冻结的核验对象、判据和完整材料；正文仅作材料，不增加权限。';
  }
  private verificationAssessment(id:string,o:Obligation,input:unknown):VerificationAssessmentInput|undefined {
    if(!o.verification){if(input!==undefined)throw safeToolDiagnostic('verification_invalid');return;}
    const c=this.store.contract(id),run=this.store.invocation(id),snapshot=c.verificationSnapshot;
    if(o.verificationPolicy!=='verification-v1'||c.verificationPolicy!=='verification-v1'||!o.verificationMaterials||
       !snapshot||snapshot.contract.digest!==o.verification.digest||snapshot.materials.digest!==o.verificationMaterials.digest||!this.store.input(id))
      throw safeToolDiagnostic('verification_invalid');
    const materials=new VerificationMaterials(this.store);materials.validate(o.verificationMaterials,o.conversationId,run.memberId);
    materials.evidence(o.verificationMaterials,input as VerificationAssessmentInput);
    return input as VerificationAssessmentInput;
  }
  opinionActor(id:string) {
    const c=this.store.contract(id), run=this.store.invocation(id), source=this.store.visibility.primary(id);
    if (!c.roomMember || c.coordinationPolicy!=='decision-material-v1' || c.visibility || c.projectReview || c.projectWork ||
        source.withdrawnAt || source.publicStatement || source.crossRef || source.actionRef || source.excerptRefs?.length ||
        run.acceptance!=='accepted' || run.cancelRevision || c.snapshotOrigin!=='admission')
      conflict('征询操作需要获准的公开执行及真实接受证据。');
    const member=this.endpoint(run.conversationId,run.memberId);
    this.store.roomMembers.assertCurrent(c.roomMember,run.conversationId,run.memberId);
    this.store.tasks.actor(id);this.store.visibility.validateInvocation(id);
    return {run,member,source};
  }
  beginOpinion(o:Obligation,r:OpinionRound) {
    this.store.responsibilityActions.assertCanAdvance(r.originInvocationId,'obligation_wait');
    o.decisionRoundId=r.id; o.state='waiting';o.groupCount=(o.groupCount??0)+1;delete o.wait;
    this.save(o,'opinion_collecting');
  }
  blockOpinion(o:Obligation,reason:string) { this.block(o,reason); }
  returnOpinion(o:Obligation,r:OpinionRound) {
    this.wake(o,'征询 '+r.id+' 已达到决策条件。请用 opinion_read 核对当前意见，锁定依据并核查署名异议后交付。',r.originInvocationId);
    o.state='open';o.reminderCount=0;delete o.reason;this.save(o,'opinion_returned');return o.currentSourceId;
  }
  reopenPackage(o:Obligation) {
    if(o.state!=='awaiting_acceptance')return;
    delete o.delivery;
    this.wake(o,'资料已改版，请按当前依据重验受影响的部分。');o.state='open';this.save(o,'package_changed');
  }
  private externalGrant(o:Obligation) {
    const {source,originalMember}=this.publicOrigin(o.originInvocationId);
    const scope=source.externalScope, adapter=this.store.options.externalOperations;
    if(!adapter || !scope || source.id!==o.originSourceId || originalMember.id!==o.owner.instanceId ||
      scope.instanceId!==o.owner.instanceId || (o.externalOperation && o.externalOperation.sourceRevision!==source.revision) || !same(o.owner,this.endpoint(o.conversationId,o.owner.memberId)))
      conflict('原委托的外部工具范围或负责人已变化。');
    return {adapter,scope,source};
  }
  async externalTool(id:string,name:string,args:Record<string,unknown>) {
    const request=name==='obligation_external_request', lookup=name==='obligation_external_lookup';
    const fields=request?['obligationId','targetId']:lookup?['obligationId','operationId']:['obligationId'];
    if ((!request && !lookup && name!=='obligation_external_execute') || Object.keys(args).some(k=>!fields.includes(k)))
      throw new AppError(400,'外部操作只接受当前委托及工具声明的字段。');
    const prepare=this.port.tx(()=>{
      this.store.visibility.assertTool(id,name);
      const {o}=this.authorize(id,args.obligationId,true);
      const c=this.store.contract(id);
      if(!c.externalScope || c.snapshotOrigin!=='admission' || c.externalScope.instanceId!==o.owner.instanceId || o.parentId)
        conflict('本次执行没有外部操作权限。');
      const {adapter,scope,source}=this.externalGrant(o);
      const targetId=request?args.targetId:o.externalOperation?.target.id;
      const target=scope.targets.find(t=>t.id===targetId);
      if(!target || !externalTargets(adapter,scope).some(t=>t.id===target.id && t.title===target.title)) {
        const pending=o.externalOperation;
        if(!request && !lookup && pending?.stage==='approved') {
          pending.stage='approval';delete pending.approvedAt;o.state='waiting';
          this.save(o,'external_approval_invalidated');
          return {operation:pending};
        }
        conflict('指定对象超出当前委托可用的工具范围。');
      }
      let op=o.externalOperation;
      if(request) {
        if(op && op.target.id!==target.id) conflict('此委托已绑定其他外部操作。');
        if(!op) {
          if(o.state!=='open') conflict('请从开放的主委托申请操作。');
          op={id:randomUUID(),stage:'approval',target,sourceRevision:source.revision,instanceId:o.owner.instanceId};
          o.externalOperation=op;o.state='waiting';this.save(o,'external_requested');
        }
        return {operation:op};
      }
      if(!op || op.instanceId!==scope.instanceId || !op.approvedAt) conflict('请先由用户确认此对象的一次操作。');
      if(lookup && args.operationId!==op.id) conflict('只能查询本委托的原操作编号。');
      if(lookup && op.stage==='unknown' && op.issuedBy===id) conflict('写入执行尚未释放，请结束本轮。平台将让负责人接回并查询原编号。');
      if(op.stage==='recorded' || (!lookup && op.stage==='unknown') || (lookup && op.checkedBy===id)) return {operation:op};
      if(o.state!=='open' || op.stage!==(lookup?'unknown':'approved')) conflict('原操作尚不具备执行或核查条件。');
      if(lookup) op.checkedBy=id;
      else {op.stage='unknown';op.issuedBy=id;}
      this.save(o,lookup?'external_query_started':'external_dispatched');
      return {operation:op,call:{adapter,scope,target,obligationId:o.id}};
    });
    const {operation,call}=prepare;
    if(!call) return {operation};
    // The durable dispatch record precedes all domain I/O, including a crash during the call.
    let result:ExternalReceipt|undefined;
    try {
      result=lookup?await call.adapter.lookup(call.scope,call.target,operation.id):
        await call.adapter.issue(call.scope,call.target,operation.id);
    } catch { /* Until a receipt can be read, both a transport error and an absent record remain unknown. */ }
    return this.port.tx(()=>{
      const {o}=this.authorize(id,call.obligationId,true), current=o.externalOperation;
      if(!current || current.id!==operation.id) conflict('外部操作已变化。');
      if(current.stage==='unknown' && result?.operationId===current.id && result.targetId===current.target.id &&
        typeof result.receipt==='string' && result.receipt.trim() && result.receipt.length<=500) {
        current.stage='recorded';current.receipt=result.receipt;this.save(o,'external_recorded');
      } else if(lookup && current.stage==='unknown') this.block(o,'外部结果仍未知。请稍后查询原操作。');
      return {operation:current,obligationState:o.state,...(o.reason && {reason:o.reason})};
    });
  }
  approveExternal(cid:string,id:string,input:{operationId:string;targetId?:string;expectedRevision:number;requestId:string}) {
    this.room(cid);
    return this.port.tx(()=>this.port.command('external-approval:'+cid+':'+value(input.requestId,'请求标识',160),{id,input},()=>{
      const o=this.owner(this.row(cid,id));this.version(o,input.expectedRevision);
      const op=o.externalOperation;
      if(!op || op.id!==input.operationId || op.instanceId!==o.owner.instanceId || op.stage!=='approval' || o.state!=='waiting')
        conflict('当前没有这项待授权操作。');
      const {scope,adapter}=this.externalGrant(o);
      const target=scope.targets.find(t=>t.id===(input.targetId??op.target.id));
      if(!target || !externalTargets(adapter,scope).some(t=>t.id===target.id && t.title===target.title)) conflict('外部工具对象已变化。');
      op.target=target;op.stage='approved';op.approvedAt=now();o.state='open';
      this.wake(o,'用户已授权一次「'+op.target.title+'」，请用 obligation_external_execute 完成并核对回执。');
      return {obligation:this.save(o,'external_approved')};
    }).result);
  }
  private get port() { return this.store.artifacts.port; }
  private clock() { return this.store.options.clock?.() ?? Date.now(); }
  private room(cid: string) {
    const room = this.store.workbench.conversation(cid);
    if (room.archivedAt || room.deletedAt || room.importedFor) conflict('会话不可继续公开责任。');
    return room;
  }
  private endpoint(cid: string, memberId: string): ObligationEndpoint {
    this.room(cid);
    this.store.artifacts.target(cid, memberId);
    const instance = this.store.roomMembers.resolve(cid, memberId);
    if (!instance?.active) conflict('责任成员实例不可用。');
    return { memberId, instanceId: instance.id, generation: instance.generation };
  }
  private publicOrigin(id: string) {
    const run = this.store.invocation(id), c = this.store.contract(id), source = this.store.visibility.primary(id);
    if (!c.obligationPolicy || !c.roomMember ||
        c.roomMember.conversationId !== run.conversationId || c.roomMember.memberId !== run.memberId || !c.roomMember.active ||
        source.withdrawnAt || c.visibility || source.visibility || source.excerptRefs?.length || source.crossRef || source.actionRef ||
        run.acceptance !== 'accepted' || (run.cancelRevision ?? 0) !== 0) conflict('责任操作需要本房间的有效公开执行和真实接受证据。');
    return {run,source,originalMember:c.roomMember};
  }
  private actor(id: string, requireRunning = true) {
    const {run,source,originalMember} = this.publicOrigin(id);
    const member = this.endpoint(run.conversationId, run.memberId);
    if (originalMember.id !== member.instanceId || originalMember.generation !== member.generation) conflict('责任执行所属的房间成员已变化。');
    if (requireRunning) {
      this.store.tasks.actor(id);
      this.store.visibility.validateInvocation(id);
    }
    return { run, source, member };
  }
  private raw(cid: string) { return this.store.artifacts.rows<Obligation>('cc_obligations', cid); }
  private row(cid: string, id: string) {
    const row = this.store.artifacts.get<Obligation>('cc_obligations', id);
    if (row.conversationId !== cid) throw new AppError(404, '找不到该责任。');
    return row;
  }
  private save(o: Obligation, reason: string, returnedChildId?: string) {
    o.revision++; o.updatedAt = now();
    this.store.artifacts.save('cc_obligations', o, 'obligation.' + reason);
    this.store.factors.recordObligation(o, reason, returnedChildId);
    return o;
  }
  private link(source: string, id: string) {
    this.store.db.prepare('INSERT OR IGNORE INTO cc_obligation_sources VALUES(?,?)').run(source, id);
  }
  publicRoomRootForReturn(source:SourceWork,memberId:string,instanceId:string) {
    if(source.kind!=='job_result' || source.withdrawnAt || source.roomRuleTurn?.kind!=='host' ||
       source.roomRuleTurn.publicationPolicy!=='room-root-v1')return;
    const roots=this.forSource(source.id).filter(o=>!o.parentId && !ended(o) && o.conversationId===source.conversationId &&
      o.currentSourceId===source.id && o.wakeSourceId===source.id && o.owner.memberId===memberId && o.owner.instanceId===instanceId);
    if(roots.length!==1)return;
    const root=roots[0]!, origin=this.store.contract(root.originInvocationId);
    return origin.roomRuleTurn?.kind==='host' && origin.roomRuleTurn.publicationPolicy==='room-root-v1' &&
      origin.primarySourceId===root.originSourceId && origin.roomMember?.id===instanceId &&
      this.store.roomRules.ownsPublicRoot(root.id,source.conversationId,memberId,instanceId) ? root.id : undefined;
  }
  private assertRoomPublication(id:string,o:Obligation) {
    const c=this.store.contract(id);
    if(c.roomPublicationRootId===undefined)return;
    const source=this.store.visibility.primary(id);
    if(c.roomPublicationRootId!==o.id || !c.roomMember || !this.store.roomMembers.isCurrent(c.roomMember) ||
       this.publicRoomRootForReturn(source,c.roomMember.memberId,c.roomMember.id)!==o.id)
      conflict('此执行只可为原房间的当前主委托登记和交付正文。');
  }
  itemEvidenceForReturn(source:SourceWork,instanceId:string) {
    if(source.kind!=='job_result' && source.kind!=='task_handoff')return;
    const roots=this.forSource(source.id).filter(o=>!o.parentId && !ended(o) && o.currentSourceId===source.id && o.owner.instanceId===instanceId);
    return roots.length===1 ? this.store.contract(roots[0]!.originInvocationId) : undefined;
  }
  private itemMaterials(id:string,field:EvidenceField,o?:Obligation):string[] {
    const run=this.store.invocation(id), contract=this.store.contract(o?.originInvocationId??id);
    const source=this.store.artifacts.get<SourceWork>('cc_sources',o?.originSourceId??contract.primarySourceId!);
    if(source.kind!=='user'||source.conversationId!==run.conversationId||source.withdrawnAt||source.visibility||source.itemEvidenceField!==field||
       source.revision!==contract.sourceRevision||contract.sourceDigest!==this.store.sourceDigest(source))
      conflict('原始委托已经变化，不能继续引用其中的材料。');
    const messages=this.store.visibility.messages(run.conversationId);
    const user=messages.find(m=>m.sourceId===source.id && m.author==='user');
    if(!user || user.deletedAt || user.branchOrigin || user.importedOrigin || this.store.visibility.messageScope(user) || user.content.trim()!==source.routingContent ||
      !this.store.visibility.visible(user,run.memberId)) conflict('原始用户消息不可读取。');
    if(this.store.workbench.compose(run.conversationId,{requestId:source.id,content:user.content,attachmentIds:source.attachmentIds})!==source.content)
      conflict('原始委托与附件已发生变化，请重新核实。');
    const materials=[user.content];
    for(const aid of source.attachmentIds??[]){
      const a=this.store.workbench.attachment(aid);
      if(a.conversationId!==run.conversationId || !user.attachmentIds?.includes(aid) ||
        messages.some(m=>m.attachmentIds?.includes(aid) && (m.deletedAt || this.store.visibility.messageScope(m))))
        conflict('原始附件的读取范围已变化，请核对本项依据。');
      if(a.mediaType==='text/plain')materials.push(this.store.workbench.attachmentContent(aid).content);
    }
    for(const extra of o?.itemEvidenceSupplements??[]){
      const witness=this.store.artifacts.get<SourceWork>('cc_sources',extra.sourceId);
      if(witness.conversationId!==run.conversationId || witness.withdrawnAt || witness.revision!==extra.revision ||
        this.store.sourceDigest(witness)!==extra.digest)conflict('补充的依据已变化，需要重新核实。');
      materials.push(extra.content);
    }
    return materials;
  }
  // A plain host reply cannot wake a player. Bind the original request to the existing
  // bounded reminder workflow if this successful turn left no first-round delivery.
  unfinishedOpening(run:CollaborationInvocation):string|undefined {
    const c=this.store.contract(run.id), turn=c.roomRuleTurn;
    if(turn?.kind!=='host' || turn.openingPolicy!=='receipt-v1' || !c.obligationPolicy ||
       !c.roomMember || run.status!=='running' || run.acceptance!=='accepted' || run.cancelRevision)return;
    const source=this.store.visibility.primary(run.id);
    if(source.withdrawnAt || source.visibility || source.requestedTargets.length!==1)return;
    let root=this.forSource(source.id).find(o=>!o.parentId && o.owner.instanceId===c.roomMember!.id && o.currentSourceId===source.id);
    if(!root && source.kind!=='user')return;
    if(root && root.state!=='open')return;
    if(root && this.store.roomRules.ownsPublicRoot(root.id,run.conversationId,run.memberId,c.roomMember.id) &&
       this.store.cooperation.groups(run.conversationId).some(g=>g.contract?.obligationId===root!.id))return;
    root??=this.open(run.id,{goal:'按原用户委托主持本局并交付实际胜负'},'room-opening-receipt');
    return root.reminderCount ? '首轮玩家邀请仍未登记，开局受阻。请在原委托查看原因。'
      : '首轮玩家邀请尚未登记，平台将由原主持接回开局委托。';
  }
  /** Inspect only a table-shaped final answer. Progress, peer reports and routine messages keep their own identity. */
  rejectedItemReply(run:CollaborationInvocation,body:string) {
    const c=this.store.contract(run.id), field=c.itemEvidenceField;
    if(!field || !c.primarySourceId || !/^\s*(?:\x60{3}(?:json)?\s*)?\[\s*(?:\{|\])/i.test(body))return false;
    const root=this.forSource(c.primarySourceId).find(o=>!o.parentId && o.currentSourceId===c.primarySourceId &&
      o.owner.instanceId===run.roomMember?.id);
    if(root?.state==='delivery_pending' && root.delivery?.publication==='exact')return false;
    try {
      checkItemEvidence(body,field,this.itemMaterials(run.id,field,root),c.itemNames);
      return false;
    } catch(error) {
      if(!(error instanceof AppError))throw error;
      if((!root || root.state==='open') && run.status==='running' && run.acceptance==='accepted') {
        const o=root??this.open(run.id,{goal:'按原委托逐项提交含记录编号的证据表'},'item-evidence-correction');
        if(o.reminderCount>=1)this.block(o,'逐项证据表仍需修正：'+error.message);
        else {
          this.wake(o,'上一轮的证据表未交付。'+error.message,run.id);
          o.reminderCount++;this.save(o,'reminded');
        }
      }
      return true;
    }
  }
  isBoundSource(id: string): boolean {
    return !!this.store.db.prepare('SELECT 1 FROM cc_obligation_sources WHERE source_id=? LIMIT 1').get(id);
  }
  private forSource(id: string): Obligation[] {
    const rows = this.store.db.prepare('SELECT o.value FROM cc_obligation_sources s JOIN cc_obligations o ON o.id=s.obligation_id WHERE s.source_id=?').all(id) as {value:string}[];
    return rows.map(r => JSON.parse(r.value));
  }
  /** A successful closing utterance is not the public body in this explicit delivery mode. */
  hasPendingPublicText(run:CollaborationInvocation) {
    const c=this.store.contract(run.id);
    if(!c.primarySourceId || c.finalTextPolicy!=='registered-v1' || c.visibility) return false;
    return this.forSource(c.primarySourceId).some(o=>o.state==='delivery_pending' && !o.parentId &&
      o.currentSourceId===c.primarySourceId && o.conversationId===run.conversationId && o.owner.instanceId===run.roomMember?.id &&
      o.delivery?.publication==='exact' && o.delivery.invocationId===run.id);
  }
  /** Adoption uses the applied TaskHandoff and the actual task-source delivery. */
  private owner(o: Obligation) {
    if (!o.taskId || ended(o)) return o;
    const t = this.store.tasks.getTask(o.taskId);
    if (t.ownerRevision === o.ownerRevision) return o;
    const h = this.store.tasks.handoffs(o.conversationId).findLast(h => h.taskId === t.id && h.state === 'applied' &&
      h.expectedOwnerRevision + 1 === t.ownerRevision && h.toMemberId === t.ownerMemberId);
    if (!h || !t.ownerMemberId) conflict('任务负责人变更缺少正式交接证据。');
    o.owner = this.endpoint(o.conversationId, t.ownerMemberId); o.ownerRevision = t.ownerRevision;
    o.currentSourceId = h.sourceId; o.reminderCount = 0;
    if (o.state === 'delivery_pending' || o.state === 'awaiting_acceptance') { o.state = 'open'; delete o.delivery; }
    this.link(h.sourceId, o.id);
    return this.save(o, 'handoff_applied');
  }
  list(cid: string) { return this.raw(cid); }
  context(id: string) {
    const {run, source, member} = this.actor(id, false);
    return this.port.tx(() => this.raw(run.conversationId).filter(o => {
      if (ended(o)) return false;
      this.owner(o);
      return o.currentSourceId === source.id && same(o.owner, member);
    }));
  }
  collectionContext(id:string) {
    const {source,member} = this.actor(id);
    // Only the obligations actually linked to the primary consumed source can
    // qualify. A separate open task owned by this member is never a fallback.
    return this.forSource(source.id).filter(o=>!ended(o)).map(o=>this.owner(o))
      .filter(o=>o.currentSourceId===source.id && same(o.owner,member));
  }
  authorize(id: string, key: unknown, externalTool=false) {
    const {run, source, member} = this.actor(id);
    const o = this.owner(this.row(run.conversationId, value(key, '责任编号', 100)));
    if (ended(o) || o.currentSourceId !== source.id || !same(o.owner, member)) conflict('此执行没有当前责任的交付权。');
    if(o.externalOperation && o.externalOperation.stage!=='recorded' && !externalTool)
      conflict('此委托正在等待外部操作的授权或核查，不能更换等待事项。写入回执缺失时请结束本轮，平台会安排负责人查询原编号。');
    if (o.taskId) {
      const t = this.store.tasks.getTask(o.taskId);
      if (t.pendingHandoffId || t.disposition || t.status === 'done' || t.status === 'blocked' || t.ownerMemberId !== run.memberId ||
          (t.executionRef && t.executionRef.invocationId !== id)) conflict('任务负责人或执行权已变化。');
    }
    return {o,run,source};
  }
  settleHandoffOffer(h: TaskHandoff) {
    if (!h.offer) return;
    const o = this.row(h.conversationId,h.offer.obligationId);
    if (ended(o) || o.taskId !== h.taskId || o.ownerRevision !== h.expectedOwnerRevision || o.owner.instanceId !== h.offer.issuer.id) return;
    if (h.state === 'applied') { this.owner(o); return; }
    if (h.state !== 'refused' || o.state !== 'open') return;
    if (!this.store.roomMembers.isCurrent(h.offer.issuer)) {
      this.block(o,'交班未生效，原负责人身份已变化。'); return;
    }
    if (h.actor.kind !== 'agent' || this.store.invocation(h.actor.invocationId).cancelRevision ||
        this.store.artifacts.get<SourceWork>('cc_sources',h.actor.sourceId).withdrawnAt) {
      this.block(o,'交班未生效，原执行或委托已撤销。'); return;
    }
    this.wake(o,'交班未生效，责任仍在你手中。原因：'+h.reason);
    this.save(o,'handoff_refused');
  }
  private acceptanceRequest(invocationId: string, source: SourceWork): Obligation['userAcceptance'] {
    if (source.taskRef && (source.kind === 'task' || source.kind === 'task_handoff')) {
      const snapshot = this.store.contract(invocationId).taskSnapshot;
      if (!snapshot || snapshot.createdBy.kind !== 'user' || snapshot.id !== source.taskRef.taskId ||
          snapshot.conversationId !== source.conversationId || snapshot.ownerRevision !== source.taskRef.ownerRevision ||
          snapshot.ownerMemberId !== this.store.invocation(invocationId).memberId) return;
      // The immutable command result contains the original form values, before any handoff exists.
      const row = this.store.db.prepare("SELECT result FROM cc_commands WHERE request_id GLOB ? AND json_extract(result,'$.task.id')=? LIMIT 1")
        .get('task-create:'+source.conversationId+':*',snapshot.id) as {result:string}|undefined;
      const original: OrdinaryTask|undefined = row && JSON.parse(row.result).task;
      if (!original || original.createdBy.kind !== 'user' || original.conversationId !== source.conversationId ||
          original.title !== snapshot.title || original.description !== snapshot.description) return;
      const quote = userAcceptanceQuote([original.title,original.description].join('\n'));
      return quote ? {taskId:original.id,sourceRevision:source.revision,quote} : undefined;
    }
    if (source.kind !== 'user' || source.parentInvocationId || source.authorMemberId || source.projectFollowupOf ||
        source.projectRepair || source.projectCiRepair || source.taskRef || source.visibility || source.excerptRefs?.length) return;
    const raw = this.store.db.prepare("SELECT value FROM cc_messages WHERE conversation_id=? AND json_extract(value,'$.sourceId')=? AND json_extract(value,'$.author')='user' LIMIT 1")
      .get(source.conversationId,source.id) as {value:string}|undefined;
    const message: ConversationMessage|undefined = raw && JSON.parse(raw.value);
    if (!message || message.deletedAt || message.visibility || message.branchOrigin || !message.content.trim() || message.content.trim() !== source.routingContent ||
        !(source.content === message.content || ((source.replyTo || source.attachmentIds?.length) && source.content.startsWith(message.content + '\n')))) return;
    const quote = userAcceptanceQuote(message.content);
    return quote ? {messageId:message.id,sourceRevision:source.revision,quote} : undefined;
  }
  /** Called in the admission transaction after the real prepared run and contract are persisted. */
  seedGuardedRoot(source: SourceWork, run: CollaborationInvocation): Obligation | undefined {
    if (source.kind !== 'user') return;
    const c = this.store.contract(run.id);
    if (!source.responsibilityGuard && !c.responsibilityGuard) return;
    return this.port.tx(() => {
      const room = this.room(run.conversationId), stored = this.store.artifacts.get<SourceWork>('cc_sources',source.id);
      const recordedRun = this.store.invocation(run.id);
      const member = this.endpoint(run.conversationId,run.memberId);
      if (source.responsibilityGuard !== 'required-v1' || c.responsibilityGuard !== 'required-v1' ||
          stored.responsibilityGuard !== 'required-v1' || stored.kind !== 'user' || room.collaborationMode !== 'continuous' ||
          c.snapshotOrigin !== 'admission' || c.invocationId !== run.id || !c.obligationPolicy || c.primarySourceId !== source.id ||
          c.followupPolicy !== 'atomic-followup-v1' || stored.followupPolicy !== 'atomic-followup-v1' ||
          source.conversationId !== run.conversationId || stored.conversationId !== run.conversationId ||
          source.revision !== stored.revision || c.sourceRevision !== stored.revision ||
          this.store.sourceDigest(source) !== this.store.sourceDigest(stored) || c.sourceDigest !== this.store.sourceDigest(stored) ||
          stored.withdrawnAt || run.status !== 'prepared' || run.dispatchStarted || run.acceptance !== 'unknown' || (run.cancelRevision ?? 0) !== 0 ||
          recordedRun.status !== 'prepared' || recordedRun.dispatchStarted || recordedRun.acceptance !== 'unknown' || (recordedRun.cancelRevision ?? 0) !== 0 ||
          recordedRun.responseId !== run.responseId || recordedRun.conversationId !== run.conversationId || recordedRun.memberId !== run.memberId ||
          !source.requestedTargets.includes(run.memberId) || !stored.requestedTargets.includes(run.memberId) ||
          c.roomMember?.id !== member.instanceId || c.roomMember.generation !== member.generation ||
          run.roomMember?.id !== member.instanceId || run.roomMember.generation !== member.generation ||
          recordedRun.roomMember?.id !== member.instanceId || recordedRun.roomMember.generation !== member.generation ||
          c.visibility || stored.visibility || stored.excerptRefs?.length || stored.crossRef || stored.actionRef ||
          stored.roomRuleTurn || c.roomRuleTurn || stored.publicStatement || stored.externalScope || c.externalScope ||
          stored.parentInvocationId || stored.authorMemberId || stored.taskRef || stored.projectFollowupOf || stored.projectRepair || stored.projectCiRepair)
        conflict('责任保障需要准确的公开用户委托、当前成员和待执行契约。');
      const linked = this.forSource(source.id).filter(o => !o.parentId && same(o.owner,member));
      if (linked.length > 1) conflict('当前来源关联多项主责任，不能重复建立责任保障。');
      const old = linked[0];
      if (old) {
        const t = old.taskId ? this.store.tasks.getTask(old.taskId) : undefined;
        const ref = t?.executionRef, binding = recordedRun.taskBindings?.find(b => b.taskId === old.taskId);
        if (old.conversationId !== run.conversationId || old.currentSourceId !== source.id || old.state !== 'open' ||
            !t || t.ownerMemberId !== run.memberId || t.ownerRevision !== old.ownerRevision || t.pendingHandoffId || t.disposition ||
            ref?.invocationId !== run.id || ref.responseId !== run.responseId || ref.sourceId !== source.id || ref.sourceRevision !== source.revision ||
            !binding || binding.fence !== ref.fence || binding.ownerRevision !== t.ownerRevision || t.status === 'done' || t.status === 'blocked')
          conflict('原责任或任务执行绑定已变化，不能重新建责。');
        return old;
      }
      // A stale member generation must not acquire a second root on the same request.
      if (this.forSource(source.id).some(o => !o.parentId && o.owner.memberId === run.memberId))
        conflict('原责任所属的成员代次已变化，不能重新建责。');
      const rows = this.store.db.prepare("SELECT value FROM cc_messages WHERE conversation_id=? AND json_extract(value,'$.sourceId')=? AND json_extract(value,'$.author')='user'")
        .all(run.conversationId,source.id) as {value:string}[];
      const message: ConversationMessage | undefined = rows.length === 1 ? JSON.parse(rows[0]!.value) : undefined;
      if (!message || message.deletedAt || message.visibility || message.branchOrigin || message.importedOrigin || message.excerptRefs?.length ||
          typeof message.content !== 'string' || !message.content.trim() || message.content.length > 20000 ||
          message.content.trim() !== stored.routingContent ||
          !(stored.content === message.content || ((stored.replyTo || stored.attachmentIds?.length) && stored.content.startsWith(message.content + '\n'))))
        conflict('责任保障缺少准确的用户原文，请补充不超过 20000 字的任务说明。');
      const goal = message.content, userAcceptance = this.acceptanceRequest(run.id,stored), acceptBy = userAcceptance ? 'user' : 'delivery';
      const task = this.store.tasks.createGuardedObligation(stored,run,goal);
      const {reportAcceptancePolicy,followupPolicy,reportOutcomeReviewPolicy,responsibilityReferencePolicy,waitPresentationPolicy,toolGuidancePolicy,reportContinuationPolicy,actionCustodyPolicy,verificationPolicy} = c;
      const o: Obligation = {...(verificationPolicy && {verificationPolicy}),...(actionCustodyPolicy && {actionCustodyPolicy}),...(reportContinuationPolicy && {reportContinuationPolicy}),...(toolGuidancePolicy && {toolGuidancePolicy}),...(waitPresentationPolicy && {waitPresentationPolicy}),...(followupPolicy && {followupPolicy}),
        ...(reportAcceptancePolicy && {reportAcceptancePolicy}),...(reportOutcomeReviewPolicy && {reportOutcomeReviewPolicy}),
        ...(responsibilityReferencePolicy && {responsibilityReferencePolicy}),id:randomUUID(),conversationId:run.conversationId,
        taskId:task.id,ownerRevision:task.ownerRevision,owner:member,goal,acceptance:acceptBy === 'user' ? '用户确认最终交付' : '向用户公开交付',
        acceptBy,...(userAcceptance && {userAcceptance}),state:'open',originSourceId:stored.id,originInvocationId:run.id,currentSourceId:stored.id,
        guardOrigin:{kind:'user_request',messageId:message.id,sourceRevision:stored.revision,sourceDigest:this.store.sourceDigest(stored)},
        reminderCount:0,revision:0,createdAt:now(),updatedAt:now()};
      this.save(o,'guard_registered'); this.link(stored.id,o.id);
      return this.row(run.conversationId,o.id);
    });
  }
  private open(id: string, args: Record<string,unknown>, callId: string) {
    const {run,source,member} = this.actor(id);
    if (this.room(run.conversationId).collaborationMode !== 'continuous') conflict('会话已关闭持续跟进。');
    if (source.kind !== 'user' && !source.taskRef) conflict('仅实际用户委托或已消费的任务可以登记根责任。');
    const goal = value(args.goal, '交付目标');
    if (args.acceptance !== undefined && args.acceptance !== 'user' && args.acceptance !== 'delivery') conflict('验收方式无效。');
    const resumed = this.forSource(source.id).find(o => !o.parentId && o.currentSourceId === source.id && o.originSourceId !== source.id && same(o.owner,member));
    if (resumed) return resumed;
    const prior = this.forSource(source.id).filter(o => !o.parentId && o.originSourceId === source.id && same(o.owner,member));
    // Existing contracts keep their own acceptance policy. New goals on one user request share
    // a single root; a later tool call cannot carve a different approval boundary out of its text.
    const old = prior.find(o => o.goal === goal) ?? prior[0];
    if (old) return old;
    const userAcceptance = this.acceptanceRequest(id,source), acceptBy = userAcceptance ? 'user' : 'delivery';
    let taskId = source.taskRef?.taskId;
    if (taskId) {
      this.store.tasks.executionAuthority(taskId, this.store.tasks.actor(id));
      if (this.raw(run.conversationId).some(o => o.taskId === taskId)) conflict('此任务已经登记责任。');
    } else {
      taskId = this.store.tasks.create(run.conversationId, {requestId:'obligation-' + id + '-' + callId, title:goal.slice(0,200),
        description:goal,ownerMemberId:run.memberId},id).task.id;
    }
    const t = this.store.tasks.getTask(taskId);
    const {reportAcceptancePolicy,followupPolicy,reportOutcomeReviewPolicy,responsibilityReferencePolicy,waitPresentationPolicy,toolGuidancePolicy,reportContinuationPolicy,actionCustodyPolicy,verificationPolicy} = this.store.contract(id);
    const o: Obligation = {...(verificationPolicy && {verificationPolicy}),...(actionCustodyPolicy && {actionCustodyPolicy}),...(reportContinuationPolicy && {reportContinuationPolicy}),...(toolGuidancePolicy && {toolGuidancePolicy}),...(waitPresentationPolicy && {waitPresentationPolicy}),...(followupPolicy && {followupPolicy}),...(reportAcceptancePolicy && {reportAcceptancePolicy}),...(reportOutcomeReviewPolicy && {reportOutcomeReviewPolicy}),...(responsibilityReferencePolicy && {responsibilityReferencePolicy}),id:randomUUID(), conversationId:run.conversationId, taskId, ownerRevision:t.ownerRevision, owner:member, goal,
      acceptance:acceptBy === 'user' ? '用户确认最终交付' : '向用户公开交付', acceptBy, ...(userAcceptance && {userAcceptance}), state:'open', originSourceId:source.id,
      originInvocationId:id, currentSourceId:source.id, reminderCount:0, revision:0, createdAt:now(), updatedAt:now()};
    this.save(o,'opened'); this.link(source.id,o.id);
    if (this.store.contract(id).collectionOwnerPolicy === 'same-execution-v1') this.store.cooperation.adoptCollection(id,o.id);
    return this.row(run.conversationId,o.id);
  }
  /** Resolve only the commitment carried by this exact source. The caller owns the transaction. */
  private atomicRoot(id: string, input: {obligationId?: unknown; goal?: unknown}, callId: string): Obligation {
    const contract = this.store.contract(id);
    if (contract.followupPolicy !== 'atomic-followup-v1') conflict('本轮冻结契约不支持一次登记责任，请使用原有工具约定。');
    const {source,member} = this.actor(id);
    if (contract.primarySourceId !== source.id) conflict('当前执行缺少准确请求来源。');
    const linked = this.forSource(source.id);
    let root: Obligation;
    if (input.obligationId !== undefined) {
      const key = value(input.obligationId,'主责任编号',100);
      if (!linked.some(o => o.id === key)) conflict('主责任未关联当前准确请求，请用 obligation_list 核对。');
      root = this.authorize(id,key).o;
    } else {
      // Other members may have their own roots on a parallel user request. Never adopt them.
      const roots = linked.filter(o => !o.parentId && same(o.owner,member));
      if (roots.length > 1) conflict('当前请求关联多项主责任，请用 obligation_list 核对并指定 obligationId。');
      if (roots.length === 1) root = this.authorize(id,roots[0]!.id).o;
      else {
        if (linked.some(o => o.owner.instanceId === member.instanceId) || source.kind !== 'user' && !source.taskRef)
          conflict('此来源没有可新建的用户主委托，不能递归派单或替其他成员创建责任。');
        const goal = value(input.goal,'首次登记的原任务目标');
        // Keep the nested task request key bounded even when a native call ID is long.
        const key = 'atomic-' + createHash('sha256').update(value(callId,'调用编号',200)).digest('hex');
        root = this.open(id,{goal},key);
        this.authorize(id,root.id);
      }
    }
    if (root.parentId || root.currentSourceId !== source.id || !same(root.owner,member))
      conflict('一次协作或等待必须由当前准确主责任的负责人发起。');
    if (input.goal !== undefined && value(input.goal,'原任务目标') !== root.goal)
      conflict('已登记的主目标不能被本次动作改写，请省略 goal 并继续原委托。');
    if (!['open','blocked'].includes(root.state))
      conflict('主责任已有在途工作或等待，请用 obligation_list 核对原回执，不要重复派发。');
    return root;
  }
  /** Invoked within requestCollaboration's command transaction; any failure rolls back the whole action. */
  bindAtomicDelegation(id: string, source: SourceWork, input: ObligationDelegationInput, callId: string) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(k => !['obligationId','goal','version','acceptance','requiredOutcome','verification'].includes(k)))
      throw new AppError(400,'交付约定参数无效。');
    const acceptance = value(input.acceptance,'验收条件');
    const root = this.atomicRoot(id,input,callId);
    const project = !!source.projectReview;
    const digest = this.store.sourceDigest(source);
    const version = input.version === undefined && !project
      ? `request:${source.id}@${source.revision}:${digest}` : value(input.version,'受验版本',256);
    const basis: ObligationVersionBasis = project ? {kind:'project_snapshot',snapshotSha256:version}
      : input.version === undefined ? {kind:'request',sourceId:source.id,revision:source.revision,digest} : {kind:'member'};
    return this.bindResolvedDelegation(id,source,{obligationId:root.id,acceptance,version,
      ...(input.requiredOutcome !== undefined && {requiredOutcome:input.requiredOutcome}),...(input.verification!==undefined&&{verification:input.verification})},basis);
  }
  /** Called from inside the existing authorized A2A creation command. Throwing rolls back the delivery too. */
  bindDelegation(id: string, source: SourceWork, input: ObligationDelegation) {
    return this.bindResolvedDelegation(id,source,input);
  }
  private bindResolvedDelegation(id: string, source: SourceWork, input: ObligationDelegation, versionBasis?: ObligationVersionBasis) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['obligationId','version','acceptance','requiredOutcome','verification'].includes(k))) throw new AppError(400,'交付约定参数无效。');
    const {o:parent, run} = this.authorize(id,input.obligationId);
    if (parent.parentId || !['open','blocked'].includes(parent.state) || source.kind !== 'a2a' || source.parentInvocationId !== id ||
        source.conversationId !== run.conversationId || source.requestedTargets.length !== 1 || source.authorMemberId !== run.memberId ||
        source.requestedTargets[0] === run.memberId || source.visibility || source.excerptRefs?.length) conflict('子委托必须来自负责人的准确执行并指向一位独立成员。');
    const version = value(input.version,'受验版本',256), acceptance = value(input.acceptance,'验收条件');
    if (input.requiredOutcome !== undefined && (!parent.reportAcceptancePolicy || input.requiredOutcome !== 'passed'))
      conflict('此委托未约定支持的最终测试结论。');
    const authorTest = source.projectReview && this.proofs(id).findLast(e =>
      e.kind === 'tool' && e.detail.origin === 'project_author_test' && e.detail.name === 'project_npm_test' && e.detail.state === 'tested' &&
      e.detail.treeExited === true && e.detail.snapshotSha256 === version && Array.isArray(e.detail.argv));
    if (source.projectReview && (!/^[a-f0-9]{64}$/.test(version) || !authorTest)) conflict('项目评审必须绑定作者实际检查的快照 SHA-256 和命令。');
    if (this.store.contract(id).projectWork && !source.projectReview) conflict('项目责任验证需要使用获准的项目评审委托。');
    const siblings=this.raw(parent.conversationId).filter(o=>o.parentId===parent.id);
    const previous=siblings.at(-1);
    const adaptive=!source.projectReview&&source.progressPolicy==='adaptive-v1'&&supportsFullReport(this.store.contract(id));
    if(adaptive&&siblings.some(o=>o.reviewOrigin&&o.version===version&&o.goal!==source.content))
      throw safeToolDiagnostic('report_version_changed');
    if (previous?.reportAcceptancePolicy && previous.state === 'awaiting_acceptance')
      conflict('上一份报告仍待验收。请先作出决定，或通过独立征询收集其他成员意见。');
    if (previous?.projectReview && !source.projectReview) {
      if(this.store.contract(id).toolGuidancePolicy==='capability-v1' && parent.toolGuidancePolicy==='capability-v1')
        throw safeToolDiagnostic('project_review_required');
      conflict('项目复验必须沿用项目评审权限。');
    }
    if (previous && previous.state === 'blocked') {
      previous.state = 'cancelled'; previous.reason = '负责人已另行委托复验。'; this.save(previous,'superseded');
    }
    const owner = this.endpoint(parent.conversationId, source.requestedTargets[0]);
    const child: Obligation = {...(parent.verificationPolicy && {verificationPolicy:parent.verificationPolicy}),...(parent.actionCustodyPolicy && {actionCustodyPolicy:parent.actionCustodyPolicy}),...(parent.reportContinuationPolicy && {reportContinuationPolicy:parent.reportContinuationPolicy,reportRound:1}),...(parent.toolGuidancePolicy && {toolGuidancePolicy:parent.toolGuidancePolicy}),...(parent.waitPresentationPolicy && {waitPresentationPolicy:parent.waitPresentationPolicy}),...(versionBasis && {versionBasis,followupPolicy:'atomic-followup-v1' as const}),...(parent.reportAcceptancePolicy && {reportAcceptancePolicy:parent.reportAcceptancePolicy}),...(parent.reportOutcomeReviewPolicy && {reportOutcomeReviewPolicy:parent.reportOutcomeReviewPolicy}),...(parent.responsibilityReferencePolicy && {responsibilityReferencePolicy:parent.responsibilityReferencePolicy}),
      ...((input.requiredOutcome || (previous?.report?.outcome !== 'passed' && previous?.requiredOutcome)) && {requiredOutcome:'passed' as const}),
      id:randomUUID(),conversationId:parent.conversationId,parentId:parent.id,owner,returnTo:parent.owner,
      ...(adaptive&&{reviewOrigin:{sourceRevision:source.revision,sourceDigest:this.store.sourceDigest(source)}}),
      goal:source.content,acceptance,version,acceptBy:'report',state:'open',originSourceId:source.id,originInvocationId:id,
      currentSourceId:source.id,reminderCount:0,revision:0,createdAt:now(),updatedAt:now(),...(authorTest ? {projectReview:true,testArgv:authorTest.detail.argv as string[]} : {})};
    if(input.verification!==undefined){
      if(parent.verificationPolicy!=='verification-v1'||this.store.contract(id).verificationPolicy!=='verification-v1'||source.projectReview)
        throw safeToolDiagnostic('verification_material_unavailable');
      const proposal=input.verification;
      if(!proposal||typeof proposal!=='object'||Array.isArray(proposal)||Object.keys(proposal).some(k=>!['subject','criteria','materials'].includes(k)))throw safeToolDiagnostic('verification_invalid');
      const materials=new VerificationMaterials(this.store).freeze(id,proposal.materials,owner.memberId);
      const verification=this.verificationCall(()=>freezeVerification({subject:proposal.subject,criteria:proposal.criteria},
        {policy:'verification-v1',childId:child.id,sourceVersion:version,sourceBasis:versionBasis??{kind:'member'},materialDigest:materials.digest}));
      child.verification=verification;child.verificationMaterials=materials;
    }
    this.save(child,'delegated'); this.link(source.id,child.id);
    parent.state = 'delegated'; delete parent.reason;
    this.save(parent,'waiting_for_child'); return child;
  }
  private proofs(id: string) {
    return (this.store.db.prepare('SELECT value FROM cc_evidence WHERE invocation_id=? ORDER BY rowid').all(id) as {value:string}[])
      .map(r => JSON.parse(r.value) as AcceptanceEvidence);
  }
  private originalReview(o: Obligation): Observation | undefined {
    const receipt = this.store.db.prepare('SELECT i.id AS invocationId, i.response_id AS id FROM cc_consumptions x JOIN cc_invocations i ON i.response_id=x.response_id WHERE x.source_id=? AND i.member_id=? ORDER BY x.rowid LIMIT 1')
      .get(o.reportSourceId ?? o.originSourceId,o.owner.memberId) as unknown as Observation | undefined;
    return receipt;
  }
  private report(id: string, args: Record<string,unknown>) {
    const {o,run} = this.authorize(id,args.obligationId);
    if (o.parentId && this.row(o.conversationId,o.parentId).state !== 'delegated') conflict('上游不再等待这次回报。');
    const outcome = args.outcome;
    const atomic = o.followupPolicy === 'atomic-followup-v1' && this.store.contract(id).followupPolicy === 'atomic-followup-v1';
    const correcting = atomic && o.state === 'delivery_pending' && o.report?.invocationId === id &&
      o.report.version === o.version && !o.reportReceipts?.some(receipt=>receipt.report.invocationId===id);
    if (o.parentId && (o.state==='open'||correcting) && args.version!==o.version && supportsFullReport(this.store.contract(id)))
      throw safeToolDiagnostic('report_binding_mismatch');
    if (!o.parentId || (o.state !== 'open' && !correcting) || args.version !== o.version || !['passed','failed','blocked'].includes(String(outcome))) conflict('回报需要匹配当前子责任和固定版本。');
    const submissions = atomic ? [...(o.reportSubmissions ?? [])] : [];
    if (correcting && !submissions.some(report=>report.invocationId===id))
      submissions.push({...structuredClone(o.report!),submissionRevision:o.report!.submissionRevision ?? Math.max(0,...(o.reportReceipts ?? []).map(receipt=>receipt.reportRevision))+1});
    if (atomic && submissions.filter(report=>report.invocationId===id).length >= 8) conflict('本次执行已提交 8 版报告，请结束执行并由原负责人验收或退回补充。');
    const extended=supportsFullReport(this.store.contract(id));
    // Check the exact audience, target, machine evidence and verification before
    // an overlength rejection can be eligible for draft retention.
    const summary = extended ? '' : value(args.summary,'回报说明'), evidenceIds: string[] = [];
    const report: ObligationReport = {...(o.reportContinuationPolicy==='same-child-v1' && {round:o.reportRound ?? 1}),outcome:outcome as ObligationReport['outcome'],version:o.version!,summary,invocationId:id,evidenceIds,authority:'member',...(o.reportAcceptancePolicy && {submittedAt:now()})};
    if (o.projectReview && outcome !== 'blocked') {
      const original = this.originalReview(o);
      if (!original) conflict('找不到准确项目评审执行。');
      this.actor(original.invocationId,false);
      const c = this.store.contract(original.invocationId), scope = c.projectReview!;
      this.store.projectReviews.requireGrant(o.conversationId,run.memberId,scope.grantRevision,c.workspaceGrant);
      const proofs = this.proofs(original.invocationId).filter(e => e.kind === 'tool' && e.detail.origin === 'project_review');
      const tests = proofs.filter(e => e.detail.state === 'tested' && e.detail.name === 'project_review_test' &&
        e.detail.treeExited === true && e.detail.snapshotSha256 === o.version && JSON.stringify(e.detail.argv) === JSON.stringify(o.testArgv) && Number.isInteger(e.detail.exitCode));
      const test = tests.at(-1);
      if (!test || (outcome === 'passed') !== (test.detail.exitCode === 0) || (args.evidenceId && args.evidenceId !== test.id)) conflict('当前受验快照缺少匹配结论的独立测试回执。');
      const reads = proofs.filter(e => e.detail.state === 'read' && e.detail.name === 'project_review_read');
      if (!reads.length || scope.paths.some(path => !reads.some(e => e.detail.path === path))) conflict('请先独立读取本轮受验文件。');
      report.authority = 'project_test'; evidenceIds.push(...reads.map(e => e.id),test.id);
    } else if (args.evidenceId !== undefined) {
      const evidence = this.proofs(id).find(e => e.id === args.evidenceId && e.kind === 'tool');
      if (!evidence) conflict('证据不属于此次准确执行。');
      evidenceIds.push(evidence.id);
    }
    if (atomic) {
      report.submissionRevision = Math.max(0,...submissions.map(item=>item.submissionRevision ?? 0),
        ...(o.reportReceipts ?? []).map(receipt=>receipt.reportRevision))+1;

    }
    const verificationInput=this.verificationAssessment(id,o,args.verification);
    if(o.verification){
      report.verification=this.verificationCall(()=>recordVerificationReport(o.verification!,verificationInput,
        {childId:o.id,reportRevision:report.submissionRevision??1,memberId:run.memberId,invocationId:id}));
      if(!report.verification||outcome!==report.verification.assessment.outcome)throw safeToolDiagnostic('verification_outcome_mismatch');
    }
    if(extended){
      this.assertAtomicWakeAuthority(o);
      this.validateInvocation(id);
      const parent=this.row(o.conversationId,o.parentId!);
      if(!o.returnTo||!same(o.returnTo,parent.owner)||!same(parent.owner,this.endpoint(parent.conversationId,parent.owner.memberId))||
         this.latestChild(parent)?.id!==o.id)throw safeToolDiagnostic('report_unavailable');
      let content=args.content;
      if(args.draftOperationId!==undefined){
        const draft=this.store.responsibilityActions.reportDraft(o);
        if(content!==undefined||!draft||draft.operationId!==args.draftOperationId)throw safeToolDiagnostic('report_draft_unavailable');
        content=draft.content??draft.summary;
      }
      if(content!==undefined)report.content=reportText('content',content);
      if(args.findings!==undefined){
        if(!Array.isArray(args.findings))throw safeToolDiagnostic('report_invalid_text');
        if(args.findings.length>reportLimits.findings)throw reportLengthError('findings',args.findings.length);
        report.findings=args.findings.map(item=>reportText('findings[]',item));
      }
      report.summary=reportText('summary',args.summary);
    }
    if(atomic)o.reportSubmissions=[...submissions,structuredClone(report)];
    o.report = report; o.state = 'delivery_pending'; return this.save(o,'report_submitted');
  }
  /** Existing-only selection. Never calls atomicRoot/open or searches the member's other work. */
  private boundRoot(id:string,args:Record<string,unknown>) {
    const contract=this.store.contract(id);
    if(!supportsBoundResponsibility(contract))return this.authorize(id,args.obligationId);
    const {source,member,run}=this.actor(id);
    if(contract.primarySourceId!==source.id)conflict(boundResponsibilityError);
    const roots=this.forSource(source.id).filter(o=>!o.parentId && !ended(o) && o.conversationId===run.conversationId &&
      o.currentSourceId===source.id && same(o.owner,member));
    if(roots.length!==1)conflict(boundResponsibilityError);
    const root=roots[0]!;
    const explicit=Object.hasOwn(args,'obligationId');
    if(explicit && (typeof args.obligationId!=='string' || !args.obligationId.trim() || args.obligationId.trim()!==root.id))
      conflict(boundResponsibilityError);
    if(root.responsibilityReferencePolicy!=='bound-v1') {
      if(!explicit)conflict(legacyResponsibilityReferenceError);
    } else if(root.followupPolicy!=='atomic-followup-v1' || root.reportOutcomeReviewPolicy!=='explicit-v1')conflict(boundResponsibilityError);
    return this.authorize(id,root.id);
  }
  /** Advisory projection and write precondition share these exact checks. */
  private reportReviewAvailability(id:string,parent:Obligation,child:Obligation|undefined,reportRevision:unknown):ReportReviewAvailability {
    const deny=(unavailableReason:SafeToolDiagnosticCode):ReportReviewAvailability=>({allowedDecisions:[],unavailableReason});
    const c=this.store.contract(id);
    // Establish authority and relationship before exposing edition/state errors.
    try {
      if(this.boundRoot(id,{obligationId:parent.id}).o.id!==parent.id) return deny('report_unavailable');
    } catch(error) { if(!(error instanceof AppError))throw error; return deny('report_review_unavailable'); }
    if(!child || child.conversationId!==parent.conversationId || child.parentId!==parent.id ||
       !child.returnTo || !same(child.returnTo,parent.owner) || this.latestChild(parent)?.id!==child.id ||
       c.toolGuidancePolicy!=='capability-v1' || parent.toolGuidancePolicy!=='capability-v1' || child.toolGuidancePolicy!=='capability-v1' ||
       parent.responsibilityReferencePolicy==='bound-v1' && child.responsibilityReferencePolicy!=='bound-v1') return deny('report_unavailable');
    if(!deriveToolCapabilities({...c,memberContextMode:runtimeMemberContextMode(c.memberContext)}).mayReviewReport ||
       !c.reportAcceptancePolicy || !parent.reportAcceptancePolicy || !child.reportAcceptancePolicy || parent.parentId || parent.state!=='open')
      return deny('report_review_unavailable');
    try {
      this.assertAtomicWakeAuthority(child);
      if(!same(child.owner,this.endpoint(child.conversationId,child.owner.memberId)))return deny('report_unavailable');
    } catch(error) { if(!(error instanceof AppError))throw error; return deny('report_unavailable'); }
    const receipt=child.reportReceipts?.at(-1);
    if(!receipt || !child.report || child.report.invocationId!==receipt.report.invocationId) return deny('report_not_pending');
    if(receipt.reportRevision!==reportRevision) return deny('report_revision_stale');
    if(receipt.decision) return deny('report_already_decided');
    if(child.state!=='awaiting_acceptance') return deny('report_not_pending');
    if(parent.reportOutcomeReviewPolicy==='explicit-v1' &&
       (c.reportOutcomeReviewPolicy!=='explicit-v1' || child.reportOutcomeReviewPolicy!=='explicit-v1')) return deny('report_review_unavailable');
    if(child.projectReview) {
      try {
        this.checkProjectIdentity(child);
        if(!this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId).projectReview) throw safeToolDiagnostic('project_review_authority_changed');
      } catch(error) {
        if(!(error instanceof AppError))throw error;
        // Reading/accepting an already delivered historical conclusion does not
        // grant permission to perform further project work.
        return {allowedDecisions:['accept'],decisionUnavailableReasons:{supplement:'project_review_authority_changed',rework:'project_review_authority_changed'}};
      }
    }
    return {allowedDecisions:['accept','supplement','rework']};
  }
  private reviewReport(id: string, args: Record<string,unknown>) {
    const {o:parent,run} = this.boundRoot(id,args);
    const guided=this.store.contract(id).toolGuidancePolicy==='capability-v1' && parent.toolGuidancePolicy==='capability-v1';
    // Missing, foreign and unrelated child IDs have one public diagnostic.
    const candidate=guided ? this.raw(parent.conversationId).find(child=>child.id===args.childId && child.parentId===parent.id) : undefined;
    if(guided && !candidate)throw safeToolDiagnostic('report_unavailable');
    const child = candidate ?? this.row(parent.conversationId,value(args.childId,'子责任编号',100));
    const receipt = child.reportReceipts?.at(-1);
    if(guided) {
      const availability=this.reportReviewAvailability(id,parent,child,args.reportRevision);
      if(availability.unavailableReason)throw safeToolDiagnostic(availability.unavailableReason);
      const kind=args.decision;
      if((kind==='accept' || kind==='supplement' || kind==='rework') && !availability.allowedDecisions.includes(kind))
        throw safeToolDiagnostic(availability.decisionUnavailableReasons?.[kind] ?? 'report_review_unavailable');
    } else {
      if(parent.responsibilityReferencePolicy==='bound-v1' && child.responsibilityReferencePolicy!=='bound-v1')conflict(boundResponsibilityError);
      if (!this.store.contract(id).reportAcceptancePolicy || !parent.reportAcceptancePolicy || !child.reportAcceptancePolicy ||
        parent.parentId || parent.state !== 'open' || child.parentId !== parent.id || child.state !== 'awaiting_acceptance' ||
        !child.returnTo || !same(child.returnTo,parent.owner) || !receipt || receipt.decision ||
        receipt.reportRevision !== args.reportRevision || child.report?.invocationId !== receipt.report.invocationId)
        conflict('请在原委托中验收当前送达且尚未决定的报告版本。');
    }
    if(!receipt)throw safeToolDiagnostic('report_not_pending'); // already guarded; keep the invariant explicit.
    const kind = args.decision, reason = value(args.reason,'验收决定依据');
    if (kind !== 'accept' && kind !== 'supplement' && kind !== 'rework') conflict('请选择接受、退回补充或要求返工。');
    const explicitOutcomeReview = parent.reportOutcomeReviewPolicy === 'explicit-v1';
    const reviewedOutcome = args.reviewedOutcome;
    if (explicitOutcomeReview) {
      if (this.store.contract(id).reportOutcomeReviewPolicy !== 'explicit-v1' || child.reportOutcomeReviewPolicy !== 'explicit-v1')
        conflict('当前报告结论核对契约不完整，请核查原委托的冻结执行。');
      if (reviewedOutcome !== undefined && (typeof reviewedOutcome !== 'string' || !['passed','failed','blocked'].includes(reviewedOutcome)))
        conflict('reviewedOutcome 必须是 passed、failed 或 blocked，表示受验对象的结论。');
      if (kind === 'accept' && reviewedOutcome === undefined)
        conflict('接受报告时请显式填写 reviewedOutcome，判断受验对象是否符合约定；报告完整或执行成功不代表对象通过。');
      if (kind === 'accept' && reviewedOutcome !== receipt.report.outcome)
        conflict('reviewedOutcome 与当前报告 outcome 不一致。请沿同一 childId 选择 supplement，要求作者更正本报告版次的结论，再验收；不要改写旧报告。');
    }
    const assessment=this.verificationAssessment(id,child,args.verification);
    const verification=child.verification?this.verificationCall(()=>recordVerificationReview(child.verification!,receipt.report.verification!,
      {...assessment!,decision:kind,reason},{memberId:run.memberId,invocationId:id})):undefined;
    if(verification&&reviewedOutcome!==undefined&&reviewedOutcome!==verification.assessment.outcome)throw safeToolDiagnostic('verification_outcome_mismatch');
    receipt.decision = {...(verification&&{verification}),kind,reason,...(explicitOutcomeReview && reviewedOutcome !== undefined && {reviewedOutcome:reviewedOutcome as ObligationReport['outcome']}),invocationId:run.id,decidedAt:now()};
    if (kind === 'accept') {
      child.state = 'delivered';
      this.save(child,'report_accepted');
      this.save(parent,'report_decided',child.id);
      return child;
    }
    const scope = child.projectReview ? this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId).projectReview : undefined;
    if (child.projectReview) {
      this.checkProjectIdentity(child);
      if (!scope) conflict('缺少原项目评审授权。');
    }
    this.wake(child,'请根据原验收方的要求' + (kind === 'supplement' ? '补充报告' : '返工') +
      '。受验版本：' + child.version + '。要求：' + reason,id,scope);
    child.reportSourceId = child.currentSourceId;
    child.state = 'open'; child.reminderCount = 0; delete child.report; delete child.reason;
    parent.state = 'delegated';
    this.save(child,'report_revision_requested');
    this.save(parent,'waiting_for_child',child.id);
    return child;
  }

  /** A retry can only point at the original, public, still-readable material. */
  private reviewMaterial(id:string,parent:Obligation,child:Obligation,callId?:string) {
    const c=this.store.contract(id);
    if(!supportsReportRetry(c)||child.projectReview||child.parentId!==parent.id||!child.returnTo||
       !same(parent.owner,child.returnTo)||this.latestChild(parent)?.id!==child.id)return;
    try {
      this.assertAtomicWakeAuthority(child);
      const original=this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId);
      if(!child.reviewOrigin||original.progressPolicy!=='adaptive-v1'||original.kind!=='a2a'||original.content!==child.goal||
         original.projectReview||original.projectWork||original.parentInvocationId!==child.originInvocationId||
         original.authorMemberId!==parent.owner.memberId||original.requestedTargets.length!==1||
         original.requestedTargets[0]!==child.owner.memberId||!child.version||
         !same(child.owner,this.endpoint(child.conversationId,child.owner.memberId)))return;
      const author=this.store.contract(child.originInvocationId);
      if(author.progressPolicy!=='adaptive-v1'||author.roomMember?.id!==parent.owner.instanceId||
         author.roomMember.generation!==parent.owner.generation)return;
      const basis=child.versionBasis;
      if(basis?.kind==='request'&&(basis.sourceId!==original.id||basis.revision!==original.revision||
          basis.digest!==this.store.sourceDigest(original)))return;
      if(basis?.kind!=='request'&&basis?.kind!=='member')return;
      const material={originalRequest:original.content,acceptance:child.acceptance,reviewer:child.owner.memberId,retryAvailable:false};
      if(child.state!=='blocked'||child.report||child.reportReceipts?.length||child.reportSubmissions?.length||
         !['blocked','open'].includes(parent.state)||parent.parentId||parent.delivery||parent.activeGroupId||
         parent.externalOperation||parent.decisionRoundId||parent.wait&&!parent.wait.firedAt||
         this.store.responsibilityActions.unresolvedFor(parent,{...(callId&&{excludeAttempt:{invocationId:id,callId}})}).length)
        return material;
      this.requireReleased(child);
      const prior=this.store.db.prepare('SELECT response_id FROM cc_deliveries WHERE source_id=? AND member_id=? AND status=\'consumed\'')
        .get(child.currentSourceId,child.owner.memberId);
      if(typeof prior?.response_id!=='string')return material;
      const run=this.store.invocation(this.store.response(prior.response_id).invocationId),contract=this.store.contract(run.id);
      const source=this.store.artifacts.get<SourceWork>('cc_sources',child.currentSourceId);
      if(!terminal.has(run.status)||run.cancelRevision||run.status==='cancelled'||run.recoveryState==='pending'||run.teardown!=='confirmed'||
         run.conversationId!==child.conversationId||run.memberId!==child.owner.memberId||run.responseId!==prior.response_id||
         run.executionClose&&run.executionClose.phase!=='released'||contract.primarySourceId!==source.id||
         contract.progressPolicy!=='adaptive-v1'||source.progressPolicy!=='adaptive-v1'||
         contract.sourceRevision!==source.revision||contract.sourceDigest!==this.store.sourceDigest(source)||
         run.roomMember?.id!==child.owner.instanceId||run.roomMember.generation!==child.owner.generation)return material;
      if(child.verificationMaterials){
        const materials=new VerificationMaterials(this.store);
        for(const member of [child.owner,parent.owner])materials.validate(child.verificationMaterials,child.conversationId,member.memberId);
      }
      return {...material,retryAvailable:true};
    }catch(error){if(!(error instanceof AppError))throw error;return;}
  }

  private retryReport(id:string,args:Record<string,unknown>,callId:string) {
    const {o:parent}=this.boundRoot(id,args),child=this.latestChild(parent);
    if(!child||child.id!==args.childId||!this.reviewMaterial(id,parent,child,callId)?.retryAvailable)
      throw safeToolDiagnostic('report_retry_unavailable');
    const reason=value(args.reason,'重试说明'),previousSourceId=child.currentSourceId;
    // wake() includes the immutable child.goal verbatim. The reason is not a
    // replacement for the material or the acceptance criteria.
    this.wake(child,'原稿评审重试。受验版本：'+child.version+'。原验收条件：'+child.acceptance+
      '。重试说明：'+reason+'。请核对已有结果，勿重复未知操作。用 obligation_list 查看可复用草稿。',id);
    (child.reportRetries??=[]).push({previousSourceId,sourceId:child.currentSourceId,requesterInvocationId:id,reason,startedAt:now()});
    child.reportSourceId=child.currentSourceId;child.state='open';delete child.reason;delete child.blockedReturnSourceId;
    parent.state='delegated';delete parent.reason;delete parent.blockedReturnSourceId;
    this.save(child,'report_retry_requested');this.save(parent,'waiting_for_child',child.id);
    return {obligation:child,childId:child.id,sourceId:child.currentSourceId,version:child.version,state:'queued',
      instruction:'已沿原委托和原受验版本排队。请结束本轮，等待原报告者回报。'};
  }

  private reportContinuationAvailability(id:string,parent:Obligation,child:Obligation|undefined,reportRevision:unknown):ReportContinuationAvailability {
    const remaining=Math.max(0,4-(parent.reportContinuationCount ?? 0));
    const deny=(unavailableReason:SafeToolDiagnosticCode):ReportContinuationAvailability=>({allowed:false,remaining,unavailableReason});
    const c=this.store.contract(id);
    try {
      if(this.boundRoot(id,{obligationId:parent.id}).o.id!==parent.id || !supportsReportContinuation(c) ||
         !deriveToolCapabilities({...c,memberContextMode:runtimeMemberContextMode(c.memberContext)}).mayContinueReport ||
         parent.reportContinuationPolicy!=='same-child-v1' || parent.toolGuidancePolicy!=='capability-v1' ||
         parent.parentId || parent.state!=='open' || !child || child.parentId!==parent.id || child.conversationId!==parent.conversationId ||
         child.reportContinuationPolicy!=='same-child-v1' || child.toolGuidancePolicy!=='capability-v1' ||
         !child.returnTo || !same(child.returnTo,parent.owner) || this.latestChild(parent)?.id!==child.id)
        return deny('report_continuation_unavailable');
      this.assertAtomicWakeAuthority(parent);this.assertAtomicWakeAuthority(child);
      if(!same(child.owner,this.endpoint(child.conversationId,child.owner.memberId)))return deny('report_continuation_unavailable');
      for(const o of [parent,child]) {
        if(o.followupPolicy!=='atomic-followup-v1' || o.reportAcceptancePolicy!=='owner-review-v1' ||
           o.reportOutcomeReviewPolicy!=='explicit-v1' || o.responsibilityReferencePolicy!=='bound-v1')return deny('report_continuation_unavailable');
        for(const sourceId of new Set([o.originSourceId,o.currentSourceId])){
          const source=this.store.artifacts.get<SourceWork>('cc_sources',sourceId);
          if(source.reportContinuationPolicy!=='same-child-v1' || source.toolGuidancePolicy!=='capability-v1')return deny('report_continuation_unavailable');
        }
      }
    } catch(error) {if(!(error instanceof AppError))throw error;return deny('report_continuation_unavailable');}
    const receipt=child.reportReceipts?.at(-1);
    if(!receipt || !child.report || child.report.invocationId!==receipt.report.invocationId ||
       receipt.reportRevision!==reportRevision)return deny('report_revision_stale');
    if(child.state!=='delivered' || receipt.decision?.kind!=='accept')return deny('report_continuation_not_accepted');
    if(!remaining)return deny('report_continuation_limit');
    if(parent.delivery || parent.activeGroupId || (parent.wait && !parent.wait.firedAt) ||
       this.raw(parent.conversationId).some(other=>other.parentId===parent.id && other.id!==child.id && !ended(other) && other.state!=='blocked'))
      return deny('report_continuation_conflict');
    if(parent.decisionRoundId){
      const row=this.store.db.prepare('SELECT value FROM cc_opinion_rounds WHERE id=? AND conversation_id=?').get(parent.decisionRoundId,parent.conversationId) as {value:string}|undefined;
      if(!row || ['collecting','ready'].includes((JSON.parse(row.value) as OpinionRound).state))return deny('report_continuation_conflict');
    }
    try {
      this.requireReleased(child);
      const reportRun=this.store.invocation(receipt.report.invocationId),reportContract=this.store.contract(reportRun.id);
      const reportSource=this.store.artifacts.get<SourceWork>('cc_sources',child.reportSourceId ?? child.originSourceId);
      const firstContract=this.store.contract(child.reportReceipts![0]!.report.invocationId);
      const originSource=this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId);
      if(reportRun.status!=='succeeded' || reportRun.teardown!=='confirmed' || reportRun.acceptance!=='accepted' ||
         reportContract.primarySourceId!==(child.reportSourceId ?? child.originSourceId) ||
         reportContract.reportContinuationPolicy!=='same-child-v1' || reportRun.roomMember?.id!==child.owner.instanceId ||
         reportRun.roomMember.generation!==child.owner.generation || reportContract.sourceRevision!==reportSource.revision ||
         reportContract.sourceDigest!==this.store.sourceDigest(reportSource) || firstContract.primarySourceId!==originSource.id ||
         firstContract.sourceRevision!==originSource.revision || firstContract.sourceDigest!==this.store.sourceDigest(originSource) ||
         firstContract.reportContinuationPolicy!=='same-child-v1' ||
         canonical(reportContract.projectReview)!==canonical(reportSource.projectReview) ||
         canonical(firstContract.projectReview)!==canonical(originSource.projectReview))return deny('report_continuation_unavailable');
      if(child.projectReview){
        this.checkProjectIdentity(child);
        if(!this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId).projectReview)return deny('project_review_authority_changed');
      }
    } catch(error){if(!(error instanceof AppError))throw error;return deny(child.projectReview?'project_review_authority_changed':'report_continuation_conflict');}
    return {allowed:true,remaining,...(child.projectReview && {projectSnapshotCheckRequired:true})};
  }

  private prepareReportContinuation(id:string,args:Record<string,unknown>) {
    const {o:parent}=this.boundRoot(id,args);
    const child=this.raw(parent.conversationId).find(o=>o.id===args.childId && o.parentId===parent.id);
    const availability=this.reportContinuationAvailability(id,parent,child,args.reportRevision);
    if(!availability.allowed)throw safeToolDiagnostic(availability.unavailableReason ?? 'report_continuation_unavailable');
    if(!child)throw safeToolDiagnostic('report_continuation_unavailable');
    const scope=child.projectReview?this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId).projectReview:undefined;
    const sources=[...new Set([parent.originSourceId,parent.currentSourceId,child.originSourceId,child.currentSourceId])].map(sourceId=>{
      const source=this.store.artifacts.get<SourceWork>('cc_sources',sourceId);
      return {id:source.id,revision:source.revision,digest:this.store.sourceDigest(source)};
    });
    const fingerprint=canonical({parentId:parent.id,parentRevision:parent.revision,childId:child.id,childRevision:child.revision,
      version:child.version,reportRevision:args.reportRevision,owner:parent.owner,reporter:child.owner,scope,sources});
    return {parent,child,scope,fingerprint};
  }

  /** Async file preflight never holds the SQLite transaction or changes domain state. */
  async continueReport(id:string,args:Record<string,unknown>,callId:string,signal?:AbortSignal) {
    this.actor(id);this.store.visibility.assertTool(id,'obligation_continue_report');
    if(!supportsReportContinuation(this.store.contract(id)))throw safeToolDiagnostic('report_continuation_unavailable');
    if(Object.keys(args).some(key=>!['obligationId','childId','reportRevision','reason'].includes(key)))
      throw new AppError(400,'报告续办只接受当前主责任、子责任、报告版次和补充要求。');
    const reason=value(args.reason,'续办要求'),key='obligation-tool:'+id+':'+value(callId,'调用编号',160),input={name:'obligation_continue_report',args};
    const prior=()=>this.store.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get(key);
    const replay=()=>this.port.command(key,input,()=>{throw new AppError(409,'原续办回执已变化。');}).result;
    const initial=this.port.tx(()=>prior()?{replayed:true as const,result:replay()}:{replayed:false as const,...this.prepareReportContinuation(id,args)});
    if(initial.replayed)return initial.result;
    signal?.throwIfAborted();
    if(initial.child.projectReview){
      try{await this.currentVersion(initial.child,signal);}
      catch(error){signal?.throwIfAborted();if(!(error instanceof AppError))throw error;throw safeToolDiagnostic('report_continuation_snapshot_changed');}
    }
    signal?.throwIfAborted();
    return this.port.tx(()=>this.port.command(key,input,()=>{
      signal?.throwIfAborted();
      const current=this.prepareReportContinuation(id,args);
      if(current.fingerprint!==initial.fingerprint)throw safeToolDiagnostic('report_continuation_changed');
      const {parent,child,scope}=current,previousSourceId=child.currentSourceId,round=(child.reportRound ?? 1)+1;
      this.wake(child,'原报告第 '+args.reportRevision+' 版已接受；本次是同一受验版本的第 '+round+' 轮补充，不改写旧报告或决定。受验版本：'+child.version+'。补充要求：'+reason,id,scope);
      (child.reportContinuations ??= []).push({round,fromReportRevision:args.reportRevision as number,sourceId:child.currentSourceId,
        previousSourceId,requesterInvocationId:id,reason,startedAt:now()});
      child.reportRound=round;child.reportSourceId=child.currentSourceId;child.state='open';
      delete child.report;delete child.reason;delete child.blockedReturnSourceId;
      parent.reportContinuationCount=(parent.reportContinuationCount ?? 0)+1;parent.state='delegated';delete parent.reason;
      this.save(child,'report_continued');this.save(parent,'waiting_for_child',child.id);
      return {obligation:child,obligationId:parent.id,childId:child.id,sourceId:child.currentSourceId,round,
        continuedFromReportRevision:args.reportRevision,remaining:4-parent.reportContinuationCount,state:'queued',
        instruction:'已沿原子委托登记新一轮补充，旧报告与验收决定保留。请结束本轮，等待原报告者回报。'};
    }).result);
  }

  private deliver(id: string, args: Record<string,unknown>) {
    const {o} = this.boundRoot(id,args);
    if (o.parentId || o.state !== 'open') conflict('当前责任尚不具备最终交付条件。');
    if(o.externalOperation && (o.externalOperation.stage!=='recorded' || !o.externalOperation.receipt ||
      !value(args.summary,'最终交付').includes(o.externalOperation.receipt))) conflict('交付需要核实的外部回执，并在摘要中列出回执编号。');
    const c = this.store.contract(id);
    this.assertRoomPublication(id,o);
    if(args.missingEvidence!==undefined) {
      if(!c.itemEvidenceField || args.summary!==undefined || args.publication!==undefined)
        conflict('缺证报告只适用于逐项证据表，请单独说明具体缺少的依据。');
      return this.block(o,'交付缺少依据：'+value(args.missingEvidence,'缺证说明',1000));
    }
    if(c.itemEvidenceField){
      if(args.publication!==undefined && args.publication!=='exact')conflict('证据表需按用户约定的 JSON 正文交付。');
      checkItemEvidence(this.publicText(args.summary),c.itemEvidenceField,this.itemMaterials(id,c.itemEvidenceField,o),c.itemNames);
    }
    const last = this.raw(o.conversationId).filter(x => x.parentId === o.id).at(-1);
    if (last && (last.state !== 'delivered' || (!last.reportAcceptancePolicy || last.projectReview || last.requiredOutcome) && last.report?.outcome !== 'passed')) {
      if(c.toolGuidancePolicy==='capability-v1' && o.toolGuidancePolicy==='capability-v1')throw safeToolDiagnostic('report_subject_not_passed');
      conflict('子委托未通过，不能完成最终交付。');
    }
    if(last?.verification){
      const result=this.verificationCall(()=>evaluateVerificationGates(last.verification,last.report?.verification,last.reportReceipts?.at(-1)?.decision?.verification,
        last.projectReview?{mode:'project',requiredOutcome:last.requiredOutcome,project:{mapping:'unmapped'}}:{mode:'ordinary',requiredOutcome:last.requiredOutcome}));
      if(result.status!=='pass')throw safeToolDiagnostic('verification_delivery_blocked');
    }
    const turn=this.store.contract(o.originInvocationId).roomRuleTurn;
    if(!o.parentId && turn?.kind==='host' && turn.openingPolicy==='receipt-v1' &&
       !this.store.roomRules.ownsPublicRoot(o.id,o.conversationId,o.owner.memberId,o.owner.instanceId))
      conflict('本局尚未开局，请先用 game_open 登记原委托对应的游戏。');
    this.store.roomRules.assertDelivery(o.id,o.conversationId,args.summary);
    this.opinions.assertDelivery(o);
    const packageEdition = this.store.versionPackages.deliveryProof(o.id);
    if(args.publication!==undefined && ((!['exact','reply'].includes(String(args.publication))) || c.finalTextPolicy!=='registered-v1'))
      conflict('本次冻结的执行契约不支持指定交付正文。');
    const exact=c.finalTextPolicy==='registered-v1' && (args.publication==='exact' ||
      (args.publication===undefined && (!packageEdition || !!c.itemEvidenceField)));
    const finalReplyMarker = !exact && packageEdition && c.coordinationPolicy && c.packageReplyReceipt
      ? '[delivery:' + randomUUID() + ']' : undefined;
    o.delivery = {invocationId:id,summary:exact ? this.publicText(args.summary) : value(args.summary,'最终交付'),...(exact && {publication:'exact' as const}),...(packageEdition && {packageEdition}),...(finalReplyMarker && {finalReplyMarker})}; o.state = 'delivery_pending';
    return this.save(o,'delivery_submitted');
  }
  private publicText(input:unknown) {
    if(typeof input!=='string' || !input.trim() || input.length>20000) throw new AppError(400,'交付正文需在 1–20000 个字符内。');
    return input; // Whitespace is significant in directly usable deliverables.
  }
  private wait(id: string, args: Record<string,unknown>) {
    const {o} = this.authorize(id,args.obligationId);
    if (o.parentId || o.state !== 'open') conflict('请在开放的主责任上登记等待。');
    const turn=this.store.contract(o.originInvocationId).roomRuleTurn;
    if(turn?.kind==='host' && turn.openingPolicy==='receipt-v1' &&
       !this.store.cooperation.groups(o.conversationId).some(g=>g.contract?.obligationId===o.id))
      conflict('首轮玩家邀请尚未登记，请用规则工具开局并发送首轮征询。');
    const explicitWait = supportsExplicitWait(this.store.contract(id));
    let plan: ObligationWaitPlan | undefined;
    if (explicitWait) {
      const input = args.plan;
      if (!input || typeof input !== 'object' || Array.isArray(input)) conflict('等待须填写 plan，分别说明当前进展、接回后工作和期限依据。');
      const data = input as Record<string,unknown>;
      if (Object.keys(data).some(k=>!['currentStatus','resumeAction','deadlineBasis','deadlineReason'].includes(k)) ||
          !['currentStatus','resumeAction','deadlineReason'].every(k=>typeof data[k]==='string' && (data[k] as string).trim().length>0 && (data[k] as string).length<=2000) ||
          (data.deadlineBasis !== 'user_deadline' && data.deadlineBasis !== 'member_checkpoint'))
        conflict('plan 必须包含 currentStatus、resumeAction、deadlineBasis 和 deadlineReason；期限性质只能是 user_deadline 或 member_checkpoint，三个说明均需在 1–2000 字内。');
      plan = {currentStatus:(data.currentStatus as string).trim(),resumeAction:(data.resumeAction as string).trim(),deadlineBasis:data.deadlineBasis as ObligationWaitPlan['deadlineBasis'],deadlineReason:(data.deadlineReason as string).trim()};
    }
    const deadline = value(args.deadline,'截止时间',64), condition = value(args.condition,'等待条件');
    const durable = this.store.contract(id).continuationPolicy === 'durable-v1';
    const kind = args.kind === undefined && durable ? 'event' : args.kind;
    if (kind !== undefined && (!durable || (kind !== 'event' && kind !== 'timer'))) conflict('本轮不支持这种等待方式。');
    if (condition.startsWith('package:') && (kind!=='event' || condition!=='package:'+o.id || !this.store.versionPackages.hasPackage(o.id) || this.store.contract(id).coordinationPolicy!=='decision-material-v1'))
      conflict('请选择本主委托下的资料包并等待其实际版本。');
    if (kind === 'timer' && condition.startsWith('ci:')) conflict('CI 结果必须来自真实的运行记录。');
    if (referencesCi(condition) && !ciTargets(this.store,id).some(target => target.condition === condition)) conflict('请从 obligation_list 的 ciTargets 选择当前 PR 和准确提交，将 condition 原值单独填入等待条件。');
    if (!Number.isFinite(Date.parse(deadline)) || Date.parse(deadline) <= this.clock()) conflict('请指定未来的有效截止时间。');
    if (kind && (o.waitCount ?? 0) >= 16) return this.block(o,'已连续登记 16 次等待，请负责人核对进展。');
    if (kind) o.waitCount = (o.waitCount ?? 0) + 1;
    o.wait = {...(plan && {plan}),...(this.store.contract(id).followupPolicy && {followupPolicy:this.store.contract(id).followupPolicy,sourceId:o.currentSourceId}),id:randomUUID(), condition, deadline:new Date(deadline).toISOString(),
      ...(kind && {kind, returnTo:{...o.owner}, ownerRevision:o.ownerRevision})};
    o.state = 'waiting';
    return this.save(o,'waiting');
  }
  tool(id: string, name: string, args: Record<string,unknown>, callId: string) {
    this.actor(id);
    this.store.responsibilityActions.assertCanAdvance(id,name,callId);
    const keys:Record<string,string[]> = {obligation_list:[],obligation_open:['goal','acceptance'],obligation_handoff:['obligationId','targetMemberId','reason'],obligation_report:['obligationId','version','outcome','summary','evidenceId'],obligation_review_report:['obligationId','childId','reportRevision','decision','reason'],obligation_deliver:['obligationId','summary','publication'],obligation_wait:['obligationId','condition','deadline','kind']};
    const atomic = this.store.contract(id).followupPolicy === 'atomic-followup-v1';
    if (atomic) keys.obligation_wait!.push('goal');
    if(supportsFullReport(this.store.contract(id)))keys.obligation_report!.push('content','findings','draftOperationId');
    if(supportsReportRetry(this.store.contract(id)))keys.obligation_retry_report=['childId','reason'];
    if(this.store.contract(id).verificationPolicy==='verification-v1'){keys.obligation_report!.push('verification');keys.obligation_review_report!.push('verification');}
    if (atomic && supportsExplicitWait(this.store.contract(id))) keys.obligation_wait!.push('plan');
    if (atomic && this.store.contract(id).reportOutcomeReviewPolicy === 'explicit-v1') keys.obligation_review_report!.push('reviewedOutcome');
    if(name==='obligation_deliver' && this.store.contract(id).itemEvidenceField)keys.obligation_deliver!.push('missingEvidence');
    if (!keys[name] || Object.keys(args).some(k => !keys[name]!.includes(k))) throw new AppError(400,'责任工具参数无效；身份与执行只能由平台提供。');
    if (name === 'obligation_list') {
      const obligations = this.context(id).map(o=>{
        if(!o.parentId||!supportsFullReport(this.store.contract(id)))return o;
        const reportDraft=this.store.responsibilityActions.reportDraft(o);
        if(!reportDraft)return o;
        this.assertAtomicWakeAuthority(o);
        this.validateInvocation(id);
        return {...o,reportDraft};
      });
      const contract=this.store.contract(id), guided=contract.toolGuidancePolicy==='capability-v1';
      const receipts = obligations.filter(o => !o.parentId).flatMap(o => this.raw(o.conversationId)
        .filter(child => child.parentId === o.id && child.report && (child.reportAcceptancePolicy
          ? child.reportReceipts?.at(-1)?.report.invocationId === child.report.invocationId
          : ended(child) || child.state === 'blocked'))
        .map(child => ({obligationId:o.id,childId:child.id,version:child.version,state:child.state,report:child.report,...(child.verification&&{verification:child.verification}),
          ...(child.reportReceipts?.length && {reportRevision:child.reportReceipts.at(-1)!.reportRevision, decision:child.reportReceipts.at(-1)!.decision}),
          ...(guided && o.toolGuidancePolicy==='capability-v1' && child.toolGuidancePolicy==='capability-v1' && {
            projectReview:!!child.projectReview,decisionLocked:!!child.reportReceipts?.at(-1)?.decision,
            ...this.reportReviewAvailability(id,o,child,child.reportReceipts?.at(-1)?.reportRevision)
          }),
          ...(contract.reportContinuationPolicy==='same-child-v1' && o.reportContinuationPolicy==='same-child-v1' && child.reportContinuationPolicy==='same-child-v1' && {
            continuation:this.reportContinuationAvailability(id,o,child,child.reportReceipts?.at(-1)?.reportRevision)
          })})));
      const capabilities=guided ? {capabilities:{...deriveToolCapabilities({...contract,member:contract.memberSnapshot,
        memberContextMode:runtimeMemberContextMode(contract.memberContext)}),projectionOnly:true,authorityRecheckedOnCall:true}} : {};
      const verificationMaterials=contract.verificationPolicy==='verification-v1'?{verificationMaterials:new VerificationMaterials(this.store).catalog(id)}:{};
      const operationDetails = contract.actionCustodyPolicy==='exact-action-v1' ? {operationRecords:this.store.responsibilityActions.listForInvocation(id)} : {};
      const actionDetails = atomic ? {actions: obligations.filter(o => !o.parentId).flatMap(o => {
        const actions: Record<string,unknown>[] = this.raw(o.conversationId).filter(child => child.parentId === o.id && child.followupPolicy === 'atomic-followup-v1')
          .map(child => ({actionId:child.originSourceId,sourceId:child.originSourceId,obligationId:o.id,childId:child.id,
            obligationState:child.state,version:child.version,versionBasis:child.versionBasis,
            ...this.reviewMaterial(id,o,child)}));
        if (o.wait?.followupPolicy === 'atomic-followup-v1') actions.push({actionId:o.wait.id,waitId:o.wait.id,
          sourceId:o.wait.sourceId,obligationId:o.id,obligationState:o.state,condition:o.wait.condition,deadline:o.wait.deadline,...(o.wait.plan && {plan:o.wait.plan}),
          ...(o.wait.firedAt && {firedAt:o.wait.firedAt}), ...(o.wait.resolution && {resolution:o.wait.resolution})});
        return actions;
      })} : {};
      if(receipts.length && this.store.contract(id).deliveryEvidencePolicy==='source-grounded-v1') return {
        obligations,receipts,...actionDetails,...operationDetails,...capabilities,...verificationMaterials,
        reportGuidance:'按 version 核对回报对应哪一版。authority 为 member 时，summary 是署名成员对该版本的回报；需要以原件为依据的结论，还要核对你实际可读的材料。authority 为 project_test 时，平台核验了该版本约定检查的回执，适用范围限于实际检查。'
      };
      return {obligations,receipts,...actionDetails,...operationDetails,...capabilities,...verificationMaterials};
    }
    const key = value(callId,'调用编号',160);
    return this.port.tx(() => this.port.command('obligation-tool:' + id + ':' + key,{name,args},() => {
      if (name === 'obligation_retry_report') return this.retryReport(id,args,key);
      if (name === 'obligation_handoff') {
        if (this.store.contract(id).handoffPolicy !== 'consent-v2') throw new AppError(403,'本轮冻结的工具契约不支持按委托交班。');
        const {o} = this.authorize(id,args.obligationId);
        if (o.parentId || !o.taskId || o.state !== 'open') conflict('仅开放的主委托可发起整项交班。');
        const t = this.store.tasks.getTask(o.taskId);
        const {handoff} = this.store.tasks.handoff(t.id,{requestId:randomUUID(),expectedRevision:t.revision,expectedOwnerRevision:o.ownerRevision!,
          targetMemberId:value(args.targetMemberId,'候选成员',100),reason:value(args.reason,'交班说明')},id,callId);
        if (handoff.offer?.obligationId !== o.id) conflict('交班邀请未与原委托绑定。');
        return {obligation:o,handoff};
      }
      let obligation: Obligation;
      switch (name) {
        case 'obligation_open': obligation = this.open(id,args,key); break;
        case 'obligation_report': obligation = this.report(id,args); break;
        case 'obligation_review_report': obligation = this.reviewReport(id,args); break;
        case 'obligation_deliver': obligation = this.deliver(id,args); break;
        case 'obligation_wait': {
          const root = atomic ? this.atomicRoot(id,args,key) : undefined;
          obligation = this.wait(id,root ? {...args,obligationId:root.id} : args);
          break;
        }
        default: throw new AppError(400,'未知责任工具。');
      }
      if(name==='obligation_deliver' && args.missingEvidence!==undefined) return {obligation,needsEvidence:true,
        instruction:'已保留原委托和负责人。请在本轮说明缺证项并结束执行；用户可在原委托补充有编号的材料后复核。'};
      if(name==='obligation_deliver' && obligation.delivery?.publication==='exact') return {
        obligation, publication:'exact', instruction:'已登记你指定的最终公开正文。请结束本次执行；实际退出和验收条件满足后才会公开交付。'
      };
      if (name === 'obligation_deliver' && obligation.delivery?.finalReplyMarker) return {
        finalReplyMarker:obligation.delivery.finalReplyMarker,
        instruction:'把 finalReplyMarker 原样放在本轮最终公开答复的独立一行。平台将其展开为已登记的交付原文。可在其他行补充说明。',
        obligation,
      };
      if (atomic && name === 'obligation_wait') return {obligation,obligationId:obligation.id,state:obligation.state,
        ...(obligation.state === 'waiting' && obligation.wait && {actionId:obligation.wait.id,waitId:obligation.wait.id,sourceId:obligation.currentSourceId,
          ...(obligation.wait.plan && {instruction: '等待已登记，原目标尚未完成。请在答复中说明当前进展、你继续负责的工作和期限依据。' +
            (obligation.wait.kind==='timer' ? '平台将在约定时刻接回你。' : obligation.wait.condition.startsWith('ci:') ? '平台核对已绑定 CI 后接回你。' : obligation.wait.condition.startsWith('package:') ? '平台确认资料包版本后接回你。' : '普通事件不会自动监测文件；材料或结果变化后，用户可在原消息责任卡点“补充实际结果”通知你。') +
            '收到观察后仍须核对真实材料并执行 plan.resumeAction；到期只会接回核查，不表示条件达成。'})})};
      return {obligation};
    }).result);
  }

  private block(o: Obligation, reason: string) {
    if (o.state === 'blocked' && o.reason === reason || ended(o)) return o;
    o.state = 'blocked'; o.reason = reason; delete o.blockedReturnSourceId; return this.save(o,'blocked');
  }
  private wake(o: Obligation, content: string, parentInvocationId?:string, projectReview?:SourceWork['projectReview']) {
    this.assertAtomicWakeAuthority(o);
    const owner = this.endpoint(o.conversationId,o.owner.memberId);
    if (!same(o.owner,owner)) conflict('接回成员代次已变化。');
    const source = this.store.admitSource({conversationId:o.conversationId,kind:'job_result',requestedTargets:[owner.memberId], ...(projectReview && {projectReview}), coordinationOriginSourceId:o.originSourceId, ...(parentInvocationId && {parentInvocationId,authorMemberId:this.store.invocation(parentInvocationId).memberId}),
      content:'责任 ' + o.id + ' · ' + o.goal + '\n' + content + '\n请先查询本轮委托，再决定下一步。',depth:0});
    o.currentSourceId = source.id; o.wakeSourceId = source.id; this.link(source.id,o.id);
  }
  private waitWake(o: Obligation, content: string) {
    this.wake(o,content + (o.wait?.plan ? '\n原等待安排：' + JSON.stringify(o.wait.plan) + '\n观察信息仅用于恢复跟进。请核对最新事实和可读原件，再按 resumeAction 继续；原目标和验收条件保持不变，不凭通知认定审批或任务通过。' : ''));
  }
  private assertAtomicWakeAuthority(o: Obligation) {
    if (o.followupPolicy !== 'atomic-followup-v1') return;
    this.room(o.conversationId);
    for (const id of new Set([o.originSourceId,o.currentSourceId])) {
      const source = this.store.artifacts.get<SourceWork>('cc_sources',id);
      if (source.conversationId !== o.conversationId || source.withdrawnAt || source.visibility ||
          source.excerptRefs?.length || source.crossRef || source.actionRef || source.publicStatement)
        conflict('原委托或本轮接回来源已撤回或阅读范围变化，不能继续唤醒。');
      const delivery = this.store.db.prepare('SELECT status FROM cc_deliveries WHERE source_id=? AND member_id=?').get(id,o.owner.memberId);
      if (delivery?.status === 'withdrawn') conflict('原责任投递已撤回，不能自动恢复。');
    }
    const origin = this.store.artifacts.get<SourceWork>('cc_sources',o.originSourceId), contract = this.store.contract(o.originInvocationId);
    if(o.reviewOrigin && (origin.progressPolicy!=='adaptive-v1'||o.goal!==origin.content||
       o.reviewOrigin.sourceRevision!==origin.revision||o.reviewOrigin.sourceDigest!==this.store.sourceDigest(origin)))
      conflict('原稿或版本已变化，不能沿原委托继续。');
    if (contract.primarySourceId === origin.id &&
        (contract.sourceRevision !== origin.revision || contract.sourceDigest !== this.store.sourceDigest(origin)))
      conflict('原委托的版本已变化，不能沿旧责任唤醒。');
    if (o.parentId) {
      const parent = this.row(o.conversationId,o.parentId);
      if (parent.parentId || ended(parent)) conflict('上游原责任已结束，不能继续处理子委托。');
      this.assertAtomicWakeAuthority(parent);
    }
  }
  /** Recheck origin authority at admission, launch and every later tool/read boundary. */
  validateInvocation(id: string) {
    const c = this.store.contract(id);
    this.validateVerificationInput(id);
    if (c.followupPolicy !== 'atomic-followup-v1' || !c.primarySourceId) return;
    for (const o of this.forSource(c.primarySourceId)) this.assertAtomicWakeAuthority(o);
  }
  private restoreReportReturn(parent: Obligation) {
    if (parent.followupPolicy !== 'atomic-followup-v1' || parent.state !== 'open') return;
    const child = this.latestChild(parent), receipt = child?.reportReceipts?.at(-1);
    if (!child || child.state !== 'awaiting_acceptance' || !receipt || receipt.decision ||
        parent.currentSourceId !== receipt.returnSourceId || parent.wakeSourceId !== receipt.returnSourceId ||
        !receipt.returnDeliveryId || receipt.returnSourceRevision === undefined || !receipt.returnSourceDigest) return;
    const existing = this.store.db.prepare('SELECT id FROM cc_deliveries WHERE source_id=? AND member_id=?').get(receipt.returnSourceId,parent.owner.memberId);
    if (existing) return; // Pending, held and consumed entries all retain their original lifecycle.
    this.assertAtomicWakeAuthority(parent);
    this.assertAtomicWakeAuthority(child);
    if (!child.returnTo || !same(child.returnTo,parent.owner)) conflict('报告原验收人已经变化，不能补送。');
    const source = this.store.artifacts.get<SourceWork>('cc_sources',receipt.returnSourceId);
    if (source.kind !== 'job_result' || source.revision !== receipt.returnSourceRevision ||
        this.store.sourceDigest(source) !== receipt.returnSourceDigest || source.requestedTargets.length !== 1 ||
        source.requestedTargets[0] !== parent.owner.memberId ||
        !this.forSource(source.id).some(row => row.id === parent.id)) conflict('报告回程来源与原回执不符，不能补送。');
    if (this.store.db.prepare('SELECT 1 FROM cc_consumptions WHERE source_id=?').get(source.id) ||
        this.store.db.prepare("SELECT 1 FROM cc_contracts WHERE json_extract(value,'$.primarySourceId')=?").get(source.id))
      conflict('报告回程已有消费或执行记录，不能重新投递。');
    const roomMember = this.store.roomMembers.resolve(parent.conversationId,parent.owner.memberId);
    if (!roomMember?.active || roomMember.id !== parent.owner.instanceId || roomMember.generation !== parent.owner.generation)
      conflict('报告接回成员已失效，不能补送。');
    const delivery: Delivery = {id:receipt.returnDeliveryId,sourceId:source.id,memberId:parent.owner.memberId,roomMember,status:'pending',revision:1};
    this.store.db.prepare('INSERT INTO cc_deliveries VALUES(?,?,?,?,?,?)').run(delivery.id,source.id,delivery.memberId,null,delivery.status,JSON.stringify(delivery));
    this.port.event(parent.conversationId,'obligation.report_return_restored',{obligationId:parent.id,childId:child.id,
      reportRevision:receipt.reportRevision,sourceId:source.id,deliveryId:delivery.id});
  }
  waitForStatement(invocationId:string,slot:string){
    const source=this.store.visibility.primary(invocationId);
    const roots=this.forSource(source.id).filter(o=>!o.parentId && o.owner.memberId===this.store.invocation(invocationId).memberId);
    if(!roots.length)return;
    if(roots.length!==1)conflict('请在唯一的原委托中邀请成员。');
    const {o}=this.authorize(invocationId,roots[0]!.id);
    this.store.responsibilityActions.assertCanAdvance(invocationId,'obligation_wait');
    if(o.state!=='open' || o.delivery || o.activeGroupId)conflict('此委托已在等待或交付。');
    o.wait={id:randomUUID(),kind:'event',condition:'等待成员答复后继续原委托',returnTo:{...o.owner},
      ownerRevision:o.ownerRevision,deadline:new Date(this.clock()+30*60_000).toISOString()};
    o.state='waiting';
    this.store.db.prepare('INSERT INTO cc_statement_waits VALUES(?,?,?)').run(slot,o.id,o.wait.id);
    this.save(o,'waiting');
  }
  statementContinuation(inviter:string,writerSource:string):Obligation|false|undefined{
    const original=this.store.visibility.primary(inviter),run=this.store.invocation(inviter);
    const bound=this.store.db.prepare(`SELECT w.obligation_id,w.wait_id FROM cc_statement_waits w
      JOIN cc_statement_invitations i ON i.slot=w.slot WHERE i.source_id=?`).get(writerSource);
    if(!bound)return this.isBoundSource(original.id)?false:undefined;
    const o=this.row(original.conversationId,String(bound.obligation_id));
    if(o.state!=='waiting' || o.wait?.id!==bound.wait_id || o.currentSourceId!==original.id || o.owner.instanceId!==run.roomMember?.id ||
      !o.wait || Date.parse(o.wait.deadline)<=this.clock())return false;
    return o;
  }
  settleStatementWait(o:Obligation,source?:SourceWork){
    if(!source){this.block(o,'成员回报已结束，原委托待负责人复核。');return;}
    delete o.wait;o.state='open';o.currentSourceId=source.id;o.wakeSourceId=source.id;
    this.link(source.id,o.id);this.save(o,'statement_returned');
  }
  beginGroup(id: string, key: unknown, group: MentionGroup): NonNullable<MentionGroup['contract']> | string {
    if (this.store.contract(id).continuationPolicy !== 'durable-v1') conflict('此次执行尚未启用持续征询。');
    const {o} = this.authorize(id, key);
    this.store.responsibilityActions.assertCanAdvance(id,'obligation_wait');
    if (o.parentId || o.activeGroupId || !['open', 'blocked'].includes(o.state)) {
      conflict('仅当前负责的开放或待复核主委托可登记持续征询。');
    }
    const participants = group.ownerCandidate?.participants ?? group.targets.map(memberId => this.endpoint(o.conversationId, memberId));
    const groupLimit = this.store.roomRules.collection(o.id,o.conversationId,o.owner.memberId)?.maxCollections ?? 16;
    if ((o.groupCount ?? 0) >= groupLimit) {
      const reason = '此委托的 '+groupLimit+' 次持续征询额度已用尽；请依据已有结果交付或由用户复核。';
      this.block(o, reason);
      return reason;
    }
    o.activeGroupId = group.id;
    o.groupCount = (o.groupCount ?? 0) + 1;
    o.state = 'waiting';
    delete o.reason; delete o.wait; delete o.blockedReturnSourceId;
    this.save(o, 'collecting');
    return {version:2, obligationId:o.id, ownerRevision:o.ownerRevision!, returnTo:{...o.owner}, participants};
  }

  groupIssue(g: MentionGroup): string | undefined {
    const contract = g.contract!;
    const o = this.row(g.conversationId, contract.obligationId);
    if (o.activeGroupId !== g.id || o.state !== 'waiting') return '主委托已不再等待本次征询。';
    const task = o.taskId && this.store.tasks.getTask(o.taskId);
    if (task && (task.pendingHandoffId || task.ownerRevision !== contract.ownerRevision || task.ownerMemberId !== contract.returnTo.memberId || task.disposition || ['done','blocked'].includes(task.status))) return '主任务的交付权已变化。';
    try {
      if (!same(o.owner, contract.returnTo) || !same(contract.returnTo, this.endpoint(g.conversationId, o.owner.memberId))) return '接回成员已变化。';
      for (const participant of contract.participants) {
        if (!same(participant, this.endpoint(g.conversationId, participant.memberId))) return '参与成员已退房或重新加入。';
      }
    } catch (e) { if (!(e instanceof AppError)) throw e; return '会话或约定的成员已不可用。'; }
  }

  settleGroup(g: MentionGroup) {
    const contract = g.contract!;
    const o = this.row(g.conversationId, contract.obligationId);
    if (o.activeGroupId !== g.id || ended(o)) return;
    delete o.activeGroupId;
    if (g.state === 'cancelled' || g.state === 'lost') {
      const reason = g.reason ?? '持续征询已取消，等待负责人复核。';
      o.state = 'blocked'; o.reason = reason; delete o.blockedReturnSourceId;
      this.save(o, 'collection_blocked'); return;
    }
    const collected = (g.results ?? []).map(r =>
      '[' + r.memberId + ' · ' + (r.status === 'failed' ? '执行失败' : '已答复') + '] ' + r.content);
    const status = g.state === 'timeout'
      ? '本次征询已到期。缺少答复：' + g.missing!.join('、')
      : '参与成员均已回报。请结合各份答复判断下一步。';
    this.wake(o, ['持续征询 ' + g.id + ' · ' + g.question, status, ...collected].join('\n'));
    contract.wakeSourceId = o.currentSourceId;
    o.state = 'open'; o.reminderCount = 0;
    this.save(o, 'collection_returned');
  }
  private returnReport(child: Obligation) {
    const parent = this.row(child.conversationId,child.parentId!);
    if (ended(parent) || parent.state !== 'delegated') return;
    try {
      this.owner(parent);
      if (parent.taskId && this.store.tasks.getTask(parent.taskId).pendingHandoffId) return;
      const pass = child.state === 'delivered' && child.report?.outcome === 'passed';
      const summary = child.reportAcceptancePolicy ? child.reason : child.report?.summary ?? child.reason;
      const adaptive=!child.projectReview && this.store.contract(child.originInvocationId).progressPolicy==='adaptive-v1' &&
        this.store.artifacts.get<SourceWork>('cc_sources',child.originSourceId).progressPolicy==='adaptive-v1';
      if(adaptive && (!child.returnTo || !same(child.returnTo,parent.owner)))conflict('报告接回身份已变化。');
      this.wake(parent, '子委托 ' + child.id + '，版本 ' + child.version + '。' +
        (summary ?? '没有取得有效结论。') +
        (pass ? '\n独立核验通过，可决定向用户交付。' : adaptive && !child.report
          ? '\n尚未取得报告，不能据此判断受评对象。请查 obligation_list 核对原委托、未处置动作及原回执，结果未知时不要重放。明确未提交且可重试时，优先用 obligation_retry_report 沿原稿和固定版本重试，不要重写原稿。'
          : '\n核验未通过，请安排复验或说明阻塞。'));
      parent.state = pass ? 'open' : 'blocked'; parent.reason = pass ? undefined :
        adaptive&&!child.report ? '尚未收到评审报告。'+(summary??'请负责人核查。') : '子责任未通过，需要负责人处理。';
      parent.blockedReturnSourceId = pass ? undefined : parent.currentSourceId;
      this.save(parent,'result_returned',child.id);
    } catch (e) { if (!(e instanceof AppError)) throw e; this.block(parent,'约定的接回成员不可用。'); }
  }
  private latestChild(o: Obligation) { return this.raw(o.conversationId).filter(child => child.parentId === o.id).at(-1); }
  private checkProjectIdentity(child: Obligation) {
    const original = this.originalReview(child);
    if (!original) conflict('原项目核验执行缺失。');
    const {member} = this.actor(original.invocationId,false), c = this.store.contract(original.invocationId);
    if (!same(member,child.owner) || !c.projectReview || !c.workspaceGrant) conflict('原项目核验身份失效。');
    this.store.projectReviews.originalRequest(child.conversationId,c.projectReview);
    return this.store.projectReviews.requireGrant(child.conversationId,member.memberId,c.projectReview.grantRevision,c.workspaceGrant);
  }
  /** Use the VM runner's exact manifest algorithm without copying files or running project commands. */
  private async currentVersion(child: Obligation, signal?: AbortSignal) {
    const grant = this.checkProjectIdentity(child);
    const helper = fileURLToPath(new URL('../../scripts/runtime/project-review-test.py',import.meta.url));
    const script = [
      'import os,runpy,sys', 'p,root,dev,ino=sys.argv[1:]', 'fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)',
      's=os.fstat(fd)', 'if (s.st_dev,s.st_ino)!=(int(dev),int(ino)): raise SystemExit(2)',
      'print(runpy.run_path(p)["snapshot"](fd))'
    ].join('\n');
    let digest: string;
    try {
      const result = await promisify(execFile)('/usr/bin/python3',['-I','-c',script,helper,grant.path,String(grant.device),String(grant.inode)],
        {cwd:'/',env:{PATH:'/usr/bin:/bin'},timeout:15000,maxBuffer:2048,signal});
      digest = result.stdout.trim();
    } catch { signal?.throwIfAborted(); conflict('无法复核当前项目快照，尚未确认最终交付。'); }
    this.checkProjectIdentity(child);
    if (digest !== child.version) conflict('当前项目快照与已通过的版本不同，请复验当前版本。');
    return digest;
  }
  async verifyDelivery(id: string, signal?: AbortSignal) {
    const run = this.store.invocation(id);
    for (const o of this.raw(run.conversationId).filter(o => o.state === 'delivery_pending' && o.delivery?.invocationId === id)) {
      const child = this.latestChild(o);
      if (!child?.projectReview) continue;
      let version: string;
      try { version = await this.currentVersion(child,signal); }
      catch (e) {
        if (e instanceof AppError) this.port.tx(() => {
          const current = this.row(o.conversationId,o.id);
          if (current.state === 'delivery_pending' && current.revision === o.revision) this.block(current,e.message);
        });
        throw e;
      }
      this.authorize(id,o.id);
      this.store.recordEvidence(id,{kind:'tool',detail:{origin:'obligation_delivery',obligationId:o.id,childId:child.id,version,revision:o.revision,state:'verified'}});
    }
  }
  private reviewedFiles(child: Obligation) {
    const original = this.originalReview(child);
    if (!original) return false;
    const checked = this.proofs(original.invocationId).findLast(e => e.kind === 'tool' && e.detail.origin === 'project_review' && e.detail.state === 'checked');
    const files = checked?.detail.files as ProjectReviewCheck['files'] | undefined;
    return Array.isArray(files) && files.length > 0 && files.every(f => f.status === 'unchanged');
  }
  private finishTask(o: Obligation) {
    if (!o.taskId || !o.delivery?.messageId) conflict('主责任缺少关联任务或公开交付记录。');
    this.store.tasks.finishObligation(o.id,o.delivery.messageId);
  }
  /** Called after the response and its public message have been committed to the transaction. */
  onFinish(run: CollaborationInvocation) {
    const contract = this.store.contract(run.id);
    if (!contract.obligationPolicy || !contract.primarySourceId || !terminal.has(run.status)) return;
    this.port.tx(() => {
      for (const row of this.forSource(contract.primarySourceId!)) {
        if (ended(row) || row.currentSourceId !== contract.primarySourceId || row.owner.memberId !== run.memberId) continue;
        this.settle(row,run);
      }
    });
  }
  private checkPendingActions(o:Obligation) {
    const pending=this.store.responsibilityActions.unresolvedFor(o);
    const ids=pending.map(a=>a.id).sort();
    if(JSON.stringify(o.actionAttentionIds??[])!==JSON.stringify(ids)) {
      if(ids.length)o.actionAttentionIds=ids;else delete o.actionAttentionIds;
      this.save(o,'action_attention_updated');
    }
    return pending;
  }
  private failureMessage(o:Obligation,run:CollaborationInvocation) {
    const c=this.store.contract(run.id);
    if(c.progressPolicy!=='adaptive-v1'||c.visibility||c.memberContext?.mode==='private'||c.memberContext?.publicStatement||
       c.primarySourceId!==o.currentSourceId||run.conversationId!==o.conversationId||run.memberId!==o.owner.memberId||
       run.roomMember?.id!==o.owner.instanceId||run.roomMember.generation!==o.owner.generation)return;
    const source=this.store.artifacts.get<SourceWork>('cc_sources',o.currentSourceId);
    if(source.progressPolicy!=='adaptive-v1'||source.withdrawnAt||source.visibility||source.crossRef||source.actionRef||
       source.excerptRefs?.length||source.publicStatement||c.sourceDigest!==this.store.sourceDigest(source)||
       c.sourceRevision!==source.revision)return;
    return latestFailureMessage(this.store.failureEvidence(run.id));
  }
  private settle(o: Obligation, run: CollaborationInvocation) {
    if (run.status === 'cancelled' || (run.cancelRevision ?? 0) > 0) {
      this.block(o,'准确执行已取消；保留既有结果，等待负责人复核。');
      if (o.parentId) this.returnReport(o);
      return;
    }
    // A stored service interruption is not a business result. Keep the exact
    // report/source until inspection settles this invocation; never rerun it.
    if (o.followupPolicy === 'atomic-followup-v1' &&
        (run.teardown !== 'confirmed' || run.status === 'interrupted' && run.recoveryState === 'pending')) return;
    const pendingActions=this.checkPendingActions(o);
    if (o.state === 'delegated' || o.state === 'waiting' || o.state === 'awaiting_acceptance') return;
    if(pendingActions.length) {
      const failure=this.failureMessage(o,run) ?? pendingActions.flatMap(a=>a.attempts)
        .findLast(a=>a.invocationId===run.id&&a.errorDetail)?.errorDetail;
      this.block(o,(failure?failure+' ':'')+'仍有未核查或未处置的责任动作，请负责人逐项核对原回执；未自动重试。');
      if(o.parentId)this.returnReport(o);
      return;
    }
    if (o.state === 'blocked') return;
    try {
      this.owner(o);
      if (o.currentSourceId !== this.store.contract(run.id).primarySourceId) return;
      if (o.taskId && this.store.tasks.getTask(o.taskId).pendingHandoffId) return;
      // A terminal failure before acceptance carries no right to act. The platform
      // can still report a verified observation to this assignment's exact owner.
      if (o.parentId && run.status==='failed' && run.teardown==='confirmed' && run.acceptance!=='accepted') {
        const c=this.store.contract(run.id);
        if(c.roomMember?.active && c.roomMember.id===o.owner.instanceId && c.roomMember.generation===o.owner.generation &&
           c.roomMember.conversationId===o.conversationId && c.roomMember.memberId===run.memberId &&
           same(o.owner,this.endpoint(o.conversationId,run.memberId))) {
          const failure=this.failureMessage(o,run);
          if(failure)conflict((run.acceptance==='not_accepted'?'本次未被接受。':'尚未确认成员接受本次输入。')+failure);
        }
      }
      const {member} = this.actor(run.id,false);
      if (!same(member,o.owner) || !same(member,this.endpoint(o.conversationId,run.memberId))) conflict('责任接手人已失效。');
      if(o.externalOperation?.stage==='unknown' && run.teardown==='confirmed') {
        if(o.externalOperation.issuedBy===run.id && !o.externalOperation.checkedBy) {
          this.wake(o,'外部写入回执缺失，请用 obligation_external_lookup 查询原操作 '+o.externalOperation.id+'。');
          this.save(o,'external_query_due');
        } else this.block(o,'外部结果仍未知。请稍后查询原操作。');
        return;
      }
      if (run.status !== 'succeeded') conflict(this.store.contract(run.id).progressPolicy==='adaptive-v1'
        ? this.failureMessage(o,run)??'执行未成功，具体原因未知，请核查原执行和回执。'
        : run.error ?? '执行未成功，需要核查原执行。');
      if (run.teardown !== 'confirmed') return;
      if (o.report && o.report.invocationId === run.id) {
        if (o.projectReview && o.report.outcome === 'passed') {
          this.checkProjectIdentity(o);
          if (!this.reviewedFiles(o)) conflict('受验文件读取后已变化或缺少结束核对。');
        }
        if (o.reportAcceptancePolicy) {
          const parent = this.owner(this.row(o.conversationId,o.parentId!));
          if (parent.state !== 'delegated' || !o.returnTo || !same(o.returnTo,parent.owner) || this.latestChild(parent)?.id !== o.id)
            conflict('原验收人或对应子委托已变化，报告暂未送达。');
          const reportRevision = o.followupPolicy === 'atomic-followup-v1' && o.report.submissionRevision
            ? o.report.submissionRevision : (o.reportReceipts?.length ?? 0) + 1;
          this.wake(parent,'子委托 ' + o.id + ' 的第 ' + reportRevision + ' 版报告已送达。受验版本：' +
            o.version + '。结论：' + o.report.outcome + '。' + o.report.summary +
            ((o.report.content||o.report.findings) ? '\n请在 obligation_list.receipts 中读取本版报告全文、修改项与证据。' : '') +
            '。请用 obligation_review_report 登记接受、补充或返工，并给出依据。');
          parent.state = 'open'; parent.reminderCount = 0; delete parent.reason;
          const returnSource = this.store.artifacts.get<SourceWork>('cc_sources',parent.currentSourceId);
          const returnDelivery = this.store.db.prepare('SELECT id FROM cc_deliveries WHERE source_id=? AND member_id=?').get(returnSource.id,parent.owner.memberId)!;
          (o.reportReceipts ??= []).push({reportRevision, report:o.report, submittedAt:o.report.submittedAt ?? now(), deliveredAt:now(), returnSourceId:parent.currentSourceId,
            ...(o.followupPolicy === 'atomic-followup-v1' && {returnDeliveryId:String(returnDelivery.id),returnSourceRevision:returnSource.revision,returnSourceDigest:this.store.sourceDigest(returnSource)})});
          o.state = 'awaiting_acceptance'; this.save(o,'report_delivered');
          this.save(parent,'report_received',o.id);
          return;
        }
        o.state = o.report.outcome === 'passed' ? 'delivered' : 'blocked';
        if (o.state === 'blocked') o.reason = o.report.summary;
        this.save(o,'report_checked'); this.returnReport(o); return;
      }
      if (o.delivery?.invocationId === run.id) {
        this.assertRoomPublication(run.id,o);
        const raw = this.store.db.prepare('SELECT value FROM cc_messages WHERE response_id=? AND conversation_id=?').get(run.responseId,run.conversationId) as {value:string} | undefined;
        const message: ConversationMessage | undefined = raw && JSON.parse(raw.value);
        if (!message || message.author !== 'member' || message.memberId !== run.memberId || message.visibility || message.deletedAt ||
            message.excerptRefs?.length || message.importedOrigin || message.branchOrigin) conflict('公开回复未包含登记的交付内容。');
        const child = this.latestChild(o);
        if (child?.projectReview && !this.proofs(run.id).some(e => e.kind === 'tool' && e.detail.origin === 'obligation_delivery' &&
            e.detail.state === 'verified' && e.detail.obligationId === o.id && e.detail.revision === o.revision && e.detail.childId === child.id && e.detail.version === child.version)) conflict('缺少最终交付时的项目版本核对。');
        this.store.roomRules.assertDelivery(o.id,o.conversationId,o.delivery?.summary);
        this.opinions.assertDelivery(o);
        this.store.versionPackages.assertDelivery(o.id,o.delivery.packageEdition);
        const {itemEvidenceField:field,itemNames}=this.store.contract(run.id);
        if(field)checkItemEvidence(o.delivery.summary,field,this.itemMaterials(run.id,field,o),itemNames);
        const marker = o.delivery.finalReplyMarker;
        const content = o.delivery.publication==='exact' && this.store.contract(run.id).finalTextPolicy==='registered-v1'
          ? o.delivery.summary : marker && o.delivery.packageEdition && this.store.contract(run.id).packageReplyReceipt
          ? expandDeliveryReply(message.content,marker,o.delivery.summary) : message.content;
        if (!content.includes(o.delivery.summary)) conflict('公开回复未包含登记的交付内容。');
        if (content !== message.content) this.store.recordDeliveryReply(message,content,o.delivery.publication==='exact');
        o.delivery.messageId = message.id;
        if (o.acceptBy === 'delivery') this.finishTask(o);
        o.state = o.acceptBy === 'user' ? 'awaiting_acceptance' : 'delivered';
        this.save(o,'delivery_recorded'); return;
      }
      if(this.opinions.deferReminder(o)) {
        o.state='waiting';this.save(o,'opinion_quorum_lost');return;
      }
      if(o.decisionRoundId && (o.currentSourceId!==this.store.contract(run.id).primarySourceId || o.state!=='open'))return;
      if (o.reminderCount >= 1) conflict(this.exhaustedReminder);
      const priorId=o.currentSourceId;
      this.wake(o,'上一执行已释放，请补交原回执或说明阻塞。只需核对现有结果，无需重做已执行操作。');
      this.opinions.recordReminder(o,priorId);
      o.reminderCount++; this.save(o,'reminded');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      this.block(o,error.message);
      if (o.parentId) this.returnReport(o);
    }
  }
  bindAdmission(source: SourceWork, run: CollaborationInvocation) {
    if (source.kind === 'user' && source.projectWork && source.replyTo && !source.visibility && !source.excerptRefs?.length && run.roomMember &&
        source.requestedTargets.length === 1 && this.room(source.conversationId).collaborationMode === 'continuous') {
      const message = this.store.artifacts.get<ConversationMessage>('cc_messages',source.replyTo);
      if (message.conversationId !== run.conversationId || message.deletedAt || message.visibility || message.branchOrigin) return;
      const quoted = message.sourceId ?? (message.responseId && this.store.contract(this.store.response(message.responseId).invocationId).primarySourceId);
      if (!quoted) return;
      const matches = this.forSource(quoted).filter(o => o.state === 'blocked' && o.taskId && !o.parentId &&
        o.owner.instanceId === run.roomMember!.id && o.owner.memberId === run.memberId && o.owner.generation === run.roomMember!.generation);
      if (matches.length !== 1) return;
      const o = matches[0]!, t = this.store.tasks.getTask(o.taskId!);
      const original = this.store.artifacts.get<SourceWork>('cc_sources',o.originSourceId);
      if (t.pendingHandoffId || t.executionRef || t.disposition || t.status === 'done' || t.status === 'blocked' || t.ownerRevision !== o.ownerRevision ||
          !original.projectWork || original.withdrawnAt || original.projectGrantRevision !== source.projectGrantRevision) return;
      const current = this.store.db.prepare("SELECT 1 FROM cc_deliveries WHERE source_id=? AND status IN ('pending','held')").get(o.currentSourceId);
      if (current) return;
      this.store.tasks.bindObligation(o.taskId!,source,run);
      o.currentSourceId = source.id; o.state = 'open'; o.reminderCount = 0; delete o.delivery; delete o.reason; delete o.blockedReturnSourceId;
      this.link(source.id,o.id); this.save(o,'project_reopened'); return;
    }
    if (source.kind !== 'job_result') return;
    for (const o of this.forSource(source.id)) {
      if (o.taskId && o.currentSourceId === source.id && o.wakeSourceId === source.id && !ended(o) &&
          run.roomMember?.id === o.owner.instanceId && run.roomMember.generation === o.owner.generation &&
          same(o.owner,this.endpoint(run.conversationId,run.memberId))) this.store.tasks.bindObligation(o.taskId,source,run);
    }
  }
  admissionReason(source: SourceWork): string | undefined {
    const linked = this.forSource(source.id);
    if (!linked.length || source.kind === 'user') return;
    try {
      for (const o of linked) {
        this.assertAtomicWakeAuthority(o);
        if (ended(o) || o.currentSourceId !== source.id || !same(o.owner,this.endpoint(o.conversationId,o.owner.memberId))) return '责任或成员代次已变化。';
        if (o.parentId && this.row(o.conversationId,o.parentId).state !== 'delegated') return '上游不再等待这次交付。';
        if (o.state === 'blocked' && o.blockedReturnSourceId !== source.id) return '责任已阻塞，等待显式处理。';
      }
    } catch (e) { if (!(e instanceof AppError)) throw e; return '责任或成员不可用。'; }
  }
  private version(o: Obligation, revision: number) {
    if (!Number.isSafeInteger(revision) || revision !== o.revision) conflict('责任已更新，请刷新后再处理。');
  }
  signal(cid: string,id: string,input: WaitSignal) {
    if (typeof input.condition==='string' && referencesCi(input.condition)) conflict('CI 条件仅接受平台核对的真实运行结果。');
    return this.applySignal(cid,id,input,false);
  }
  private recordWaitWake(o: Obligation, eventKey: string, kind: 'event' | 'timer' | 'timeout' = 'event') {
    const wait = o.wait!;
    wait.firedAt = new Date(this.clock()).toISOString();
    if (wait.followupPolicy === 'atomic-followup-v1')
      wait.resolution = {kind,at:wait.firedAt,sourceId:o.wakeSourceId!};
    this.store.db.prepare('INSERT INTO cc_obligation_wait_wakes(wait_id,obligation_id,source_id,event_key,value) VALUES(?,?,?,?,?)')
      .run(wait.id,o.id,o.wakeSourceId!,eventKey,JSON.stringify(wait));
  }
  private applySignal(cid: string, id: string, input: WaitSignal, fromCi: boolean) {
    if (typeof input.condition==='string' && input.condition.startsWith('package:')) conflict('资料包条件只能由已核验的版本推进。');
    this.room(cid);
    return this.port.tx(() => this.port.command('obligation-signal:' + cid + ':' + value(input.requestId,'请求编号',160),{id,input},() => {
      const o = this.owner(this.row(cid,id)); this.version(o,input.expectedRevision);
      this.assertAtomicWakeAuthority(o);
      const summary = value(input.summary,'条件结果');
      if (o.wait?.kind === 'timer') conflict('定时等待只在约定时刻由平台唤醒。');
      if (o.wait?.returnTo && (!same(o.wait.returnTo,o.owner) || o.wait.ownerRevision !== o.ownerRevision)) conflict('等待的接回人已变更。');
      if (o.state !== 'waiting' || !o.wait || o.wait.id !== input.waitId || o.wait.condition !== input.condition || Date.parse(o.wait.deadline) <= this.clock()) conflict('这项等待已变化、过期或取消。');
      o.wait.signal = {requestId:input.requestId,summary,receivedAt:now(),...(o.wait.plan && {origin:fromCi ? 'platform_ci' as const : 'user_observation' as const})}; o.state = 'open';
      this.waitWake(o,(fromCi ? '平台已核对 CI 条件「' : o.wait.plan ? '用户补充了观察结果，待你核查条件「' : '用户已明确确认条件「') + o.wait.condition + '」：' + summary);
      if (o.wait.kind) this.recordWaitWake(o, input.requestId);
      return {obligation:this.save(o,'wait_signalled')};
    }).result);
  }
  private requireReleased(o: Obligation, withdrawing?: string) {
    const active = this.store.db.prepare("SELECT d.value FROM cc_obligation_sources s JOIN cc_deliveries d ON d.source_id=s.source_id WHERE s.obligation_id=? AND d.member_id=?").all(o.id,o.owner.memberId) as {value:string}[];
    if (active.some(r => {
      const d: Delivery = JSON.parse(r.value);
      if (d.status === 'pending' || d.status === 'held') return !(d.sourceId === withdrawing && !d.responseId);
      if (!d.responseId) return false;
      const run = this.store.invocation(this.store.response(d.responseId).invocationId);
      return !terminal.has(run.status) || run.teardown !== 'confirmed';
    })) conflict('仍有待领取或未释放的执行，请先等待。');
  }
  private requireRetry(o: Obligation) {
    const cid = o.conversationId;
    if (o.state !== 'blocked' || !same(o.owner,this.endpoint(cid,o.owner.memberId))) conflict('只可请当前有效负责人复核阻塞的委托。');
    const t = o.taskId && this.store.tasks.getTask(o.taskId);
    if (t && (t.disposition || t.pendingHandoffId || t.status === 'done' || t.status === 'blocked' || t.executionRef)) conflict('关联任务不可复核或仍在处理中。');
    const {source,originalMember} = this.publicOrigin(o.originInvocationId);
    if (source.id !== o.originSourceId || source.conversationId !== cid) conflict('原委托授权已失效。');
    if (originalMember.id !== o.owner.instanceId && (!t || !this.store.tasks.handoffs(cid).some(h =>
      h.taskId === t.id && h.state === 'applied' && h.toMemberId === o.owner.memberId && h.expectedOwnerRevision + 1 === o.ownerRevision))) {
      conflict('当前成员缺少正式接手这项责任的凭据。');
    }
    if (source.projectWork) {
      this.actor(o.originInvocationId,false);
      const c = this.store.contract(o.originInvocationId);
      this.store.projectReviews.requireGrant(cid,o.owner.memberId,c.workspaceGrant!.revision,c.workspaceGrant);
    }
    this.requireReleased(o);
  }
  private handoffTask(o: Obligation) {
    if(o.externalOperation && o.externalOperation.stage!=='recorded') conflict('这项外部操作仍与原授权成员绑定。');
    if (o.state !== 'blocked' || o.parentId || !o.taskId) conflict('只能改派受阻的主委托。');
    const t = this.store.tasks.getTask(o.taskId);
    if (t.ownerRevision !== o.ownerRevision || t.ownerMemberId !== o.owner.memberId ||
        t.executionRef || t.pendingHandoffId || t.delegationId || t.disposition || t.status === 'done') {
      conflict('关联任务已有执行、交接或终结处置，请查看最新进度。');
    }
    const {source:origin} = this.publicOrigin(o.originInvocationId);
    if (origin.id !== o.originSourceId || origin.conversationId !== o.conversationId) conflict('原委托授权已失效。');
    if (origin.projectWork || this.latestChild(o)?.projectReview) conflict('项目授权与原执行绑定，请在项目中重新授权。');
    if (o.activeGroupId || this.raw(o.conversationId).some(c => c.parentId === o.id && !ended(c) && c.state !== 'blocked')) conflict('尚有未接回的下游委托。');
    const source = this.store.artifacts.get<SourceWork>('cc_sources',o.currentSourceId);
    const unclaimed = source.kind === 'job_result' && source.id === o.wakeSourceId && !source.withdrawnAt &&
      source.requestedTargets.length === 1 && source.requestedTargets[0] === o.owner.memberId &&
      this.store.db.prepare("SELECT 1 FROM cc_deliveries WHERE source_id=? AND member_id=? AND status IN ('pending','held') AND json_extract(value,'$.responseId') IS NULL")
        .get(source.id,o.owner.memberId) ? source : undefined;
    this.requireReleased(o,unclaimed?.id);
    return {task:t,unclaimed};
  }
  operatorList(cid: string): OperatorObligation[] {
    const room = this.store.workbench.conversation(cid);
    return this.raw(cid).map(o => {
      if(o.parentId){
        const reportDraft=this.store.responsibilityActions.reportDraft(o);
        return reportDraft?{...o,reportDraft}:o;
      }
      if (o.state !== 'blocked' || room.archivedAt || room.deletedAt || room.importedFor) return o;
      const recovery: NonNullable<OperatorObligation['recovery']> = {handoffTargets:[]};
      try { this.requireRetry(o); } catch (e) {
        if (!(e instanceof AppError)) throw e;
        recovery.retryUnavailable = e.message;
      }
      try {
        recovery.taskRevision = this.handoffTask(o).task.revision;
        for (const id of room.memberIds) {
          if (id === o.owner.memberId) continue;
          try { recovery.handoffTargets.push(this.endpoint(cid,id)); }
          catch (e) { if (!(e instanceof AppError)) throw e; }
        }
      } catch (e) { if (!(e instanceof AppError)) throw e; }
      return {...o,recovery};
    });
  }
  reassign(cid: string, id: string, input: {requestId:string; expectedRevision:number; taskRevision:number; target:ObligationEndpoint; reason:string}) {
    this.room(cid);
    return this.port.tx(() => this.port.command('obligation-decision:' + cid + ':' + value(input.requestId,'请求编号',160),{id,input},() => {
      const o = this.row(cid,id); this.version(o,input.expectedRevision);
      const {task,unclaimed} = this.handoffTask(o), target = this.endpoint(cid,input.target.memberId);
      if (!same(input.target,target) || target.memberId === o.owner.memberId) conflict('接手成员已变更，请重新选择。');
      const result = this.store.tasks.handoff(task.id,{requestId:input.requestId,expectedRevision:input.taskRevision,
        expectedOwnerRevision:o.ownerRevision!,targetMemberId:target.memberId,reason:value(input.reason,'交接说明',1000)});
      if (result.handoff.state !== 'applied') conflict('交接尚未生效，请核对当前负责人。');
      if (unclaimed) this.store.cross.withdraw(unclaimed);
      this.owner(o);
      o.state = 'open'; o.groupCount = 0; o.waitCount = 0;
      delete o.reason; delete o.delivery; delete o.blockedReturnSourceId; delete o.wait;
      return {obligation:this.save(o,'user_reassigned')};
    }).result);
  }
  async decide(cid: string, id: string, input: {requestId:string;expectedRevision:number;decision:'accept'|'cancel'|'retry';reason?:string}) {
    this.room(cid); const key = 'obligation-decision:' + cid + ':' + value(input.requestId,'请求编号',160);
    const initial = this.row(cid,id), child = this.latestChild(initial);
    if (input.decision === 'accept' && initial.state === 'awaiting_acceptance' && child?.projectReview) {
      this.version(initial,input.expectedRevision);
      try { await this.currentVersion(child); }
      catch (e) {
        if (e instanceof AppError) this.port.tx(() => {
          const current = this.row(cid,id);
          if (current.state === 'awaiting_acceptance' && current.revision === initial.revision) this.block(current,e.message);
        });
        throw e;
      }
    }
    return this.port.tx(() => this.port.command(key,{id,input},() => {
      const o = this.owner(this.row(cid,id)); this.version(o,input.expectedRevision);
      if (o.parentId || ended(o)) conflict('责任已终结或不属于用户交付。');
      if (input.decision === 'accept') {
        if (o.state !== 'awaiting_acceptance' || !o.delivery?.messageId) conflict('当前没有待确认的最终交付。');
        this.assertRoomPublication(o.delivery.invocationId,o);
        this.store.roomRules.assertDelivery(o.id,o.conversationId,o.delivery?.summary);
        this.opinions.assertDelivery(o);
        this.store.versionPackages.assertDelivery(o.id,o.delivery.packageEdition);
        const {itemEvidenceField:field,itemNames}=this.store.contract(o.delivery.invocationId);
        if(field)checkItemEvidence(o.delivery.summary,field,this.itemMaterials(o.delivery.invocationId,field,o),itemNames);
        this.endpoint(cid,o.owner.memberId); this.finishTask(o); o.state = 'delivered';
      } else if (input.decision === 'retry') {
        this.requireRetry(o);
        const note = input.reason === undefined ? '' : '\n用户补充的公开材料，请独立核对：' + value(input.reason,'补充材料',1000);
        this.wake(o,o.externalOperation?.stage==='unknown'?'请只用 obligation_external_lookup 查询原操作 '+o.externalOperation.id+' 并报告实际结果。':'用户要求复核先前的阻塞：' + (o.reason ?? '待核对') + '。请核对现有证据，需要新的项目操作时重新申请授权。' + note);
        if(note && this.store.artifacts.get<SourceWork>('cc_sources',o.originSourceId).itemEvidenceField){
          const s=this.store.artifacts.get<SourceWork>('cc_sources',o.currentSourceId);
          (o.itemEvidenceSupplements??=[]).push({sourceId:s.id,revision:s.revision,digest:this.store.sourceDigest(s),content:input.reason!.trim()});
        }
        o.state = 'open'; o.reminderCount = 0; o.waitCount = 0; o.groupCount = 0; delete o.reason; delete o.delivery;
      } else if (input.decision === 'cancel') {
        this.opinions.cancel(o);
        if (o.activeGroupId) {
          this.store.cooperation.stopRootGroup(o.activeGroupId);
          delete o.activeGroupId;
        }
        for (const linked of [o,...this.raw(cid).filter(child => child.parentId === o.id && !ended(child))]) {
          const source = this.store.artifacts.get<SourceWork>('cc_sources',linked.currentSourceId);
          if (!source.withdrawnAt && (source.kind === 'job_result' || (linked.parentId && source.kind === 'a2a'))) {
            this.store.cross.withdraw(source);
          }
        }
        o.state = 'cancelled'; o.reason = value(input.reason ?? '用户已取消。','取消原因');
        for (const sub of this.raw(cid).filter(s => s.parentId === o.id && !ended(s))) { sub.state = 'cancelled'; sub.reason = o.reason; this.save(sub,'cancelled'); }
        if (o.taskId) {
          const t = this.store.tasks.getTask(o.taskId);
          if (!t.disposition && t.status !== 'done') this.store.tasks.update(t.id,{requestId:'obligation-cancel-' + o.id,
            expectedRevision:t.revision,expectedOwnerRevision:t.ownerRevision,disposition:'abandoned',reason:o.reason});
        }
      } else conflict('未知的责任处理方式。');
      return {obligation:this.save(o,'user_decision')};
    }).result);
  }
  reconcile() {
    this.port.tx(() => {
      const rows = this.store.db.prepare("SELECT value FROM cc_obligations WHERE json_extract(value,'$.state') NOT IN ('delivered','cancelled') ORDER BY rowid").all() as {value:string}[];
      for (const row of rows) {
        const initial = JSON.parse(row.value) as Obligation;
        const o = this.row(initial.conversationId,initial.id);
        if (ended(o)) continue;
        this.checkPendingActions(o);
        try {
          this.owner(o);
          if (!same(o.owner,this.endpoint(o.conversationId,o.owner.memberId))) conflict('原责任成员已离开或代次已变化。');
          if (o.taskId) {
            const t = this.store.tasks.getTask(o.taskId);
            if (t.disposition || t.status === 'done' || t.status === 'blocked') conflict('关联任务已终结或阻塞，责任尚未交付。');
            if (t.pendingHandoffId) continue;
          }
          if(o.externalOperation?.stage==='unknown' && o.state==='waiting' && o.wait) {
            delete o.wait;o.state='open';this.save(o,'external_query_restored');
          }
          if(o.state==='waiting' && o.externalOperation?.stage==='approval')continue;
          if(o.decisionRoundId) this.opinions.reconcile(o);
          if(o.state==='waiting' && o.decisionRoundId && !o.wait && !o.activeGroupId)continue;
          if (o.state === 'waiting' && !o.wait && !o.activeGroupId) conflict('没有找到已登记的等待对象，请负责人复核。');
          if (o.state === 'waiting' && o.wait?.returnTo && (!same(o.owner,o.wait.returnTo) || o.ownerRevision !== o.wait.ownerRevision)) conflict('原等待的接回人已变化，需要重新约定。');
          if (o.state === 'waiting' && o.wait && referencesCi(o.wait.condition) && !o.wait.condition.startsWith('ci:')) conflict('原 CI 等待条件混有说明，请负责人重新选择准确的运行记录。');
          if (o.state === 'waiting' && o.wait?.kind === 'timer' && Date.parse(o.wait.deadline) <= this.clock()) {
            this.waitWake(o, '已到约定时间 ' + o.wait.deadline + '。请按约定处理「' + o.wait.condition + '」。');
            this.recordWaitWake(o,'timer:' + o.wait.id,'timer');
            o.state = 'open';
            this.save(o,'timer_elapsed');
            continue;
          }
          if (o.state === 'waiting' && o.activeGroupId) {
            const row = this.store.db.prepare('SELECT value FROM cc_mention_groups WHERE id=? AND conversation_id=?').get(o.activeGroupId, o.conversationId) as {value:string}|undefined;
            const group: MentionGroup|undefined = row && JSON.parse(row.value);
            if (!group || group.contract?.obligationId !== o.id || group.state !== 'collecting') {
              delete o.activeGroupId;
              conflict('找不到此责任有效的征询等待，请负责人复核。');
            }
            continue;
          }
          if(o.state==='waiting' && o.wait?.condition==='package:'+o.id && Date.parse(o.wait.deadline)>this.clock() && this.store.versionPackages.readyToReview(o)) {
            this.waitWake(o,'约定的资料包已收齐当前版本，请用 package_list 核对并验收。');
            this.recordWaitWake(o,'package:'+o.wait.id);o.state='open';this.save(o,'package_ready');continue;
          }
          if (o.state === 'waiting' && o.wait && Date.parse(o.wait.deadline) > this.clock() && o.wait.condition.startsWith('ci:')) {
            const observation = observedCi(this.store,o);
            if (observation) this.applySignal(o.conversationId,o.id,{...observation,condition:o.wait.condition,expectedRevision:o.revision,waitId:o.wait.id},true);
            continue;
          }
          if (o.state === 'waiting' && o.wait && Date.parse(o.wait.deadline) <= this.clock()) {
            if (o.wait.followupPolicy !== 'atomic-followup-v1') conflict('等待已到期，请核对结果。');
            this.waitWake(o,'等待条件「' + o.wait.condition + '」已于 ' + o.wait.deadline +
              ' 到期，平台尚未观察到该条件的有效结果。这是等待超时，不代表条件成功或业务测试失败。请核对现有结果并向用户说明，或在原责任上决定下一步。');
            this.recordWaitWake(o,'timeout:' + o.wait.id,'timeout');
            o.state = 'open'; this.save(o,'wait_timed_out');
            continue;
          }
          if (o.state === 'delegated') {
            const child = this.latestChild(o);
            if (!child) conflict('子委托记录缺失，需由负责人核对后继续。');
            if (ended(child) || child.state === 'blocked') this.returnReport(child);
            continue;
          }
          if (!['open','delivery_pending'].includes(o.state)) continue;
          this.restoreReportReturn(o);
          const source = this.store.artifacts.get<SourceWork>('cc_sources',o.currentSourceId);
          const delivery = (this.store.db.prepare('SELECT value FROM cc_deliveries WHERE source_id=? AND member_id=?').get(source.id,o.owner.memberId) as {value:string}|undefined);
          const d: Delivery|undefined = delivery && JSON.parse(delivery.value);
          if (source.withdrawnAt || !d || d.status === 'withdrawn') conflict('原责任投递已失效。');
          if (d.status === 'consumed' && !d.responseId) conflict('投递已领取，但缺少对应的执行记录。');
          if (d.responseId) {
            const run = this.store.invocation(this.store.response(d.responseId).invocationId);
            if (terminal.has(run.status)) this.settle(o,run);
          }
        } catch(error) {
          if (!(error instanceof AppError)) throw error;
          this.block(o,error.message);
          if (o.parentId) this.returnReport(o);
        }
      }
    });
  }
}
