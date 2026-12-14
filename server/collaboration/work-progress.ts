import type {RuntimeRequest} from '../../shared/collaboration.js';

type Scope = Pick<RuntimeRequest, 'progressPolicy'|'toolPolicyVersion'|'visibility'|'roomRuleTurn'|'externalScope'|
  'projectReview'|'itemEvidenceField'|'memberContextMode'|'obligationPolicy'>;

// Self-reported milestones are never evidence of completion or a route to another audience.
export function canReportProgress(scope:Scope) {
  return scope.progressPolicy==='adaptive-v1' && scope.toolPolicyVersion==='cross-action-v1' &&
    scope.obligationPolicy===true && !scope.visibility && !scope.roomRuleTurn && !scope.externalScope &&
    !scope.projectReview && !scope.itemEvidenceField &&
    scope.memberContextMode!=='private' && scope.memberContextMode!=='writing';
}

export const progressTool = {
  name:'work_progress',
  description:'Briefly share a public milestone, observed finding or next step for a longer task. No secrets or internal reasoning. This does not submit a report, deliver a result or contact a peer.',
  inputSchema:{type:'object',properties:{message:{type:'string',minLength:1,maxLength:400}},required:['message'],additionalProperties:false},
};
