import { isNativeProjectGrant } from '../../shared/collaboration.js';
import { requestsPullRequest } from './project-pulls.js';
import { randomUUID } from 'node:crypto';
import type { Conversation, Member, ProjectIntent, RoutingDecision, SendMessage, WorkspaceGrant } from '../../shared/collaboration.js';
import { AppError, now } from '../store.js';
import type { CollaborationStore } from './store.js';
import { verifyWorkspace } from './workbench.js';

interface StoredIntent extends ProjectIntent {
  input: SendMessage;
  routing: RoutingDecision;
  originFence?: { sourceRevision: number; cancelRevision: number; inputRevision: number; cursor: number };
}
type IntentState = 'pending' | 'cancelled' | 'sent';

// An existing project grant is the authority; this only honors a user choosing
// consultation for this message. Questions and topic words do not grant access.
const explicitConsultation = /(?:仅讨论|只读|只讨论|仅咨询|只咨询|先别动|\bread[ -]only\b|\b(?:only discuss|discussion only)\b)/i;
const projectObject = /(?:源码|代码|文件|目录|项目|仓库|脚本|程序|函数|组件|用例|测试|缺陷|月报|流水|对账|\b(?:file|directory|folder|repo|repository|source|code|script|function|component|test|bug|report|csv)\b|[\w-]+\.(?:tsx?|jsx?|py|rs|go|java|md|csv|json|ya?ml|txt)\b)/i;

// Generic scope grammar, fully anchored: [reference] [quantity] object, optionally
// inside a generic project/repository/workspace. Any named qualifier (backup,
// old.csv, a subdirectory) remains local; a trailing "所有文件" cannot widen it.
const scopeReference = '(?:(?:这(?:个|些)?|那(?:个|些)?|本|该|当前|现有)(?:的)?)?';
// Distributive universals may include a numeral/classifier (任何一个/每行);
// a bare numeral/classifier (一个文件) does not itself mean the whole project.
const scopeQuantity = '(?:(?:任何|任意|每)(?:一?(?:个|份|项|段|行|处))?|所有|整个|全部|一切)?';
const scopeContainer = scopeReference + scopeQuantity + '(?:项目|仓库|工作区)';
const scopeObject = scopeReference + scopeQuantity + '(?:项目|仓库|工作区|源?代码|源码|文件)';
const scopeLocation = '(?:中|内(?:部)?|里(?:面)?)(?:的)?';
const scopeRelation = '(?:' + scopeLocation + '|的)?';
const genericProjectScope = new RegExp('^(?:' + scopeObject + '|' + scopeContainer + scopeLocation + '|' + scopeContainer + scopeRelation + scopeObject + ')$','u');
function isWholeProjectObject(scope: string) {
  const object = scope.trim().replace(/(?:都|均|一律)$/u,'').trim();
  return !object || genericProjectScope.test(object.replace(/\s+/gu,'')) ||
    /^(?:to\s+)?(?:(?:any|all)(?:\s+of\s+the)?\s+|the\s+(?:entire\s+)?)?(?:files?|code|projects?|repositor(?:y|ies))$/iu.test(object);
}

// Match participant addresses with routing's longest-alias and token-boundary rules.
// Quoted code and ordinary occurrences of a member's name remain task content.
function withoutMemberAddresses(content: string, members: Member[]) {
  const aliases = members.flatMap(m => [m.id, m.name, ...(m.aliases ?? [])]).filter(Boolean)
    .sort((a,b) => b.length-a.length).map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!aliases.length) return content;
  const pattern = new RegExp('```[\\s\\S]*?(?:```|$)|~~~[\\s\\S]*?(?:~~~|$)|`[^`\\n]*`|@(?:' + aliases.join('|') + ')(?![A-Za-z0-9_-])', 'gi');
  return content.replace(pattern, match => match.startsWith('@') ? ' '.repeat(match.length) : match);
}

