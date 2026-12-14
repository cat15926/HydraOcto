import type { HandoffPolicy, MessageVisibility, ProjectReviewScope } from '../../shared/collaboration.js';

import { reportLimits } from './tool-diagnostics.js';

const text = { type: 'string', minLength: 1 };
const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object', properties, required, additionalProperties: false,
});

export const obligationDeliverySchema = object(
  { obligationId: text, version: text, acceptance: text },
  ['obligationId', 'version', 'acceptance'],
);

export const verificationAssessmentSchema = object({
  contractKey: {...text,description:'Copy the exact verification.key from this assignment; never invent or reuse an old key.'},
  items:{type:'array',minItems:1,maxItems:32,items:object({criterionId:text,
    verdict:{type:'string',enum:['met','not_met','unknown']},rationale:{...text,maxLength:4000},
    evidenceRefs:{type:'array',maxItems:16,items:object({kind:{type:'string',enum:['source','message']},id:text,
      locator:{...text,description:'Optional verbatim text from this exact frozen material, not an invented line reference.'}},['kind','id'])},
  },['criterionId','verdict','rationale'])},
  outcome:{type:'string',enum:['passed','failed','blocked'],description:'Optional consistency check. Any not_met => failed; otherwise any unknown => blocked; otherwise passed.'},
},['contractKey','items']);
export const VERIFICATION_GUIDANCE = '核验材料是否符合条件时，可由你选择在单人委托 delivery.verification 中写 subject 和 criteria（仅 description）；普通问答、创作不必启用。materials 可从 obligation_list.verificationMaterials 选句柄，省略时仅绑定当前完整公开用户请求；文件、图片、私密资料尚未建立此核验契约的准确映射，不用自造摘要替代。平台只冻结获准实际提供的材料，返回短 key 和判据 ID，不代填事实。作者及负责人分别在 report/review 的 verification 中填写全部判据的 met/not_met/unknown、依据及准确引用。任一不符合汇总 failed，否则有未知汇总 blocked，全部符合才 passed；outcome/reviewedOutcome 必须一致。对象失败、报告被接受、核对任务交付是三件不同的事。负责人逐项有分歧时沿原 child 补充或返工，不覆盖作者记录；接受有效负报告不把对象改为通过。';

export function atomicObligationDeliverySchema(projectWork = false, guarded = false, verification = false) {
  return object({
    ...(verification&&!projectWork&&{verification:object({subject:{...text,maxLength:4000},
      criteria:{type:'array',minItems:1,maxItems:32,items:object({description:{...text,maxLength:4000}},['description'])},
      materials:{type:'array',minItems:1,maxItems:8,uniqueItems:true,items:text,description:'Optional handles from obligation_list.verificationMaterials; default only current_request.'},
    },['subject','criteria'])}),
    obligationId: {...text, description:'Optional exact parent commitment from obligation_list. If omitted, only this execution’s uniquely bound parent may be reused.'},
    goal: {...text, maxLength:2000, description:guarded ? 'Omit goal: the platform has already bound this execution to the existing responsibility. Do not replace its original goal.' : 'The original user goal you remain responsible for. Required when this is the first follow-up action; do not replace an existing parent goal.'},
    version: {...text, maxLength:256, description:projectWork
      ? 'Required snapshotSha256 from your actual project_npm_test receipt.'
      : 'Optional material edition. Without one, the platform binds the exact request revision; that is not a verified file snapshot.'},
    acceptance: {...text, maxLength:2000, description:'What the requested report must establish, including any evidence needed.'},
  }, projectWork ? ['version','acceptance'] : ['acceptance']);
}

