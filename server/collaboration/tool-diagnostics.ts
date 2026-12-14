import { AppError } from '../store.js';

// Only fixed, reviewed templates cross the runtime boundary. Neither error.message
// nor arbitrary metadata is reflected, even when a caller supplies a known code.
export const reportLimits = {summary:2000,content:20000,findings:20,'findings[]':1000} as const;
type ReportField = keyof typeof reportLimits;
// A plain AppError with the same code cannot introduce arbitrary parameters.
const lengthDiagnostics = new WeakMap<AppError, string>();
export function reportLengthError(field:ReportField, actual:number): AppError {
  if (!Object.hasOwn(reportLimits,field) || !Number.isSafeInteger(actual) || actual < 0) throw new TypeError('Invalid report length');
  const unit = field === 'findings' ? '项' : '个字符';
  const instruction = field === 'summary'
    ? '请精简 summary，把完整报告放入 content（最多 20000 个字符），用新调用沿原委托和版本提交。'
    : '请精简该字段，用新调用沿原委托和版本提交。';
  const text = '报告未提交。'+field+' 实际 '+actual+' '+unit+'，上限 '+reportLimits[field]+' '+unit+'。'+instruction;
  const error = new AppError(400,text,'report_length_exceeded');
  lengthDiagnostics.set(error,text);
  return error;
}
const diagnostics = {
  report_binding_mismatch:{status:409,text:'报告未提交。version 与当前子委托不一致。请用 obligation_list 读取该子委托的 version 原值，不能填写 revision 或正文标题。核对 operationRecords，确认错版动作已拒绝且未提交后明确取消错版动作，再按准确版本提交。不同版本不能互作替代。'},
  report_invalid_text:{status:400,text:'报告未提交。summary 和提供的 content 必须是非空文本，findings 必须是非空文本列表。请核对后沿同一版本重新提交。'},
  report_draft_unavailable:{status:409,text:'未找到本次委托可复用的未提交草稿。请用 obligation_list 核对草稿编号及版本，或直接填写 content。'},
  report_version_changed:{status:409,text:'当前委托正文与该版本的原稿不同。沿原稿重试请用 obligation_retry_report。若材料已修改，请另列新版或省略 version 以绑定新请求。'},
  report_retry_unavailable:{status:409,text:'本轮不具备重试原稿的条件。请用 obligation_list 核对原子委托、版本、执行释放与失败处置。已有报告请沿原版验收或补充。'},
  verification_invalid:{status:409,text:'核验契约或逐项报告不完整。请用 obligation_list 读取本次 verification.key 和全部判据 ID，逐项填写判断与依据；未启用核验的委托无需填写。'},
  verification_outcome_mismatch:{status:409,text:'总体结论与逐项判断不一致：任一 not_met 为 failed，否则有 unknown 为 blocked，全部 met 才为 passed。请按受检对象填写，报告完成不等于对象通过。'},
  verification_disagreement:{status:409,text:'负责人和作者的逐项判断存在分歧，不能接受这版报告。请沿同一子委托补充或返工，保留双方原判断。'},
  verification_material_unavailable:{status:409,text:'核验材料尚未完整绑定。请用 obligation_list 选择已提供的公开文本；文件、图片、私密材料和工具结果尚不支持此核验契约。'},
  verification_material_changed:{status:409,text:'原核验材料已变化或不可访问。旧摘要不恢复读取权，请按当前获准材料重新委托。'},
  verification_material_budget:{status:409,text:'所选核验材料超过完整传送上限。请拆分明确的核验委托，不能把省略的材料视作已提供。'},
  verification_evidence_unavailable:{status:409,text:'引用不属于本次完整提供的核验材料，或所引原文不在该版本中。请核对材料清单，不猜测其他来源的编号。'},
  verification_delivery_blocked:{status:409,text:'本次逐项核验尚未满足原交付条件。请核对准确报告、负责人决定和缺少的证据；接受失败报告不能满足必须通过的目标。'},
  action_unavailable:{status:404,text:'本轮没有这项可处理的责任动作。请用 obligation_list 核对 operationRecords，不猜测其他成员或来源的编号。'},
  action_unknown:{status:409,text:'原动作结果尚未确认。请用 obligation_action_inspect 核对原命令回执；不能自动重放，也不能认定未提交。'},
  action_disposed:{status:409,text:'原动作已经提交，或已有固定取消、替代决定。请核对原回执，不覆盖历史处置。'},
  action_replacement_invalid:{status:409,text:'替代必须关联同一责任、目标、版本下真实提交的后继动作。其他动作的成功不能消除这项失败。'},
  action_not_rejected:{status:409,text:'原动作尚未证明明确拒绝且未提交，不能取消或替代。请先核查原回执；仍未知时如实说明受阻。'},
  action_attention_required:{status:409,text:'本轮仍有未处置的责任动作。请用 obligation_list 和 obligation_action_inspect 逐项核对，明确取消、有效替代或说明受阻；不能用等待、交接或最终交付隐藏失败。'},
  action_invalid:{status:400,text:'责任动作查询或处置参数无效。请使用本轮 operationRecords 中的准确 operationId，并按工具 Schema 填写决定和理由。'},
  action_rejected:{status:409,text:'这次调用已有明确拒绝记录。请核对原动作；有意重试需要新的调用，结果未知时不得重试。'},
  report_continuation_unavailable: {status:409, text:'本轮不能续办这份报告。请用 obligation_list 核对准确主责任、最新报告与可用动作；不要猜测编号或扩大原授权。'},
  report_continuation_not_accepted: {status:409, text:'最新报告尚未接受，不能按接受后续办。需要补充时，请在原报告上选择 supplement 或 rework，不改写既有决定。'},
  report_continuation_conflict: {status:409, text:'原责任仍有其他在途安排，或报告执行尚未确认释放。请核对原回执，暂不重复续办。'},
  report_continuation_limit: {status:409, text:'本项责任已用尽四次显式报告续办机会。请如实说明尚未解决的问题，不另建责任绕过次数限制。'},
  report_continuation_changed: {status:409, text:'预检期间责任、报告或来源已变化，本次未续办。请重新读取 obligation_list 后决定下一步。'},
  report_continuation_snapshot_changed: {status:409, text:'当前项目无法确认为报告对应的原快照，本次未续办。请核对实际版本与原授权，不能以新文件补证旧版本。'},
  report_unavailable: {status:409, text:'当前执行无权处理这份报告，或报告不属于本次准确委托。请用 obligation_list 核对本轮可见的报告；不要猜测编号。'},
  report_review_unavailable: {status:409, text:'当前主责任或验收权限已变化，暂不能决定报告。请用 obligation_list 核对本轮责任与可用动作。'},
  report_already_decided: {status:409, text:'这版报告已有固定验收决定，不能再次 accept、supplement 或 rework。请用 obligation_list 核对已有决定，保留原报告；需要继续处理时如实说明尚未完成的工作。'},
  report_revision_stale: {status:409, text:'所填版次不是当前送达的报告版次。请用 obligation_list 读取准确 reportRevision 后再决定，不改写旧版报告。'},
  report_not_pending: {status:409, text:'这份子委托当前没有尚待决定的已送达报告。请用 obligation_list 核对状态，不重复派发或决定旧报告。'},
  project_review_unavailable: {status:403, text:'本轮没有新建项目评审的权限。报告回程可先用 obligation_list 核对原报告；未决定的报告可沿原授权选择 supplement 或 rework，接受后的决定不可改写。'},
  project_review_required: {status:409, text:'项目复验必须沿用项目评审权限。本轮若为只读回程，请用 obligation_list 核对原报告的可用动作；未决定时可选择 supplement 或 rework，不以普通协作替代项目评审。'},
  project_review_authority_changed: {status:409, text:'原项目评审的来源、成员或授权已变化，当前不能沿原报告补充或返工。请核对授权与原委托，保留已有报告，不自行扩大权限。'},
  report_subject_not_passed: {status:409, text:'子委托未通过原目标约定的检查，不能完成最终交付。接受一份有效的失败报告不等于对象通过；请核对报告并继续处理或如实说明受阻。'},
} as const;

export type SafeToolDiagnosticCode = keyof typeof diagnostics;

export function safeToolDiagnostic(code: SafeToolDiagnosticCode, status: number = diagnostics[code].status): AppError {
  return new AppError(status, diagnostics[code].text, code);
}

export function safeToolDiagnosticText(error: unknown): string | undefined {
  if (!(error instanceof AppError)) return;
  if (error.code === 'report_length_exceeded' && error.status === 400) return lengthDiagnostics.get(error);
  if (!Object.hasOwn(diagnostics, error.code)) return;
  const entry = diagnostics[error.code as SafeToolDiagnosticCode];
  return error.status === entry.status ? entry.text : undefined;
}
