import type { RuntimeRequest } from '../../shared/collaboration.js';
import { supportsReportContinuation, supportsActionCustody, supportsReportRetry } from './obligation-tools.js';
import {isNativeProjectReadOnly} from './native-project-access.js';

/** Frozen execution facts only. This projection neither grants authority nor reads live state. */
export type ToolCapabilityScope = Partial<Pick<RuntimeRequest,
  'toolPolicyVersion' | 'visibility' | 'projectWork' | 'projectAccessMode' | 'projectReview' | 'memberContextMode' |
  'roomRuleTurn' | 'obligationPolicy' | 'continuationPolicy' | 'reportAcceptancePolicy' |
  'mayRunProjectNpmTest' | 'mayRequestProjectReview' | 'mayExportProjectFile' | 'mayProposeProject' |
  'mayRequestPublicStatement' | 'coordinationPolicy' | 'projectBrowser' | 'projectPreview' |
  'webResearch' | 'gitDelivery' | 'workspaceGrant'
>> & {progressPolicy?:'adaptive-v1';member?: Pick<RuntimeRequest['member'], 'carrier'>; toolGuidancePolicy?:'capability-v1';
  reportContinuationPolicy?:'same-child-v1'; actionCustodyPolicy?:'exact-action-v1'; followupPolicy?:'atomic-followup-v1'; reportOutcomeReviewPolicy?:'explicit-v1'; responsibilityReferencePolicy?:'bound-v1'};

/** Shared by tool exposure, platform instructions and the read-only obligation projection. */
export function deriveToolCapabilities(scope: ToolCapabilityScope) {
  const isolated = scope.roomRuleTurn?.kind === 'player' || scope.memberContextMode === 'private' ||
    scope.memberContextMode === 'writing';
  const publicCross = !isolated && !scope.visibility && scope.toolPolicyVersion === 'cross-action-v1';
  const normal = !isolated && !scope.projectReview;
  const projectReader = publicCross && normal && isNativeProjectReadOnly(scope);
  const projectAuthor = publicCross && normal && scope.projectWork === true && !isNativeProjectReadOnly(scope);
  const projectReviewer = publicCross && !!scope.projectReview && !scope.projectWork;
  const obligations = publicCross && scope.obligationPolicy === true && (normal || projectReviewer);
  const continuation = obligations && normal && scope.continuationPolicy === 'durable-v1';
  return {
    isolated,
    projectAuthor,
    projectReader,
    projectReviewer,
    mayUseObligations: obligations,
    ...(scope.actionCustodyPolicy === 'exact-action-v1' && {mayHandleResponsibilityActions:obligations && supportsActionCustody(scope)}),
    ...(scope.progressPolicy==='adaptive-v1' && {mayRetryReport:continuation && supportsReportRetry(scope)}),
    mayReviewReport: continuation && scope.reportAcceptancePolicy === 'owner-review-v1',
    ...(scope.reportContinuationPolicy === 'same-child-v1' && {mayContinueReport:continuation && supportsReportContinuation(scope)}),
    mayRunProjectNpmTest: projectAuthor && scope.mayRunProjectNpmTest === true,
    mayRequestProjectReview: projectAuthor && scope.mayRequestProjectReview === true,
    mayExportProjectFile: projectAuthor && scope.mayExportProjectFile === true,
    mayProposeProject: publicCross && normal && !scope.projectWork && scope.mayProposeProject === true,
    mayRequestPublicStatement: publicCross && normal && scope.mayRequestPublicStatement === true,
    mayCoordinate: publicCross && normal && !scope.projectWork && scope.coordinationPolicy === 'decision-material-v1',
    mayUseProjectBrowser: publicCross && normal && scope.projectBrowser === true,
    mayPreviewProject: publicCross && normal && scope.projectPreview === true,
    mayResearchWeb: publicCross && normal && scope.webResearch === true,
    mayDeliverGit: projectAuthor && scope.gitDelivery === true,
    mayReadProjectMcp: projectAuthor && !!scope.workspaceGrant?.mcpReader,
    mayCheckProjectEnvironment: projectAuthor && scope.member?.carrier === 'codex-app-server' && scope.workspaceGrant?.mode === 'project-work' &&
      scope.workspaceGrant.nativeFileApprovals === true,
  };
}

export type ToolCapabilities = ReturnType<typeof deriveToolCapabilities>;

/** Positive author instructions appear only for capabilities in this exact execution. */
export function projectDelegationGuidance(capabilities: ToolCapabilities) {
  if (!capabilities.mayRequestProjectReview) return '';
  return (capabilities.mayRunProjectNpmTest
    ? '项目验证先用 project_npm_test 取得实际 snapshotSha256 作为 delivery.version，'
    : '项目评审须使用本轮已有实际测试回执的 snapshotSha256 作为 delivery.version；缺少回执时说明受阻，') +
    '并填写获准 projectReview.paths。';
}

export function reportReturnGuidance(capabilities: ToolCapabilities) {
  if (!capabilities.mayReviewReport || capabilities.projectAuthor) return '';
  return '\n本轮接回为只读处理，不具备项目修改或新建项目评审权限。若收到项目报告，先用 obligation_list 核对当前报告与可用动作；需要补充或返工时，在接受前沿同一子委托调用 obligation_review_report 的 supplement 或 rework。accept 仅接受本版报告，决定记录后不可改写；' + (capabilities.mayContinueReport ? '已接受后确需补证，按 obligation_list 的可用动作调用 obligation_continue_report，沿同一 childId、原受验版本另起报告轮次，旧决定不变；每根最多四次显式续办。授权失效、版本变化或续办不可用时如实说明受阻，不扩大权限、不声称任务已完成。\n' : '已接受后仍有未完成工作时如实说明阻塞，不重复新派项目评审，不声称任务已完成。\n');
}