const list = {
  name: 'obligation_list',
  description: 'Read the commitments accessible to this room member. Use the current request and version to select the relevant record.',
  inputSchema: object({}, []),
};
const report = {
  name: 'obligation_report',
  description: 'Report the result of the subtask assigned to this exact execution and requested version. For a project pass, read the requested files and run the agreed check. The test receipt snapshotSha256 must equal the requested version. The platform can identify receipts from this execution when evidenceId is omitted. Report failed or blocked when verification fails or cannot be performed.',
  inputSchema: object({
    obligationId: text, version: text, summary: text, evidenceId: text,
    outcome: { type: 'string', enum: ['passed', 'failed', 'blocked'] },
  }, ['obligationId', 'version', 'outcome', 'summary']),
};
const ordinary = [
  list, report,
  {
    name: 'obligation_open',
    description: 'Register your commitment to deliver the user request. Use for work that needs follow-up. Questions you can answer now and information-only messages need no commitment.',
    inputSchema: object({
      goal: text,
      acceptance: { type: 'string', enum: ['delivery', 'user'], description: 'Use delivery for reporting a result, even when another member must verify it first. Only an explicit request from the user for final personal approval can reserve a manual acceptance step. The returned acceptBy is authoritative.' },
    }, ['goal']),
  },
  {
    name: 'obligation_wait',
    description: 'Record the condition you are waiting for and its deadline on your commitment. Explain the exact event or run to observe.',
    inputSchema: object({ obligationId: text, condition: text, deadline: text }, ['obligationId', 'condition', 'deadline']),
  },
  {
    name: 'obligation_deliver',
    description: 'Prepare your final delivery to the user once the acceptance conditions are met. Include summary verbatim in the final public reply of this same execution to establish delivery.',
    inputSchema: object({ obligationId: text, summary: text }, ['obligationId', 'summary']),
  },
];

interface ObligationToolScope {
  progressPolicy?: 'adaptive-v1';
  verificationPolicy?: 'verification-v1';
  toolGuidancePolicy?: 'capability-v1';
  reportContinuationPolicy?: 'same-child-v1';
  actionCustodyPolicy?: 'exact-action-v1';
  responsibilityGuard?: 'required-v1';
  externalScope?:import('../../shared/obligations.js').ExternalScope;
  handoffPolicy?: HandoffPolicy;
  reportAcceptancePolicy?: 'owner-review-v1';
  reportOutcomeReviewPolicy?: 'explicit-v1';
  responsibilityReferencePolicy?: 'bound-v1';
  waitPresentationPolicy?: 'explicit-v1' | 'explicit-v2';
  obligationPolicy?: boolean;
  packageReplyReceipt?: true;
  finalTextPolicy?: 'registered-v1';
  itemEvidenceField?: 'refs'|'sources';
  deliveryEvidencePolicy?: import('../../shared/collaboration.js').RuntimeRequest['deliveryEvidencePolicy'];
  continuationPolicy?: 'durable-v1';
  followupPolicy?: 'atomic-followup-v1';
  toolPolicyVersion?: string;
  visibility?: MessageVisibility;
  projectWork?: boolean;
  projectReview?: ProjectReviewScope;
}

export function supportsContinuation(scope: ObligationToolScope) {
  return scope.obligationPolicy === true && scope.continuationPolicy === 'durable-v1' &&
    scope.toolPolicyVersion === 'cross-action-v1' && !scope.visibility && !scope.projectReview;
}

export function supportsAtomicFollowup(scope: ObligationToolScope) {
  return scope.followupPolicy === 'atomic-followup-v1' && scope.reportAcceptancePolicy === 'owner-review-v1' &&
    supportsContinuation(scope);
}

export function supportsExplicitOutcomeReview(scope: ObligationToolScope) {
  return scope.reportOutcomeReviewPolicy === 'explicit-v1' && supportsAtomicFollowup(scope);
}

export function supportsBoundResponsibility(scope: ObligationToolScope) {
  return scope.responsibilityReferencePolicy === 'bound-v1' && supportsExplicitOutcomeReview(scope);
}

export function supportsReportContinuation(scope: ObligationToolScope) {
  return scope.reportContinuationPolicy === 'same-child-v1' && scope.toolGuidancePolicy === 'capability-v1' &&
    supportsBoundResponsibility(scope);
}