function withoutNegatedChanges(content: string) {
  const boundary = /[，。；！？,\n;!?]|\.(?=\s|$)|(?:但是|但|不过|而是|同时|然后|并且|并请|再请)|\b(?:but|however|then)\b/iu;
  // A request can address the actor between the negation and the action ("无需你修复").
  // A preposed object is local to the same clause; never consume "但请修改 another.ts".
  const negative = new RegExp(String.raw`(?:不要求|不要|别|勿|禁止|不得|不许|不允许|暂不|不必|无需|不需要|不用|不)\s*(?:(?:你们?|您(?:们)?|大家|各位(?:成员|同学|老师)?|该成员|这位成员)(?:这边)?\s*)?(?:(?:亲自|帮忙|帮我|替我|再|来|去)\s*){0,2}(?:(?:对|把|将)(?<preposedObject>(?:(?!${boundary.source})[\s\S]){1,40}?))?(?:(?:做|进行)(?:任何)?\s*)?(?:修改|更改|改动|编辑|写入|写|改|删除|覆盖|修复|修好|重构|实现|新增|新建|创建|复制|拷贝|生成|整理|导出|另存|保存|补充)|\b(?:do\s+not|don['’]t|never|must\s+not|no\s+need\s+to)\s+(?:edit|modify|write|change|alter|update|overwrite|delete|remove|fix|implement|refactor|create|copy|export|save|generate|make\s+(?:any\s+)?changes?)\b|\b(?:avoid|without)\s+(?:editing|modifying|writing|changing|altering|updating|overwriting|deleting|removing)\b`,'giu');
  let text = '', cursor = 0, negated = false, wholeProject = false;
  for (const match of content.matchAll(negative)) {
    if (match.index < cursor) continue;
    const tail = content.slice(match.index + match[0].length), stop = tail.search(boundary);
    const object = stop < 0 ? tail : tail.slice(0,stop);
    // Resolve the same object in all three positions: "修改 old.csv", "对 old.csv
    // 进行修改", and "old.csv 不要修改". A previous clause cannot supply its object.
    let clauseStart = cursor;
    for (const separator of content.slice(cursor,match.index).matchAll(new RegExp(boundary.source,'giu'))) {
      clauseStart = cursor + separator.index + separator[0].length;
    }
    const subject = content.slice(clauseStart,match.index).trim();
    const hasSubject = !!subject && !subject.includes('@') && (isWholeProjectObject(subject) || projectObject.test(subject) || /(?:工作区|材料|表格|清单|报告|草稿|文案)/u.test(subject));
    const preposed = match.groups?.preposedObject?.trim();
    const topical = !preposed && !object.trim() && hasSubject;
    const scope = preposed || (topical ? subject : object);
    // A global prohibition still wins; "这次不要修改" has no explicit object and
    // keeps the original conservative rule. A named/local object affects only itself.
    wholeProject ||= isWholeProjectObject(scope);
    const end = match.index + match[0].length + object.length;
    const start = topical ? clauseStart : match.index;
    text += content.slice(cursor,start) + ' '.repeat(end-start);
    cursor = end; negated = true;
  }
  return { text: text + content.slice(cursor), negated, wholeProject };
}

const consultationOnly = (content: string, members: Member[] = []) => {
  const text = withoutMemberAddresses(content,members), negative = withoutNegatedChanges(text);
  return explicitConsultation.test(text) || /(?:先解释|先分析)/u.test(text) || negative.wholeProject ||
    (negative.negated && !requestsProjectWork(content,members));
};

