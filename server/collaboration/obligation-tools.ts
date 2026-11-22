import type { HandoffPolicy, MessageVisibility, ProjectReviewScope } from '../../shared/collaboration.js';

const text = { type: 'string', minLength: 1 };
const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object', properties, required, additionalProperties: false,
});

export const obligationDeliverySchema = object(
  { obligationId: text, version: text, acceptance: text },
  ['obligationId', 'version', 'acceptance'],
);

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
  externalScope?:import('../../shared/obligations.js').ExternalScope;
  handoffPolicy?: HandoffPolicy;
  reportAcceptancePolicy?: 'owner-review-v1';
  obligationPolicy?: boolean;
  packageReplyReceipt?: true;
  finalTextPolicy?: 'registered-v1';
  itemEvidenceField?: 'refs'|'sources';
  deliveryEvidencePolicy?: import('../../shared/collaboration.js').RuntimeRequest['deliveryEvidencePolicy'];
  continuationPolicy?: 'durable-v1';
  toolPolicyVersion?: string;
  visibility?: MessageVisibility;
  projectWork?: boolean;
  projectReview?: ProjectReviewScope;
}

export function supportsContinuation(scope: ObligationToolScope) {
  return scope.obligationPolicy === true && scope.continuationPolicy === 'durable-v1' &&
    scope.toolPolicyVersion === 'cross-action-v1' && !scope.visibility && !scope.projectReview;
}

export function obligationTools(scope: ObligationToolScope) {
  if (scope.obligationPolicy !== true || scope.toolPolicyVersion !== 'cross-action-v1' || scope.visibility) return [];
  if (scope.projectReview) return scope.projectWork ? [] : [list, report];
  if (!supportsContinuation(scope)) return ordinary;
  const tools = ordinary.map(tool => tool.name !== 'obligation_wait' ? tool : {
    ...tool,
    description: 'Wait on your current commitment. For a named event use kind=event with the exact condition and an ISO deadline. For a PR, copy only the condition value from obligation_list.ciTargets, with no prefix or explanation. For a timer use kind=timer with the wake time as the deadline and a reminder in condition. End this turn after registration.',
    inputSchema: object({
      obligationId: text, condition: text, deadline: text,
      kind: { type: 'string', enum: ['event', 'timer'] },
    }, ['obligationId', 'condition', 'deadline']),
  });
  if (scope.reportAcceptancePolicy==='owner-review-v1') tools.push({
    name:'obligation_review_report',
    description:'Review a specific delivered report listed in obligation_list.receipts. Decide accept, supplement, or rework and give the reason. A failed test can be a valid report. Accepting returns control to you without closing your goal. Supplement or rework sends the same assignment back to its author; end this turn. The tested project version remains fixed.',
    inputSchema:object({obligationId:text,childId:text,reportRevision:{type:'integer',minimum:1},decision:{type:'string',enum:['accept','supplement','rework']},reason:text},['obligationId','childId','reportRevision','decision','reason']),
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
  return tools;
}