export function supportsActionCustody(scope: ObligationToolScope) {
  return scope.actionCustodyPolicy === 'exact-action-v1' && scope.toolGuidancePolicy === 'capability-v1' &&
    scope.followupPolicy === 'atomic-followup-v1' && scope.obligationPolicy === true &&
    scope.toolPolicyVersion === 'cross-action-v1' && !scope.visibility;
}
export const ACTION_CUSTODY_GUIDANCE = '责任动作的实际结果见 obligation_list.operationRecords。每个 operationId 对应准确来源、目标、版本及参数，attempt 表示一次调用。失败先用 obligation_action_inspect 核对原命令回执；已提交而回包丢失时沿原回执继续，未知结果不得重复执行。明确 rejected 且未提交的动作可由有权负责人说明理由后取消，或引用同目标、同版本的已提交后继动作明确替代；其他工具成功不会消除这项失败。不能解决时标记 block 并说明受阻，不能用远期等待或最终交付隐藏未处置项。';
const actionTools = [
  {name:'obligation_action_inspect',description:'Inspect one exact operationId from obligation_list.operationRecords and recover its existing command receipt. Unknown is not proof of rollback; never replay it.',
   inputSchema:object({operationId:text},['operationId'])},
  {name:'obligation_action_decide',description:'Record your explicit disposition of one failed responsibility action. cancel or supersede requires confirmed rejection without commit. supersede also requires a real committed successor for the same target and version. block preserves the unresolved action and explains the obstacle; it does not authorize waiting or final delivery.',
   inputSchema:object({operationId:text,decision:{type:'string',enum:['cancel','supersede','block']},reason:{...text,maxLength:2000},replacementOperationId:text},['operationId','decision','reason'])},
];

export function supportsExplicitWait(scope: ObligationToolScope) {
  return supportsAtomicFollowup(scope) && (scope.waitPresentationPolicy === 'explicit-v1' || scope.waitPresentationPolicy === 'explicit-v2');
}

// One v2 instruction is used by both assembled context and the actual tool definition.
// v1 text remains frozen below; this is clarification, not semantic validation.
export const WAIT_PRESENTATION_V2_GUIDANCE = 'Register a wait only when continued follow-up serves the original user request. A request for the current assessment can be answered with the actual result now. Use kind=event for an external fact someone can report, or kind=timer for a scheduled checkpoint; deadline is an ISO time. condition names only that trigger. Put your later reading, checking, testing and reporting in plan.resumeAction. Keep button instructions and communication steps out of condition. Example: condition="资料版本已更新"; plan.resumeAction="读取新版资料，按原验收标准核对并汇报". For a registered PR copy the exact condition from obligation_list.ciTargets; for an existing package copy its exact package condition. plan.currentStatus records completed work and unmet requirements. plan.deadlineBasis=user_deadline requires a time actually specified by the user; otherwise use member_checkpoint and explain the choice in plan.deadlineReason, without inventing a business deadline or defaulting to seven days. Generic events do not automatically monitor files. After registration, explain who remains responsible, the current result, the trigger, the next work and the time basis; for a generic event tell the user they can notify you with 补充实际结果 on the original responsibility card. A manual observation triggers verification, not approval or task completion. Verify current evidence and perform plan.resumeAction after returning. A timeout means no valid event observation arrived by the deadline, never a successful condition or failed business check. End the current turn after successful registration.';

export function waitPresentationGuidance(guarded = false): string {
  return guarded ? WAIT_PRESENTATION_V2_GUIDANCE.replace('A request for the current assessment can be answered with the actual result now.', 'A request for the current assessment can be completed now by obligation_deliver with the actual result; ordinary text alone does not close the registered responsibility.') : WAIT_PRESENTATION_V2_GUIDANCE;
}