// This hint may ask for a folder. Only an explicit directory grant authorizes execution.
export function requestsProjectWork(content: string, members: Member[] = []) {
  const text = withoutMemberAddresses(content,members);
  if (explicitConsultation.test(text) || withoutNegatedChanges(text).wholeProject) return false;
  let authorRequest = content;
  let discussionText = content;
  const handoff = /(?:完成|修复|测试通过)(?:之)?后[，,\s]*(?:再)?(?:请|让)\s*@?([^，。；：,;:!?！？\n@]{1,64}?)\s*(?:独立)?(?:评审|审查|复核)/iu.exec(content);
  if (handoff) {
    const peer = handoff[1]!.trim().toLowerCase();
    const namedReviewer = ['同伴','另一位成员'].includes(peer) || members.some(m =>
      [m.id, m.name, ...(m.aliases ?? [])].some(name => name.toLowerCase() === peer));
    if (namedReviewer) {
      // Only the author clause can request project access. An explanation requested
      // inside the peer's review is local to that sentence; later instructions still apply.
      authorRequest = content.slice(0, handoff.index);
      const review = content.slice(handoff.index + handoff[0].length);
      const end = review.search(/[。！？!?；;\n]|\.(?=\s|$)/u);
      discussionText = authorRequest + (end < 0 ? '' : review.slice(end));
    }
  }
  authorRequest = withoutNegatedChanges(withoutMemberAddresses(authorRequest,members)).text;
  discussionText = withoutNegatedChanges(withoutMemberAddresses(discussionText,members)).text;
  if (/(?:如何|怎样|怎么|为什么|解释|介绍|先分析|\b(?:how (?:do|can|would)|explain)\b)/i.test(discussionText)) return false;
  if (!/(?:别|不要|暂不).{0,4}(?:跑|启动|运行)/.test(authorRequest) &&
      /(?:项目|开发服务).{0,8}(?:跑起来|启动起来)|(?:启动|运行).{0,6}(?:开发服务|项目预览)|npm run dev/i.test(authorRequest)) return true;
  if (requestsPullRequest(authorRequest)) return true;
  if (!/(?:不要|别|无需|暂不)(?:运行|执行)|\b(?:do not|don't) run\b/i.test(authorRequest) &&
      /(?:项目|仓库|工作区|\b(?:project|repo|workspace)\b)/i.test(authorRequest) &&
      /(?:运行|执行|\brun\s+)(?:一下)?\s*[`'"]?(?:(?:node|git)\s+--version|(?:\/bin\/)?pwd)\b/i.test(authorRequest)) return true;
  if (/(?:推送|推到|推至|提交并推|\bgit\s+(?:push|commit)\b|\bpush\s+(?:to|the|my|this)\b)/i.test(authorRequest) &&
      !/(?:不要|无需|别|暂不|勿).{0,12}(?:推送|推到|提交)|\b(?:do not|don.t) (?:push|commit)/i.test(authorRequest)) return true;
  if (/(?:跑(?:一下|一遍|全部|通)?测试|运行.{0,8}(?:测试|命令|脚本)|\brun (?:the |all )?(?:tests?|pytest|npm)\b)/i.test(authorRequest)) return true;
  const modifies = /(?:修复|修好|改掉|改一下|编辑|修改|重构|实现|新增|新建|创建|写入|复制|拷贝|写个|写一个|生成|整理|导出|另存|保存(?:到|至)|补(?:一个|上|充)|\b(?:fix|implement|refactor|edit|update|create|copy|write|export|save|generate)\b)/i;
  return modifies.test(authorRequest) && projectObject.test(authorRequest);
}

export class ProjectIntents {
  constructor(private readonly store: CollaborationStore) {}
  private get port() { return this.store.artifacts.port; }

  private read(id: string) {
    const row = this.store.db.prepare('SELECT state,value FROM cc_project_intents WHERE id=?').get(id) as { state: IntentState; value: string } | undefined;
    return row && { state: row.state, intent: JSON.parse(row.value) as StoredIntent };
  }
  private summary({ id, conversationId, content, memberIds, revision, createdAt, origin, input }: StoredIntent): ProjectIntent {
    return { id, conversationId, content, memberIds, revision, createdAt, ...(input.responsibilityGuard && {responsibilityGuard:'required-v1' as const}), ...(origin ? { origin } : {}) };
  }
  pending(cid: string): ProjectIntent[] {
    const rows = this.store.db.prepare("SELECT value FROM cc_project_intents WHERE conversation_id=? AND state='pending' ORDER BY rowid").all(cid) as { value: string }[];
    return rows.map(row => this.summary(JSON.parse(row.value)));
  }
  requirePending(cid: string, id: unknown, revision?: unknown): StoredIntent {
    const row = typeof id === 'string' ? this.read(id) : undefined;
    if (!row || row.intent.conversationId !== cid) throw new AppError(404, '找不到此会话的项目委托。');
    if (row.state !== 'pending' || (revision !== undefined && revision !== row.intent.revision)) throw new AppError(409, '这条委托已经处理或发生变化，请刷新会话。');
    return row.intent;
  }
  private assertAvailable(targets: string[], grant?: WorkspaceGrant) {
    for (const target of targets) {
      const capability = this.store.workbench.projectCapability(target, grant);
      if (!capability.available) throw new AppError(409, capability.reason || '此成员的项目执行能力尚不可用。', 'project_work_unavailable');
    }
  }
  private authorized(c: Conversation, grant: WorkspaceGrant | undefined, targets: string[]) {
    return isNativeProjectGrant(grant) && grant.conversationId === c.id && targets.every(t =>
      grant.memberIds?.includes(t) && typeof grant.memberBindings?.[t] === 'string' && grant.memberBindings[t] === this.store.workbench.projectMemberBinding(t));
  }

  private authorizedProjectContext(c: Conversation, input: SendMessage, targets: string[]) {
    if (this.store.options.atomicFollowup !== true || c.importedFor || c.archivedAt || c.deletedAt ||
        input.privateTo || input.publicStatementFor || input.excerptRefs || input.excerptTargets || input.resolveWhenIdle ||
        (!isNativeProjectGrant(c.workspaceGrant) && consultationOnly(input.content,this.store.members())) || targets.length !== 1 || !this.authorized(c,c.workspaceGrant,targets)) return false;
    const member = this.store.members().find(m => m.id === targets[0] && m.enabled && !m.deletedAt && c.memberIds.includes(m.id));
    return !!member && ['claude-cli','codex-app-server'].includes(member.carrier) &&
      this.store.workbench.projectCapability(member.id,c.workspaceGrant).available;
  }

  private save(intent: StoredIntent) {
    if (this.pending(intent.conversationId).length >= 20) throw new AppError(409, '请先处理会话中等待选择项目的委托。');
    this.store.db.prepare('INSERT INTO cc_project_intents VALUES(?,?,?,?)').run(intent.id, intent.conversationId, 'pending', JSON.stringify(intent));
    this.port.event(intent.conversationId, 'project.intent_waiting', { intentId: intent.id, memberIds: intent.memberIds, origin: intent.origin });
    return { intent: this.summary(intent) };
  }

  propose(invocationId: string, args: Record<string, unknown>, callId: string) {
    return this.port.tx(() => {
      this.store.visibility.assertTool(invocationId, 'project_work_propose');
      const i = this.store.invocation(invocationId), contract = this.store.contract(i.id);
      if (contract.responsibilityGuard) throw new AppError(409,'本轮责任保障不支持中途转入另一条项目执行。请说明尚缺的项目授权；用户可选择并授权目录后重新委托。原责任仍须如实交付或保留未完成状态。','guard_project_transition_unsupported');
      if (i.status !== 'running' || i.acceptance !== 'accepted' || contract.toolPolicyVersion !== 'cross-action-v1' || !contract.mayProposeProject || contract.projectWork || contract.visibility) {
        throw new AppError(403, '仅已接受的普通公开咨询可以提议项目后续工作。');
      }
      const source = this.store.visibility.primary(i.id), response = this.store.response(i.responseId);
      this.store.visibility.validateInvocation(i.id);
      if (!callId || source.kind !== 'user' || source.visibility || source.withdrawnAt || source.projectConsultation ||
          this.store.detail(i.conversationId).consumptions.some(c => c.responseId === i.responseId && c.sourceId !== source.id)) {
        throw new AppError(409, '提议需要准确、单一且仍可用的公开委托。');
      }
      const step = args.nextStep;
      if (Object.keys(args).length !== 1 || typeof step !== 'string' || !step.trim() || step.length > 2000 || step.trim() === source.content.trim()) {
        throw new AppError(400, '请只描述根据当前进展还需完成的下一步。');
      }
      const nextStep = step.trim();
      // Repeating the same proposal returns its original receipt, including if the user dismissed it.
      return this.port.command('project-followup:' + i.id, { nextStep, sourceRevision: source.revision, inputRevision: response.inputRevision }, () => {
        const origin = { invocationId: i.id, sourceId: source.id, responseId: i.responseId, memberId: i.memberId };
        const routing = { id: randomUUID(), targets: [i.memberId], reason: 'accepted_followup', policyVersion: 'project-followup-v1',
          historyCursor: contract.historyCutoff, configurationRevision: this.store.configurationRevision() };
        const saved = this.save({ id: randomUUID(), conversationId: i.conversationId, revision: 1, content: nextStep, createdAt: now(),
          memberIds: [i.memberId], routing, input: { content: nextStep, requestId: randomUUID(), deliveryMode: 'next_turn' }, origin,
          originFence: { sourceRevision: source.revision, cancelRevision: i.cancelRevision ?? 0, inputRevision: response.inputRevision, cursor: this.store.cursor() } });
        return { intentId: saved.intent.id, origin, awaitingUser: true };
      }).result;
    });
  }

  private checkOrigin(intent: StoredIntent) {
    if (!intent.origin) return;
    const origin = intent.origin, fence = intent.originFence;
    const i = this.store.invocation(origin.invocationId), source = this.store.visibility.primary(i.id), response = this.store.response(i.responseId);
    this.store.visibility.validateInvocation(i.id);
    if (!fence || i.conversationId !== intent.conversationId || i.memberId !== origin.memberId || i.responseId !== origin.responseId ||
        !['succeeded', 'failed'].includes(i.status) || i.teardown !== 'confirmed' || i.acceptance !== 'accepted' ||
        (i.cancelRevision ?? 0) !== fence.cancelRevision || response.inputRevision !== fence.inputRevision ||
        source.id !== origin.sourceId || source.revision !== fence.sourceRevision || source.visibility || source.withdrawnAt ||
        this.store.db.prepare("SELECT 1 FROM cc_events WHERE conversation_id=? AND id>? AND type='workspace.revoked' LIMIT 1").get(intent.conversationId, fence.cursor)) {
      throw new AppError(409, '原执行尚未确认退出，或其来源、权限已经变化。请核对原执行。');
    }
  }

  private hasActiveAuthor(c: Conversation, targets: string[]) {
    if (targets.length !== 1 || !this.authorized(c,c.workspaceGrant,targets)) return false;
    return this.store.invocations(c.id).some(run => {
      if (run.memberId !== targets[0] || !['prepared','running'].includes(run.status)) return false;
      const contract = this.store.contract(run.id);
      const primary = this.store.visibility.primary(run.id);
      return contract.projectWork && !contract.visibility && !contract.projectReview && !primary.projectRepair &&
        !primary.projectCiRepair && !primary.allowReviewRevision && !primary.allowCiRepair && !primary.attachmentIds?.length &&
        contract.workspaceGrant?.revision === c.workspaceGrant?.revision;
    });
  }

  private followsCompletedWork(c: Conversation, targets: string[]) {
    if (targets.length !== 1 || !isNativeProjectGrant(c.workspaceGrant)) return false;
    const detail = this.store.detail(c.id);
    const last = detail.messages.findLast(message => message.author === 'user');
    const source = last && detail.sources.find(row => row.id === last.sourceId);
    if (!source?.projectWork || source.withdrawnAt || source.visibility || source.requestedTargets.length !== 1 ||
        source.requestedTargets[0] !== targets[0] || source.projectGrantRevision !== c.workspaceGrant.revision) return false;
    const delivery = detail.deliveries.find(d => d.sourceId === source.id && d.memberId === targets[0]);
    return !!delivery?.responseId && detail.invocations.some(i => i.responseId === delivery.responseId &&
      i.status === 'succeeded' && i.acceptance === 'accepted' && i.teardown === 'confirmed');
  }

  submit(cid: string, input: SendMessage, hasRunningService?: () => boolean) {
    this.store.validateResponsibilityGuardInput(cid,input);
    // N6 may append a public work request only to an active turn with matching project access.
    const conversation = this.store.workbench.conversation(cid);
    const participants = this.store.members().filter(member => conversation.memberIds.includes(member.id) && member.enabled && !member.deletedAt);
    const explicitWork = requestsProjectWork(input.content, participants);
    const nativeGrant = isNativeProjectGrant(conversation.workspaceGrant);
    const consult = !nativeGrant && this.store.options.atomicFollowup === true && consultationOnly(input.content,participants);
    const projectContext = (this.store.options.atomicFollowup === true || conversation.workspaceGrant?.mode === 'project-read-only') && !consult && !!input.content.trim() && nativeGrant;
    const continuation = !input.replyTo && !input.attachmentIds?.length &&
      /^(?:@[^@，,。!！\n]{1,60}?[\s，,]+)?(?:请)?(?:继续(?:做|实施|修改|上次的工作)?|接着(?:做|改|上次的工作)|沿用上次(?:的)?约定继续|continue(?: the previous work)?)[。！.!\s]*$/i.test(input.content.trim());
    // During a public project turn a short instruction can refer to the active work
    // without repeating a filename or starting with a special command.
    const plainGuidance = !!input.content.trim() && !input.replyTo && !input.attachmentIds?.length &&
      !/(?:只读|只讨论|仅讨论|先解释|仅咨询|如何|怎么|为什么|[？?])/u.test(input.content);
    const changesPage = plainGuidance && /(?:再加|再补|改成|换成|禁用|启用|显示|隐藏|校验|修正|change|add|disable|enable)/iu.test(input.content) &&
      !/(?:不要改|不要修改|先别动)/u.test(input.content);
    const publicWork = !consult && !input.publicStatementFor && !input.privateTo && !input.excerptRefs && !input.excerptTargets && !input.resolveWhenIdle &&
      (projectContext || explicitWork || continuation || (plainGuidance && conversation.workspaceGrant?.mode === 'project-work'));
    if (!publicWork) {
      if (!this.store.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('message:' + input.requestId) && this.store.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('project-submit:' + input.requestId)) throw new AppError(409, '此请求标识已用于另一条项目委托。', 'idempotency_conflict');
      return this.store.send(cid, input);
    }
    return this.port.tx(() => {
      const c = this.store.workbench.conversation(cid);
      // Includes ordinary messages committed by older versions. Never turn a replay into a new intent.
      if (this.store.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('message:' + input.requestId)) return this.store.send(cid, input);
      const result = this.port.command('project-submit:' + input.requestId, { cid, input }, () => {
        if (c.importedFor || this.store.visibility.validateSend(cid, input)) return this.store.send(cid, input);
        this.store.workbench.compose(cid, input);
        let routing: RoutingDecision;
        try { routing = this.store.previewRoute(cid, input.content); }
        catch (e) { if (e instanceof AppError && e.code === 'no_routable_member') return this.store.send(cid, input); throw e; }
        const targets = routing.targets;
        if (c.workspaceGrant?.mode === 'project-read-only') {
          if (!this.authorized(c,c.workspaceGrant,targets)) throw new AppError(409,'当前只读项目授权未覆盖本条委托的成员，请重新核对权限。','project_grant_changed');
          this.assertAvailable(targets,c.workspaceGrant); verifyWorkspace(c.workspaceGrant);
          return this.store.send(cid,input,{routing,work:true});
        }
        if (!explicitWork && !this.authorizedProjectContext(c,input,targets)) {
          const active = this.hasActiveAuthor(c,targets);
          const previous = (continuation || changesPage) && this.followsCompletedWork(c,targets);
          const preview = targets.length === 1 && changesPage && hasRunningService?.();
          if (!(active || previous || preview) || !this.authorized(c,c.workspaceGrant,targets)) return this.store.send(cid,input);
        }
        if (!targets.some(t => this.store.members().some(m => m.id === t && (m.carrier === 'claude-cli' || m.carrier === 'codex-app-server')))) return this.store.send(cid, input);
        if (this.authorized(c, c.workspaceGrant, targets) && targets.every(t => this.store.workbench.projectCapability(t, c.workspaceGrant).available)) {
          verifyWorkspace(c.workspaceGrant!);
          return this.store.send(cid, input, { routing, work: true });
        }
        const intent: StoredIntent = { id: randomUUID(), conversationId: cid, revision: 1, content: input.content, createdAt: now(), memberIds: targets, input, routing };
        return this.save(intent);
      });
      if ('intent' in result.result && result.replayed && this.read(result.result.intent.id)?.state === 'cancelled') {
        return { intent: { ...result.result.intent, state: 'cancelled' as const } };
      }
      return result.result;
    });
  }

  continue(cid: string, id: string, revision: number, work: boolean) {
    const intent = this.requirePending(cid, id, revision);
    this.checkOrigin(intent);
    const c = this.store.workbench.conversation(cid);
    if (c.archivedAt || c.deletedAt || c.importedFor || this.store.visibility.validateSend(cid, intent.input)) throw new AppError(409, '此会话的可见范围或状态已变化，请重新提交委托。');
    if (!intent.memberIds.every(t => c.memberIds.includes(t) && this.store.members().some(m => m.id === t && m.enabled && !m.deletedAt))) throw new AppError(409, '原委托目标已不可用，请取消并重新选择成员。');
    if (work) {
      if (!this.authorized(c, c.workspaceGrant, intent.memberIds)) throw new AppError(409, '项目授权未覆盖原委托的全部目标。');
      this.assertAvailable(intent.memberIds, c.workspaceGrant);
      verifyWorkspace(c.workspaceGrant!);
    }
    const delivery = this.store.send(cid, intent.input, { routing: intent.routing, work, origin: intent.origin });
    this.store.db.prepare("UPDATE cc_project_intents SET state='sent' WHERE id=?").run(id);
    this.port.event(cid, 'project.intent_sent', { intentId: id, sourceId: delivery.source.id, work });
    return delivery;
  }

  resolve(cid: string, id: string, action: 'cancel' | 'consult', expected: number, requestId: string) {
    return this.port.tx(() => this.port.command('project-resolution:' + requestId, { cid, id, action, expected }, () => {
      this.requirePending(cid, id, expected);
      if (action === 'consult') return this.continue(cid, id, expected, false);
      this.store.db.prepare("UPDATE cc_project_intents SET state='cancelled' WHERE id=?").run(id);
      this.port.event(cid, 'project.intent_cancelled', { intentId: id });
      return { cancelled: true };
    }));
  }
}