export function supportsFullReport(scope: ObligationToolScope) {
  return scope.progressPolicy === 'adaptive-v1' && supportsActionCustody(scope) && scope.reportAcceptancePolicy === 'owner-review-v1';
}
export function supportsReportRetry(scope: ObligationToolScope) {
  return supportsFullReport(scope) && supportsBoundResponsibility(scope) && !scope.projectWork;
}

function extendedReport(tool:typeof report) {
  return {...tool,
    description:tool.description+' Keep summary within 2000 characters. Put the complete report in content (up to 20000 characters). Supply prioritized findings and evidence. If the platform rejects the length, correct it in a new call in this execution using the same assignment and version. An eligible unsubmitted draft is listed only for the original author. It is not a report.',
    inputSchema:object({...tool.inputSchema.properties,
      version:{...text,description:'Copy reportBinding.version or the exact version from obligation_list. Never use the numeric record revision or guess a document label.'},
      obligationId:{...text,description:'Use reportBinding.obligationId or the exact assigned child ID from obligation_list.'},
      summary:{...text,maxLength:reportLimits.summary,description:'Short conclusion for the owner.'},
      content:{...text,maxLength:reportLimits.content,description:'Full report including evidence and limitations.'},
      findings:{type:'array',maxItems:reportLimits.findings,items:{...text,maxLength:reportLimits['findings[]']},description:'Label each required change or suggestion and cite supporting evidence.'},
      draftOperationId:{...text,description:'Instead of content, explicitly reuse the unsubmitted reportDraft listed for this assignment. The saved full text (or long summary) becomes content. Supply a new short summary and the correct outcome.'}
    },tool.inputSchema.required)};
}

export function obligationTools(scope: ObligationToolScope) {
  if (scope.obligationPolicy !== true || scope.toolPolicyVersion !== 'cross-action-v1' || scope.visibility) return [];
  if (scope.projectReview) return scope.projectWork ? [] : [supportsActionCustody(scope) ? {...list,description:list.description+' '+ACTION_CUSTODY_GUIDANCE} : list, supportsFullReport(scope) ? extendedReport(report) : report, ...(supportsActionCustody(scope) ? actionTools : [])];
  if (!supportsContinuation(scope)) return ordinary;
  const atomic = supportsAtomicFollowup(scope);
  const guarded = atomic && scope.responsibilityGuard === 'required-v1';
  const explicitOutcomeReview = supportsExplicitOutcomeReview(scope);
  const explicitWait = supportsExplicitWait(scope);
  const explicitWaitV2 = explicitWait && scope.waitPresentationPolicy === 'explicit-v2';
  const tools = ordinary.map(tool => tool.name === 'obligation_report' && atomic ? {
    ...tool,
    description:tool.description+' outcome is the conclusion about the checked object against the agreed criteria, not whether you completed the report. A completed report that identifies a defect must use failed; use blocked when the check cannot establish a conclusion. Before this execution ends and the report is returned, you may call obligation_report again for the same assignment and version to append a correction; prior submissions remain recorded and only the latest is returned. At most 8 submissions are allowed per execution. After return, the owner must request supplement or rework on the same assignment before you submit another edition.',
    inputSchema:object({...tool.inputSchema.properties,
      outcome:{type:'string',enum:['passed','failed','blocked'],description:'Conclusion about the checked object: passed only when the agreed checks establish it meets the criteria; failed when the checks establish a defect or unmet criterion; blocked when verification cannot establish a conclusion. Completing a report does not mean the object passed.'},
    },tool.inputSchema.required),
  } : tool.name === 'obligation_open' && atomic ? {
    ...tool,
    description:guarded ? 'This execution already has a platform-bound responsibility. Read obligation_list and reuse that exact record; do not register another root or replace its goal. Complete solo work with obligation_deliver; report assigned subtask results with obligation_report.' : 'Register a commitment for explicit tracking, whole-task handoff or collection workflows. For a first one-peer delegation or a first wait, call collaboration_request or obligation_wait directly with goal; those actions register the parent atomically. Questions or tool work you can complete this turn need no commitment.',
  } : tool.name !== 'obligation_wait' ? tool : {
    ...tool,
    description: explicitWaitV2 ? (guarded ? 'Register a follow-up wait on the existing bound responsibility. Omit goal. Use obligation_list to inspect its exact identity. No separate obligation_open is needed. The platform returns to the same responsible member. ' : 'Register a follow-up wait in one call. For a first wait provide goal; otherwise reuse the uniquely bound parent or an exact obligationId from obligation_list. No separate obligation_open is needed. The platform records the commitment and returns to the same responsible member. ') + waitPresentationGuidance(guarded) : (atomic
      ? 'Register a follow-up wait in one call. For a first wait, supply goal; no separate obligation_open is needed. Otherwise reuse the uniquely bound parent or pass obligationId from obligation_list. A successful receipt records the commitment and wait together. The platform returns to the same responsible member when the event is observed or the deadline expires. A timeout only means no valid event result was observed by the deadline; it is not a successful condition or a failed business check. '
      : 'Wait on your current commitment. ') + 'For a named event use kind=event with the exact condition and an ISO deadline. For a PR, copy only the condition value from obligation_list.ciTargets, with no prefix or explanation. For a timer use kind=timer with the wake time as the deadline and a reminder in condition. End this turn after registration.' + (explicitWait ? ' Register continued follow-up only when it serves the original user request; a current assessment may be answered with its actual result without starting a wait. condition is only the external event or scheduled checkpoint: put the work you will do after waking in plan.resumeAction, never require those future checks to pass before waking. plan.currentStatus states completed work and unmet requirements. plan.deadlineBasis=user_deadline only for a time the user actually specified; otherwise use member_checkpoint with a reason for that follow-up time. Do not invent a business deadline or silently default to seven days. Generic events are not watched automatically: explain that the user can use 补充实际结果 on the original responsibility card when materials/results change. CI, registered packages and timers have platform-owned observations. Explain what is still unresolved, who remains responsible, how to resume and why this time was chosen. A manual signal is an observation to verify, not proof of approval or task completion; check current evidence and perform plan.resumeAction after waking.' : ''),
    inputSchema: object({
      obligationId: text, ...(atomic && {goal:{...text,maxLength:2000}}), condition: explicitWaitV2 ? {...text,description:'Only the externally reportable fact or scheduled checkpoint that triggers return. Example: 资料版本已更新. Put your later reading, verification and reporting in plan.resumeAction; keep UI steps out of this field. Registered CI/package conditions must be copied exactly.'} : text, deadline: text,
      ...(explicitWait && {plan:object({
        currentStatus:{...text,maxLength:2000,description:'Completed work and unmet requirements; do not mark the original goal complete.'},
        resumeAction:{...text,maxLength:2000,description:explicitWaitV2 ? 'Your work AFTER condition triggers return, including checking current evidence and reporting. Example: 读取新版资料，按原验收标准核对并汇报. These actions are not prerequisites for the external trigger.' : 'Work you remain responsible for after the external event or checkpoint, including verification of current evidence.'},
        deadlineBasis:{type:'string',enum:['user_deadline','member_checkpoint']},
        deadlineReason:{...text,maxLength:2000,description:'Quote or describe the actual user deadline, or explain why you chose this follow-up checkpoint.'},
      },['currentStatus','resumeAction','deadlineBasis','deadlineReason'])}),
      kind: { type: 'string', enum: ['event', 'timer'] },
    }, explicitWait ? ['condition','deadline','plan'] : atomic ? ['condition','deadline'] : ['obligationId', 'condition', 'deadline']),
  });
  if (scope.reportAcceptancePolicy==='owner-review-v1') tools.push({
    name:'obligation_review_report',
    description:'Review a specific delivered report listed in obligation_list.receipts. Decide accept, supplement, or rework and give the reason. A failed test can be a valid report. Accepting returns control to you without closing your goal. Supplement or rework sends the same assignment back to its author; end this turn. The tested project version remains fixed.'+(atomic?' Check that the structured outcome agrees with the report summary and evidence about the checked object. If they contradict, choose supplement on this same assignment to correct the report before accepting it. A consistent, evidenced failed report may still be accepted; accepting it does not establish that the checked object passed.':''),
    inputSchema:object({obligationId:text,childId:text,reportRevision:{type:'integer',minimum:1},decision:{type:'string',enum:['accept','supplement','rework']},reason:text,
      ...(explicitOutcomeReview && {reviewedOutcome:{type:'string',enum:['passed','failed','blocked'],description:'Required when decision=accept. Your conclusion about the checked object against its criteria, NOT whether the report is complete or acceptable. It must match this report revision outcome. If the report outcome is wrong, choose supplement on the same child instead of accepting it. A valid failed report can be accepted.'}}),
    },['obligationId','childId','reportRevision','decision','reason']),
  });
  if (supportsReportContinuation(scope)) tools.push({
    name:'obligation_continue_report',
    description:'Explicitly request more evidence from the author of the latest already accepted report on this same child assignment and fixed version. This starts a new report round; it does not revise the old acceptance or authorize project writing. Before acceptance use obligation_review_report supplement or rework instead. Use only when obligation_list shows this continuation available. Give the missing work in reason and end this turn after a successful receipt. At most four explicit continuations are allowed per root. Changed project files must be reviewed as their actual new version, never presented as evidence for the old snapshot.',
    inputSchema:object({obligationId:text,childId:text,reportRevision:{type:'integer',minimum:1},reason:{...text,maxLength:2000}},['childId','reportRevision','reason']),
  });
  if (scope.externalScope && !scope.projectWork) tools.push(
    {name:'obligation_external_request',description:'Ask the operator to authorize exactly one external write on this commitment. Choose the exact target. End the turn to await their decision. Targets: '+JSON.stringify(scope.externalScope.targets),inputSchema:object({obligationId:text,targetId:{type:'string',enum:scope.externalScope.targets.map(t=>t.id)}},['obligationId','targetId'])},
    {name:'obligation_external_execute',description:'Perform the single approved write. If the receipt is missing, end this turn. The next execution must look up the original operation and must not write again.',inputSchema:object({obligationId:text},['obligationId'])},
    {name:'obligation_external_lookup',description:'Read the original external operation by exact operationId from obligation_list. If the receipt is unavailable, report unknown and stop until the operator requests another check.',inputSchema:object({obligationId:text,operationId:text},['obligationId','operationId'])},
  );
  if (scope.packageReplyReceipt) {
    const index = tools.findIndex(tool => tool.name === 'obligation_deliver');
    tools[index] = { ...tools[index]!, description: 'Submit your final delivery after verification. When the result contains finalReplyMarker, paste it exactly on its own plain line in your final public reply in this turn. You may add notes above or below. It expands into your registered summary. Otherwise repeat summary verbatim; a concise summary is easiest to reproduce.' };
  }
  if (scope.finalTextPolicy==='registered-v1') {
    const index=tools.findIndex(t=>t.name==='obligation_deliver');
    const deliver=tools[index]!;
    tools[index]={...deliver,description:'Submit your ENTIRE final public body, with all evidence the user requested, in summary (up to 20000 characters). By default on an ordinary commitment, and whenever publication=exact, the platform publishes that exact body after verified release. No extra prose is added. For an edition-bound package, follow its returned receipt unless you choose exact. To add notes in your own closing message choose publication=reply and include summary verbatim.',
      inputSchema:object({obligationId:text,summary:text,publication:{type:'string',enum:['exact','reply']}},['obligationId','summary'])};
  }
  if(scope.finalTextPolicy && scope.itemEvidenceField) {
    const index=tools.findIndex(t=>t.name==='obligation_deliver'),deliver=tools[index]!;
    tools[index]={...deliver,description:'Submit the entire JSON array requested by the user (up to 20000 characters). After verified release the platform publishes exactly that body. Every row must cite original record IDs in its '+scope.itemEvidenceField+' array. For a genuinely unsupported item, submit missingEvidence explaining the gap instead of summary; this keeps the commitment blocked for evidence.',
      inputSchema:object({obligationId:text,summary:text,publication:{type:'string',enum:['exact']},missingEvidence:text},['obligationId'])};
  }
  if(scope.deliveryEvidencePolicy==='source-grounded-v1') {
    for(const [i,tool] of tools.entries()) {
      if(tool.name==='obligation_report') tools[i]={...tool,description:tool.description+' Attribute what you directly inspected on this version. Mark your interpretation and any missing verification.'};
      if(tool.name==='obligation_deliver') tools[i]={...tool,description:tool.description+' For a decision based on multiple sources or peer reports, limit each claim to its evidence. State the scope of any explicit approval or superseding version. Mark unsupported alternatives as pending verification. Apply the same limits to extra notes in the final reply.'};
    }
  }
  if (scope.handoffPolicy === 'consent-v2' && !scope.projectWork) tools.push({
    name:'obligation_handoff',
    description:'Offer your whole open commitment to a candidate using its obligationId from obligation_open or obligation_list. The platform binds the existing task and asks the candidate to accept or decline. Stop this turn after the offer. You remain responsible until acceptance and release. For help on only part of the work, use collaboration_request with delivery.',
    inputSchema:object({obligationId:text,targetMemberId:text,reason:text},['obligationId','targetMemberId','reason']),
  });
  // Apply after all final-body/evidence specializations so none restores the redundant required ID.
  if (supportsBoundResponsibility(scope)) {
    for (const [i,tool] of tools.entries()) if (tool.name==='obligation_review_report' || tool.name==='obligation_deliver' || tool.name==='obligation_continue_report') {
      tools[i]={...tool,description:tool.description+' Prefer omitting obligationId: only the unique existing root bound to this exact execution source and your current authority will be used. This never creates a commitment. Explicit wrong IDs are rejected, never corrected. If rejected, use obligation_list to inspect the current assignment before retrying; childId and reportRevision must still identify the exact report.',
        inputSchema:object({...tool.inputSchema.properties,obligationId:{...text,description:'Optional exact root ID from obligation_list. Prefer omission to use the unique currently authorized root bound to this execution source; no task or room-wide fallback.'}},tool.inputSchema.required.filter(key=>key!=='obligationId'))};
    }
  }
  if (supportsFullReport(scope)) {
    const index=tools.findIndex(t=>t.name==='obligation_report');
    tools[index]=extendedReport(tools[index]!);
  }
  if (supportsReportRetry(scope)) tools.push({
    name:'obligation_retry_report',
    description:'Only for the owner of a failed public non-project delegation with no report and a released execution. Inspect obligation_list.actions for the immutable original and retryAvailable. Resolve rejected actions first. Reuse the same child, reviewer, version and original request without rewriting it. Give only the reason for this decision. After a queued receipt end the turn. Never replay unknown side effects.',
    inputSchema:object({childId:text,reason:{...text,maxLength:2000}},['childId','reason'])
  });
  const verified=tools.map(t=>scope.verificationPolicy==='verification-v1'&&atomic&& !scope.projectWork &&
    (t.name==='obligation_report'||t.name==='obligation_review_report')?{...t,
      description:t.description+' If this assignment has verification, supply your own complete per-criterion assessment under verification; absence is rejected. Do not rate ordinary assignments without a frozen verification contract.',
      inputSchema:object({...t.inputSchema.properties,verification:verificationAssessmentSchema},t.inputSchema.required)}:t);
  return [...verified.map(t=>supportsActionCustody(scope) && t.name==='obligation_list' ? {...t,description:t.description+' '+ACTION_CUSTODY_GUIDANCE+(scope.verificationPolicy==='verification-v1'?' '+VERIFICATION_GUIDANCE:'')} : t), ...(supportsActionCustody(scope) ? actionTools : [])];
}
