import {runtimeMemberContextMode} from './member-context.js';
import { ContractHistory, migrateContractHistory } from './contract-history.js';
import {McpFailure} from './execution-failure.js';
import {canReportProgress} from './work-progress.js';
import { isNativeProjectGrant } from '../../shared/collaboration.js';
import { ExecutionCloseStore, migrateExecutionCloses, type ExecutionReleasePermit } from './execution-close-store.js';
import type { ExecutionCloseIdentity, ExecutionCloseReceipt, ExecutionLifecycleEvent, ManagedJobOwnerReceipt } from '../../shared/execution-lifecycle.js';
import { MAX_ROOM_MEMBERS } from '../../shared/room-limits.js';
import { safeToolDiagnostic } from './tool-diagnostics.js';
import { requestedEvidenceField, requestedItemNames } from './item-evidence.js';
import { externalTargets } from './external-operations.js';
import { requestsCiRepair, validateCiRepair } from './project-pulls.js';
import type { McpReaders } from './mcp-reader.js';
import { ProjectRevisions, requestsReviewRevision } from './project-revisions.js';
import { projectCodexAccountId } from './official-codex-history.js';
import { ProjectReviews, reviewPaths } from './project-review.js';
import { carrierNames } from '../../shared/collaboration.js';
import { CrossConversationService } from './cross.js';
import { ActionService } from './actions.js';
import { VisibilityService, scopeKey, privateScope, textDigest } from './visibility.js';
import { MemoryService } from './memory.js';
import { createHash, randomUUID } from 'node:crypto';
import type { HistoryLine, ImportedOrigin } from '../../shared/collaboration.js';
import type { SQLInputValue } from 'node:sqlite';
import type { AcceptanceEvidence, CollaborationAccount, CollaborationEvent, CollaborationInvocation, CollaborationResponse, Consumption, Conversation, ConversationDetail, ConversationMessage, CreateConversation, Delivery, DispatchBatch, Member, RuntimeEvent, SendMessage, SourceWork, ExecutionContractSnapshot, InputManifest, RoutingDecision, RecoveryCheck, RecoveryRequest, RuntimeInspection, HoldRecheck, InputExposure, NativeSessionBinding, NativeSessionIdentity, NativeSessionPlan } from '../../shared/collaboration.js';
import { AppError, canonical, now, Store } from '../store.js';
import { parseMentions, resolveRouting, withoutLeadingMemberAddress } from './routing.js';
import { assembleContext, CONTEXT_POLICY_VERSION } from './context.js';
import { nativeUsage, sessionFingerprint } from './continuity.js';
import { resolve, sep } from 'node:path';
import { ProjectExports } from './project-exports.js';
import { ProjectIntents } from './project-intents.js';
import { verifyWorkspace, WorkbenchService } from './workbench.js';
import { ArtifactService } from './artifacts.js';
import { InteractionService } from './interactions.js';
import { CooperationService, compareSources, unresolvedSourceSql } from './cooperation.js';
import { RoomMemberService } from './room-members.js';
import { migrateOpinions } from './opinions.js';
import { migrateVersionPackages, VersionPackageService } from './version-packages.js';
import { FactorService, migrateFactors } from './factors.js';
import { RoomRules } from './room-rules.js';
import { WerewolfRules, playerEvidence } from './werewolf.js';
import { canRequestPublicStatement, freezeMemberContext, requiresFreshMemberContext, validateMemberContext } from './member-context.js';
import {ResponsibilityActionService,migrateResponsibilityActions} from './responsibility-actions.js';
import { migrateObligations } from './obligations.js';
import { OrdinaryTaskService } from './tasks.js';

const id = () => randomUUID();
const pendingPublicText='成员已提交交付正文，结果见原委托。';
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
const terminal = new Set(['succeeded', 'failed', 'interrupted', 'cancelled']);
// Keep these predicates identical in the partial indexes and scheduler queries.
// An interrupted execution can be terminal without releasing its member.
const unfinishedSql = `coalesce(json_extract(value,'$.status'),'') NOT IN ('${[...terminal].join("','")}')`;
const occupiedSql = `(${unfinishedSql} OR json_extract(value,'$.teardown') IS NOT 'confirmed')`;
const supported = Object.keys(carrierNames);
function checkText(value: unknown, name: string, max = 20000): asserts value is string { if (typeof value !== 'string' || !value.trim() || value.length > max) throw new AppError(400, `${name} must contain 1–${max} characters.`); }
export interface Admission { batch: DispatchBatch; invocations: CollaborationInvocation[] }
interface FailureProof { sourceId: string; responseId: string; invocationId: string; callerMemberId: string; callerInvocationId: string; identity: 'strict' }

/** One SQLite transaction covers each domain transition; no provider calls inside. */
import { ObligationService } from './obligations.js';
import type { ObligationDelegation, ObligationDelegationInput } from '../../shared/obligations.js';

class GuardAdmissionFailure extends Error {
  constructor(readonly sourceId: string, readonly cause: unknown) { super('责任登记未完成，尚未启动成员。请查看原因后重验此投递。'); }
}

export class CollaborationStore {
  readonly factors: FactorService;
  readonly werewolf = new WerewolfRules(this);
  readonly roomRules = new RoomRules([this.werewolf]);
  readonly versionPackages: VersionPackageService;
  readonly obligations: ObligationService;
  readonly responsibilityActions: ResponsibilityActionService;
  private readonly executionCloses: ExecutionCloseStore;
  private readonly contractHistory: ContractHistory;
  readonly db;
  readonly roomMembers: RoomMemberService;
  readonly tasks: OrdinaryTaskService;
  readonly artifacts: ArtifactService;
  readonly interactions: InteractionService;
  readonly cooperation: CooperationService;
  readonly workbench: WorkbenchService;
  readonly projectExports: ProjectExports;
  readonly projects: ProjectIntents;
  readonly projectReviews: ProjectReviews;
  readonly projectRevisions = new ProjectRevisions(this);
  readonly visibility: VisibilityService;
  readonly memory: MemoryService;
  readonly cross: CrossConversationService; readonly actions: ActionService;
  private listeners = new Set<(events: CollaborationEvent[]) => void>();
  private cancellationListeners = new Set<(invocationIds: readonly string[]) => void>();
  private emitted: CollaborationEvent[] | undefined;
  constructor(readonly owner: Store, readonly options: { executionClosePolicy?: 'drain-v1'; atomicFollowup?: boolean; externalOperations?: import('./external-operations.js').ExternalOperationAdapter; mcpReaders?: McpReaders; workspace?: string; artifactDir?: string; singleProjectVm?: boolean; clock?: () => number; workspaceChangeBlock?: (conversationId:string) => import('../../shared/project-preview.js').WorkspaceChangeBlock | undefined; projectWorkAvailability?: (member: Member, account: CollaborationAccount, grant?: Conversation['workspaceGrant']) => { available: boolean; reason?: string; projectReadOnly?: true } } = {}) {
    this.db = owner.db;
    this.contractHistory = new ContractHistory(this.db);
    this.executionCloses = new ExecutionCloseStore({db:this.db,tx:fn=>this.tx(fn),invocation:id=>this.invocation(id),contract:id=>this.contract(id),
      saveInvocation:i=>this.saveInvocation(i),event:(cid,type,data)=>this.event(cid,type,data),validateJobAuthorization:id=>{this.requireProjectCapability(id,'projectPreview');},released:i=>{
        if(terminal.has(i.status)&&i.acceptance==='accepted')this.cooperation.observeTerminalEvidence(i);
        this.tasks.onInvocationChanged(i);
      }});
    this.factors = new FactorService(this);
    this.versionPackages = new VersionPackageService(this);
    this.roomMembers = new RoomMemberService(this.db);
    this.obligations = new ObligationService(this);
    this.responsibilityActions = new ResponsibilityActionService(this);
    this.tasks = new OrdinaryTaskService({ db: this.db, tx: fn => this.tx(fn), command: (key, input, fn) => this.command(key, input, fn),
      invocation: key => this.invocation(key), saveInvocation: i => this.saveInvocation(i), contract: key => this.contract(key), addSource: input => this.addSource(input),
      memberInstance: (cid,id) => this.roomMembers.resolve(cid,id), isCurrent: member => this.roomMembers.isCurrent(member),
      settleOffer: h => this.obligations.settleHandoffOffer(h),
      assertObligationHandoff: (o,invocationId,callId) => {
        const pending=this.responsibilityActions.unresolvedFor(o,{...(invocationId && callId && {excludeAttempt:{invocationId,callId}})});
        if(pending.length)throw safeToolDiagnostic('action_attention_required');
      },
      message: (conversationId, content, sourceId) => this.addMessage({ conversationId, content, sourceId, author: 'system' }), event: (conversationId, type, data) => this.event(conversationId, type, data) });
    this.artifacts = new ArtifactService({ db: this.db, tasks: this.tasks, tx: fn => this.tx(fn), command: (key, input, fn) => this.command(key, input, fn), invocation: key => this.invocation(key), contract: key => this.contract(key), addSource: input => this.addSource(input), event: (cid, type, data) => this.event(cid, type, data) }, options.artifactDir ?? resolve('.local-data/collaboration-artifacts'), options.workspace ?? '');
    this.interactions = new InteractionService(this.artifacts, id => this.checkNativeFilePermission(id), id => { this.requireProjectCapability(id,'gitDelivery'); return true; });
    this.cooperation = new CooperationService(this, options.clock);
    this.workbench = new WorkbenchService(this);
    this.projects = new ProjectIntents(this);
    this.projectExports = new ProjectExports(this);
    this.projectReviews = new ProjectReviews(this);
    this.visibility = new VisibilityService(this); this.memory = new MemoryService(this); this.cross = new CrossConversationService(this); this.actions = new ActionService(this);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cc_accounts (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_members (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES cc_accounts(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_conversations (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_werewolf (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_sources (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), sequence INTEGER NOT NULL UNIQUE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_commands (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_deliveries (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES cc_sources(id), member_id TEXT NOT NULL REFERENCES cc_members(id), response_id TEXT, status TEXT NOT NULL CHECK(status IN ('pending','consumed','held','withdrawn')), value TEXT NOT NULL, UNIQUE(source_id,member_id));
      CREATE TABLE IF NOT EXISTS cc_claims (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES cc_sources(id), source_revision INTEGER NOT NULL, targets TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_batches (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES cc_sources(id), claim_id TEXT NOT NULL REFERENCES cc_claims(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_invocations (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), batch_id TEXT NOT NULL REFERENCES cc_batches(id), member_id TEXT NOT NULL REFERENCES cc_members(id), response_id TEXT NOT NULL UNIQUE, account_snapshot TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_responses (id TEXT PRIMARY KEY, invocation_id TEXT NOT NULL UNIQUE REFERENCES cc_invocations(id), conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_consumptions (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES cc_sources(id), delivery_id TEXT NOT NULL UNIQUE REFERENCES cc_deliveries(id), response_id TEXT NOT NULL REFERENCES cc_responses(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_failure_proofs (source_id TEXT NOT NULL REFERENCES cc_sources(id), response_id TEXT NOT NULL REFERENCES cc_responses(id), value TEXT NOT NULL, PRIMARY KEY(source_id,response_id));
      CREATE TABLE IF NOT EXISTS cc_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), response_id TEXT UNIQUE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_evidence (id TEXT PRIMARY KEY, invocation_id TEXT NOT NULL REFERENCES cc_invocations(id), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cc_events (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), type TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS cc_sources_conversation ON cc_sources(conversation_id,sequence);
      CREATE INDEX IF NOT EXISTS cc_unresolved_sources ON cc_sources(id) WHERE ${unresolvedSourceSql};
      CREATE INDEX IF NOT EXISTS cc_unfinished_invocations ON cc_invocations(json_extract(value,'$.status')) WHERE ${unfinishedSql};
      CREATE INDEX IF NOT EXISTS cc_occupied_members ON cc_invocations(conversation_id,member_id) WHERE ${occupiedSql};
      CREATE INDEX IF NOT EXISTS cc_delivery_status ON cc_deliveries(status,source_id);
      CREATE INDEX IF NOT EXISTS cc_invocation_member ON cc_invocations(conversation_id,member_id);
      CREATE INDEX IF NOT EXISTS cc_invocation_account_revision ON cc_invocations(
        json_extract(account_snapshot,'$.id'),coalesce(json_extract(account_snapshot,'$.revision'),1));
      CREATE INDEX IF NOT EXISTS cc_event_conversation ON cc_events(conversation_id,id);
      CREATE INDEX IF NOT EXISTS cc_evidence_invocation ON cc_evidence(invocation_id);
      CREATE INDEX IF NOT EXISTS cc_batches_source ON cc_batches(source_id);
      CREATE INDEX IF NOT EXISTS cc_consumptions_source ON cc_consumptions(source_id);
      CREATE INDEX IF NOT EXISTS cc_responses_conversation ON cc_responses(conversation_id);
      CREATE INDEX IF NOT EXISTS cc_messages_conversation ON cc_messages(conversation_id);
    `);
    this.migrate();
    this.tx(() => {
      for (const a of [ { id: 'codex-cli', name: 'Codex 官方 CLI 登录', provider: 'codex', auth: 'cli', revision: 1 }, { id: 'claude-cli', name: 'Claude Code 官方 CLI 登录', provider: 'claude', auth: 'cli', revision: 1 } ] satisfies CollaborationAccount[]) this.db.prepare('INSERT OR IGNORE INTO cc_accounts VALUES(?,?)').run(a.id, JSON.stringify(a));
      const accounts=this.accounts();
      if (!accounts.some(a=>a.codexHome==='project')) {
        let accountId=projectCodexAccountId, suffix=2;
        while (accounts.some(a=>a.id===accountId)) accountId=projectCodexAccountId+'-'+suffix++;
        const dedicated: CollaborationAccount={id:accountId,name:'Codex 项目专用官方登录',provider:'codex',auth:'cli',codexHome:'project',revision:1};
        this.db.prepare('INSERT INTO cc_accounts VALUES(?,?)').run(dedicated.id,JSON.stringify(dedicated));
        this.configurationChanged();
      }
      for (const m of [{ id: 'codex', name: 'Codex', carrier: 'codex-app-server', accountId: 'codex-cli', enabled: true, revision: 1, instructions: '依据用户目标开展工作，必要时通过 collaboration_request 请求其他成员协作。不要把普通提及当作已交接。' }, { id: 'claude', name: 'Claude Code', carrier: 'claude-cli', accountId: 'claude-cli', enabled: true, revision: 1, instructions: '依据用户目标开展工作，必要时通过 collaboration_request 请求其他成员协作。普通完成后等待用户，除非有明确新的协作请求。' }] satisfies Member[]) this.db.prepare('INSERT OR IGNORE INTO cc_members VALUES(?,?,?)').run(m.id, m.accountId, JSON.stringify(m));
    });
  }
  private migrate(): void {
    this.tx(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS cc_schema (version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_meta (key TEXT PRIMARY KEY,value INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_contracts (id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL UNIQUE REFERENCES cc_invocations(id),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_routing (id TEXT PRIMARY KEY,source_id TEXT NOT NULL UNIQUE REFERENCES cc_sources(id),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_manifests (id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL UNIQUE REFERENCES cc_invocations(id),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_payloads (id TEXT PRIMARY KEY,prompt TEXT NOT NULL,digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_recovery_checks (id TEXT PRIMARY KEY,invocation_id TEXT NOT NULL REFERENCES cc_invocations(id),value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_hold_rechecks (id TEXT PRIMARY KEY,delivery_id TEXT NOT NULL REFERENCES cc_deliveries(id),value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS cc_recovery_checks_invocation ON cc_recovery_checks(invocation_id);
        CREATE INDEX IF NOT EXISTS cc_hold_rechecks_delivery ON cc_hold_rechecks(delivery_id);
        CREATE TABLE IF NOT EXISTS cc_native_sessions (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), member_id TEXT NOT NULL REFERENCES cc_members(id), sequence INTEGER NOT NULL, value TEXT NOT NULL, UNIQUE(conversation_id,member_id,sequence));
        CREATE TABLE IF NOT EXISTS cc_ordinary_tasks (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_task_handoffs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES cc_ordinary_tasks(id), conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL);`);
      for (const table of ['cc_artifacts', 'cc_artifact_versions', 'cc_artifact_approvals', 'cc_project_exports', 'cc_managed_jobs', 'cc_artifact_reviews', 'cc_runtime_interactions', 'cc_mention_groups', 'cc_input_exposures', 'cc_input_handoffs']) this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL); CREATE INDEX IF NOT EXISTS ${table}_conversation ON ${table}(conversation_id)`);
      this.db.exec('CREATE TABLE IF NOT EXISTS cc_artifact_contents(version_id TEXT PRIMARY KEY REFERENCES cc_artifact_versions(id), content TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS cc_queue_versions(conversation_id TEXT PRIMARY KEY REFERENCES cc_conversations(id), revision INTEGER NOT NULL)');
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS cc_queue_delivery_status AFTER UPDATE OF status ON cc_deliveries WHEN OLD.status <> NEW.status BEGIN
        INSERT INTO cc_queue_versions(conversation_id,revision) VALUES((SELECT conversation_id FROM cc_sources WHERE id=NEW.source_id),1)
        ON CONFLICT(conversation_id) DO UPDATE SET revision=revision+1;
      END`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS cc_attachments(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_attachment_contents(attachment_id TEXT PRIMARY KEY REFERENCES cc_attachments(id), content TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_configuration_previews(id TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_runtime_defaults(carrier TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cc_account_observations(id TEXT PRIMARY KEY REFERENCES cc_accounts(id), value TEXT NOT NULL)`);
      for (const table of ['cc_memories', 'cc_memory_versions']) this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id), value TEXT NOT NULL)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS cc_memory_materializations(version_id TEXT PRIMARY KEY REFERENCES cc_memory_versions(id),entry_id TEXT NOT NULL REFERENCES cc_memories(id),digest TEXT NOT NULL,created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS cc_read_cursors(conversation_id TEXT PRIMARY KEY REFERENCES cc_conversations(id),value TEXT NOT NULL)`);
      this.db.exec('CREATE TABLE IF NOT EXISTS cc_visibility_state(id INTEGER PRIMARY KEY CHECK(id=1),epoch INTEGER NOT NULL); INSERT OR IGNORE INTO cc_visibility_state VALUES(1,1)');
      for (const table of ['cc_cross_grants','cc_cross_transfers','cc_actions','cc_action_candidates','cc_action_verdicts','cc_action_waits','cc_condition_evidence']) this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES cc_conversations(id),value TEXT NOT NULL)`);
      this.db.exec('CREATE TABLE IF NOT EXISTS cc_condition_event_keys(wait_id TEXT NOT NULL REFERENCES cc_action_waits(id),event_id TEXT NOT NULL,evidence_id TEXT NOT NULL,PRIMARY KEY(wait_id,event_id))');
      const version = (this.db.prepare('SELECT version FROM cc_schema').get() as { version: number } | undefined)?.version ?? 1;
      this.db.exec(`CREATE TABLE IF NOT EXISTS cc_project_intents (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES cc_conversations(id),
        state TEXT NOT NULL, value TEXT NOT NULL
      ); CREATE INDEX IF NOT EXISTS cc_project_intents_pending ON cc_project_intents(conversation_id,state)`);
      if (version > 23) throw new AppError(503, '数据库版本较新，当前服务不能安全启动。', 'schema_not_supported');
      migrateContractHistory(this.db);
      this.db.prepare('INSERT OR IGNORE INTO cc_meta VALUES(?,?)').run('configuration_revision', 1);
      this.roomMembers.migrate(version < 14);
      migrateObligations(this.db);
      migrateResponsibilityActions(this.db);
      migrateExecutionCloses(this.db);
      migrateFactors(this.db);
      migrateOpinions(this.db);
      migrateVersionPackages(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS cc_obligation_wait_wakes(
        wait_id TEXT PRIMARY KEY, obligation_id TEXT NOT NULL REFERENCES cc_obligations(id),
        source_id TEXT NOT NULL UNIQUE REFERENCES cc_sources(id), event_key TEXT NOT NULL, value TEXT NOT NULL)`);
      if (version === 23) return;
      if (version >= 2) { this.db.exec('UPDATE cc_schema SET version=23'); return; }
      for (const table of ['cc_members', 'cc_accounts', 'cc_conversations']) for (const row of this.rows<{ id: string; revision?: number }>(table)) { row.revision ??= 1; this.put(table, row); }
      for (const row of this.db.prepare('SELECT rowid,value FROM cc_messages').all() as { rowid: number; value: string }[]) {
        const m = JSON.parse(row.value) as ConversationMessage; m.sequence = Number(row.rowid); this.put('cc_messages', m);
      }
      for (const i of this.invocations()) {
        i.invocationRevision ??= 1; i.cancelRevision ??= ['cancelled', 'cancel_requested'].includes(i.status) ? 1 : 0;
        if (i.status === 'interrupted') { i.interruptionCause = 'legacy_unknown'; i.recoveryState = 'pending'; }
        else i.recoveryState ??= 'none';
        const batch = this.get<DispatchBatch>('cc_batches', i.batchId);
        batch.historyCutoff ??= this.messageCursor(i.conversationId); this.put('cc_batches', batch);
        const c = this.makeContract(i, batch, 'legacy_reconstructed');
        c.toolPolicyVersion = 'readonly-v1'; c.adapterCapabilityVersion = 'native-fresh-v1'; c.behaviorVersion = '0.2.1'; c.contextPolicyVersion = 'legacy-history-40-v1'; c.routingPolicyVersion = 'legacy-default-v1';
        if (i.dispatchStarted) { c.workspaceScope = ''; c.roster = []; c.historyMessageIds = []; c.historySnapshot = []; c.historySourceSnapshots = []; }
        this.db.prepare('INSERT INTO cc_contracts VALUES(?,?,?)').run(c.id, i.id, JSON.stringify(c));
        i.contractId = c.id; this.put('cc_invocations', i);
      }
      this.db.exec('DELETE FROM cc_schema; INSERT INTO cc_schema VALUES(23)');
    });
  }
  configurationRevision(): number { return (this.db.prepare('SELECT value FROM cc_meta WHERE key=?').get('configuration_revision') as { value: number }).value; }
  private configurationChanged(): void { this.db.prepare('UPDATE cc_meta SET value=value+1 WHERE key=?').run('configuration_revision'); }
  private messageCursor(conversationId: string): number { return Number((this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS n FROM cc_messages WHERE conversation_id=?').get(conversationId) as { n: number }).n); }
  private saveInvocation(i: CollaborationInvocation): void { i.invocationRevision = (i.invocationRevision ?? 0) + 1; this.put('cc_invocations', i); }
  contract(invocationId: string): ExecutionContractSnapshot {
    return this.contractHistory.get(invocationId);
  }
  contractMetadata(invocationId: string) { return this.contractHistory.metadata(invocationId); }
  chatContracts(conversationId: string, invocationIds: string[]) { return this.contractHistory.chat(conversationId, invocationIds); }
  private makeContract(i: CollaborationInvocation, batch: DispatchBatch, snapshotOrigin: ExecutionContractSnapshot['snapshotOrigin'] = 'admission'): ExecutionContractSnapshot {
    // Freezing this execution needs current facts, never earlier executions' frozen copies.
    const cid = i.conversationId;
    const bySource = 'WHERE source_id IN (SELECT id FROM cc_sources WHERE conversation_id=?) ORDER BY rowid';
    const detail = {
      conversation: this.get<Conversation>('cc_conversations', cid),
      sources: this.rows<SourceWork>('cc_sources', 'WHERE conversation_id=? ORDER BY sequence', [cid]),
      deliveries: this.rows<Delivery>('cc_deliveries', bySource, [cid]),
      consumptions: this.rows<Consumption>('cc_consumptions', bySource, [cid]),
      responses: this.rows<CollaborationResponse>('cc_responses', 'WHERE conversation_id=? ORDER BY rowid', [cid]),
      routingDecisions: this.rows<RoutingDecision>('cc_routing', 'WHERE source_id=?', [batch.sourceId]),
    };
    const source = detail.sources.find(s => s.id === batch.sourceId)!;
    const roomMember = snapshotOrigin === 'admission' ? i.roomMember : undefined;
    const memberContext = roomMember && source.memberContextPolicy && batch.factorCutoff !== undefined
      ? freezeMemberContext(this, roomMember, source, batch.factorCutoff) : undefined;
    const consumed = new Set(detail.consumptions.filter(c => c.memberId === i.memberId).map(c => c.sourceId));
    const cutoff = batch.historyCutoff ?? this.messageCursor(i.conversationId);
    const publicHistory=memberContext?.statementSourceId ? this.visibility.publicHistory(i.conversationId).map(m=>({...m,content:this.visibility.scopedMessage(m).content})) : undefined;
    const historySnapshot = memberContext?.mode === 'private' || source.roomRuleTurn?.kind==='player' ? [] : (publicHistory ?? this.visibility.history(i.conversationId, i.memberId, scopeKey(source.visibility), !source.memberContextPolicy)).filter(m => (m.sequence ?? 0) <= cutoff && m.sourceId !== source.id && (m.importedOrigin || m.branchOrigin || (m.responseId ? detail.responses.some(r => r.id === m.responseId && terminal.has(r.status)) : (snapshotOrigin === 'admission' && m.author === 'user') || !!m.sourceId && consumed.has(m.sourceId) && detail.sources.some(s => s.id === m.sourceId && s.sequence < source.sequence))));
    const historyMessageIds = historySnapshot.map(m => m.id);
    const historySourceIds = new Set(historySnapshot.flatMap(m => m.sourceId ? [m.sourceId] : []));
    const historySourceSnapshots: NonNullable<ExecutionContractSnapshot['historySourceSnapshots']> = detail.sources.filter(s => historySourceIds.has(s.id)).map(s => ({
      sourceId: s.id, sourceRevision: s.revision, requestedTargets: [...s.requestedTargets], visibilityOnly: true,
      deliveries: detail.deliveries.filter(d => d.sourceId === s.id).map(d => ({
        deliveryId: d.id, memberId: d.memberId, status: d.status, revision: d.revision,
        ...(d.responseId ? { responseId: d.responseId } : {}), ...(d.holdReason ? { holdReason: d.holdReason } : {}),
        consumptions: detail.consumptions.filter(c => c.sourceId === s.id && c.deliveryId === d.id && c.memberId === d.memberId).map(c => ({ id: c.id, responseId: c.responseId, kind: c.kind })),
      })),
    }));
    const routing = detail.routingDecisions?.find(r => r.sourceId === source.id);
    const projectWork = snapshotOrigin === 'admission' && source.projectWork === true;
    if (projectWork) this.verifyProjectWork(source, i.memberId, detail.conversation.workspaceGrant);
    // A repair admitted after an upgrade inherits the original author's tool policy.
    const projectAuthor = projectWork && detail.conversation.workspaceGrant?.mode === 'project-work';
    const projectNpmChecks = projectAuthor && (!source.projectRepair ||
      this.contract(source.projectRepair.authorInvocationId).projectNpmChecks === true);
    const mayProposeProject = snapshotOrigin === 'admission' && !source.responsibilityGuard && !source.publicStatement && source.kind === 'user' && !source.projectConsultation &&
      !source.projectFollowupOf && !source.projectReview && !projectWork && !source.visibility && !source.excerptRefs?.length && !detail.conversation.importedFor &&
      ['claude-cli','codex-app-server'].includes(i.member.carrier);
    const grant = detail.conversation.workspaceGrant;
    const publicProject = snapshotOrigin === 'admission' && !source.publicStatement && source.kind === 'user' && !source.visibility && !source.projectConsultation &&
      !source.excerptRefs?.length && !detail.conversation.importedFor && grant?.mode === 'project-work' && grant.memberIds?.includes(i.memberId) &&
      ['codex-app-server','claude-cli'].includes(i.member.carrier);
    const peerBrowser = snapshotOrigin==='admission' && !source.publicStatement && source.kind==='a2a' && !source.visibility && !source.projectReview &&
      !source.excerptRefs?.length && !detail.conversation.importedFor && source.parentInvocationId && grant?.mode==='project-work' &&
      ['claude-cli','codex-app-server'].includes(i.member.carrier) && grant.memberIds?.includes(i.memberId) && !!grant.memberBindings?.[i.memberId] &&
      grant.memberBindings[i.memberId]===this.workbench.projectMemberBinding(i.memberId) &&
      this.invocation(source.parentInvocationId).conversationId===i.conversationId &&
      this.contract(source.parentInvocationId).projectBrowser && this.contract(source.parentInvocationId).workspaceGrant?.revision===grant.revision;
    const boundObligation = roomMember && this.obligations.isBoundSource(source.id);
    const obligationPolicy = roomMember && !source.publicStatement && !source.visibility && !source.excerptRefs?.length && !detail.conversation.importedFor &&
      !source.crossRef && !source.actionRef && (!source.projectReview || boundObligation) &&
      (source.kind === 'user' || boundObligation || !!source.taskRef);
    const coordinationPolicy = roomMember && !requiresFreshMemberContext(memberContext) ? source.coordinationPolicy : undefined;
    const externalScope = snapshotOrigin==='admission' && source.roomRuleTurn?.kind!=='player' && obligationPolicy && coordinationPolicy && source.externalScope?.instanceId === roomMember?.id ? source.externalScope : undefined;
    const collectionOwnerPolicy = snapshotOrigin === 'admission' && obligationPolicy && coordinationPolicy && !source.projectConsultation && !source.projectRepair && !source.projectCiRepair ? source.collectionOwnerPolicy : undefined;
    const deliveryEvidencePolicy=snapshotOrigin==='admission' && coordinationPolicy ? source.deliveryEvidencePolicy : undefined;
    const reportAcceptancePolicy=snapshotOrigin==='admission' && obligationPolicy && !requiresFreshMemberContext(memberContext)
      ? source.reportAcceptancePolicy : undefined;
    const ordinaryEvidence=obligationPolicy && !requiresFreshMemberContext(memberContext) && !source.projectWork &&
      !source.projectReview && !source.roomRuleTurn && !source.externalScope;
    const returningEvidence=ordinaryEvidence && boundObligation ? this.obligations.itemEvidenceForReturn(source,roomMember!.id) : undefined;
    const returningField=returningEvidence?.itemEvidenceField;
    const roomPublicationRootId=snapshotOrigin==='admission' && obligationPolicy && coordinationPolicy && boundObligation &&
      !source.projectWork && !source.projectReview && !source.externalScope && !requiresFreshMemberContext(memberContext)
      ? this.obligations.publicRoomRootForReturn(source,i.memberId,roomMember!.id) : undefined;
    const finalTextPolicy=roomPublicationRootId ? 'registered-v1' : obligationPolicy && (!coordinationPolicy || deliveryEvidencePolicy || returningField) && !source.projectReview &&
      !requiresFreshMemberContext(memberContext) && snapshotOrigin==='admission' ? source.finalTextPolicy ?? (returningField && 'registered-v1') : undefined;
    const itemEvidenceField=ordinaryEvidence && finalTextPolicy ? source.itemEvidenceField ?? returningField : undefined;
    const itemNames=itemEvidenceField ? source.itemNames ?? returningEvidence?.itemNames : undefined;
    const followupPolicy = snapshotOrigin === 'admission' && obligationPolicy && reportAcceptancePolicy &&
      !requiresFreshMemberContext(memberContext) ? source.followupPolicy : undefined;
    const reportOutcomeReviewPolicy = followupPolicy ? source.reportOutcomeReviewPolicy : undefined;
    const responsibilityReferencePolicy = reportOutcomeReviewPolicy ? source.responsibilityReferencePolicy : undefined;
    const waitPresentationPolicy = followupPolicy ? source.waitPresentationPolicy : undefined;
    const responsibilityGuard = followupPolicy ? source.responsibilityGuard : undefined;
    const toolGuidancePolicy = followupPolicy ? source.toolGuidancePolicy : undefined;
    const reportContinuationPolicy = toolGuidancePolicy ? source.reportContinuationPolicy : undefined;
    const actionCustodyPolicy = toolGuidancePolicy ? source.actionCustodyPolicy : undefined;
    const verificationPolicy = toolGuidancePolicy ? source.verificationPolicy : undefined;
    const verificationSnapshot = verificationPolicy ? this.obligations.verificationSnapshot(source.id,i.memberId) : undefined;
    return { ...(snapshotOrigin==='admission' && source.progressPolicy && {progressPolicy:source.progressPolicy}), ...(source.executionClosePolicy && {executionClosePolicy:source.executionClosePolicy}), ...(verificationSnapshot && {verificationSnapshot}), ...(verificationPolicy && {verificationPolicy}), ...(actionCustodyPolicy && {actionCustodyPolicy}), ...(reportContinuationPolicy && {reportContinuationPolicy}), ...(toolGuidancePolicy && {toolGuidancePolicy}), ...(responsibilityGuard && {responsibilityGuard}), ...(waitPresentationPolicy && {waitPresentationPolicy}), ...(responsibilityReferencePolicy && {responsibilityReferencePolicy}), ...(reportOutcomeReviewPolicy && {reportOutcomeReviewPolicy}), ...(followupPolicy && {followupPolicy}), ...(reportAcceptancePolicy && {reportAcceptancePolicy}), ...(itemNames && {itemNames:[...itemNames]}), ...(roomPublicationRootId && {roomPublicationRootId}), ...(itemEvidenceField && {itemEvidenceField}), ...(collectionOwnerPolicy && {collectionOwnerPolicy}), ...(finalTextPolicy && {finalTextPolicy}), ...(deliveryEvidencePolicy && {deliveryEvidencePolicy}), ...(externalScope && {externalScope}), ...(coordinationPolicy && source.roomRuleTurn && {roomRuleTurn: source.roomRuleTurn}), ...(coordinationPolicy && source.packageReplyReceipt && {packageReplyReceipt:true as const}), ...(coordinationPolicy && {coordinationPolicy}), ...(roomMember && !source.visibility && !source.publicStatement && !source.projectWork && !source.projectReview && source.handoffPolicy && {handoffPolicy:source.handoffPolicy}), ...(roomMember && canRequestPublicStatement(source) && {mayRequestPublicStatement: true as const}), ...(memberContext && { memberContext }), ...(roomMember && {roomMember}), ...(obligationPolicy && {obligationPolicy: true as const, continuationPolicy: source.continuationPolicy}), id: id(), invocationId: i.id, primarySourceId: source.id, ...((publicProject || peerBrowser) && {projectBrowser:true as const}), ...(publicProject ? {webResearch:true as const,projectPreview:true as const} : {}),
      ...((publicProject || source.projectCiRepair) && projectWork ? {gitDelivery:true as const} : {}), ...(mayProposeProject ? { mayProposeProject: true as const } : {}), ...(projectWork ? { projectWork: true as const, ...(source.projectAccessMode && {projectAccessMode:source.projectAccessMode}), projectContinuity: true as const, ...(projectAuthor ? {mayRequestProjectReview:true as const, mayExportProjectFile:true as const, mayRunProjectNpmTest:true as const, ...(projectNpmChecks ? {projectNpmChecks:true as const} : {})} : {}) } : {}), ...(snapshotOrigin === 'admission' && source.projectReview ? {projectReview: structuredClone(source.projectReview)} : {}), behaviorVersion: '0.11.0', ...(snapshotOrigin === 'admission' && { crossDisclosure: 'excerpt-only-v1' as const }), visibility: source.visibility, visibilityEpoch: this.visibility.epoch(), materialDigest: textDigest(JSON.stringify({ content: this.visibility.sourceContent(source), refs: source.excerptRefs, visibility: source.visibility })), memorySnapshot: source.roomRuleTurn?.kind==='player' || requiresFreshMemberContext(memberContext) ? [] : this.memory.snapshot(i.conversationId, i.memberId, source.visibility), routingDecisionId: routing?.id, routingPolicyVersion: routing?.policyVersion ?? 'a2a-exact-v1', contextPolicyVersion: 'bounded-visible-context-v5', toolPolicyVersion: 'cross-action-v1', adapterCapabilityVersion: 'native-continuity-v1', memberSnapshot: structuredClone(i.member), accountMetadataSnapshot: this.accountFor(i.id), workspaceScope: detail.conversation.workspaceGrant?.path ?? this.options.workspace ?? '', ...(detail.conversation.workspaceGrant ? { workspaceGrant: structuredClone(detail.conversation.workspaceGrant) } : {}), roster: this.members().filter(m => detail.conversation.memberIds.includes(m.id)), historyCutoff: cutoff, historyMessageIds, historySnapshot, historySourceSnapshots, sourceRevision: source.revision, sourceDigest: hash(source.content), ...(source.taskRef ? { taskSnapshot: this.tasks.getTask(source.taskRef.taskId) } : {}), ...(source.reviewRef ? { reviewSnapshot: this.artifacts.review(source.reviewRef.reviewId) } : {}), createdAt: now(), snapshotOrigin };
  }
  private verifyProjectWork(source: SourceWork, memberId: string, grant: Conversation['workspaceGrant']) {
    const conversation = this.workbench.conversation(source.conversationId);
    const current = conversation.workspaceGrant;
    const binding = this.workbench.projectMemberBinding(memberId);
    if (source.projectCiRepair) validateCiRepair(this, source, memberId, grant);
    if (source.projectRepair) this.projectRevisions.validateRepair(source,memberId,grant);
    const continuation=source.kind==='job_result' && this.db.prepare('SELECT inviter FROM cc_statement_returns WHERE continuation=?').get(source.id);
    let resumed=false;
    if(continuation){
      const inviter=this.invocation(String(continuation.inviter)),original=this.visibility.primary(inviter.id);
      resumed=inviter.id===source.parentInvocationId && inviter.conversationId===source.conversationId && inviter.memberId===memberId &&
        !!inviter.roomMember && this.roomMembers.isCurrent(inviter.roomMember) && !original.withdrawnAt && original.kind==='user' &&
        !!original.projectWork && original.projectGrantRevision===source.projectGrantRevision && !original.visibility;
    }
    if (!source.projectWork || (source.kind !== 'user' && !source.projectRepair && !source.projectCiRepair && !resumed) || source.visibility?.kind === 'private' || source.excerptRefs?.length ||
        conversation.deletedAt || conversation.archivedAt || !conversation.memberIds.includes(memberId) ||
        !isNativeProjectGrant(grant) || grant.mode !== (source.projectAccessMode ?? 'project-work') || grant.conversationId !== source.conversationId ||
        !isNativeProjectGrant(current) || current.mode !== grant.mode || current.revision !== source.projectGrantRevision ||
        canonical(current) !== canonical(grant) || !grant.memberIds?.includes(memberId) || !binding || grant.memberBindings?.[memberId] !== binding) {
      throw new AppError(409, '原委托的成员、目录或授权已变化，请核对项目后再发起工作。', 'project_grant_changed');
    }
    verifyWorkspace(grant);
    const capability = this.workbench.projectCapability(memberId, grant);
    if (!capability.available) throw new AppError(409, capability.reason ?? '当前运行时未具备项目执行能力。', 'project_unavailable');
  }
  checkNativeFilePermission(id: string): boolean {
    try {
      const run = this.invocation(id), contract = this.contract(id);
      if (run.status !== 'running' || run.acceptance !== 'accepted' || (contract.accountMetadataSnapshot.auth !== 'api' && run.member.carrier !== 'codex-app-server') ||
          !['codex-app-server','claude-cli'].includes(run.member.carrier) || !contract.workspaceGrant?.nativeFileApprovals ||
          !contract.projectWork || contract.visibility || !contract.primarySourceId) return false;
      this.verifyProjectWork(this.get<SourceWork>('cc_sources', contract.primarySourceId), run.memberId, contract.workspaceGrant);
      return true;
    } catch { return false; }
  }
  requireProjectCapability(id: string, key:'webResearch'|'gitDelivery'|'projectPreview'|'projectBrowser') {
    const contract = this.contract(id), run = this.invocation(id), grant = contract.workspaceGrant;
    const current = this.workbench.conversation(run.conversationId).workspaceGrant;
    if (!contract[key] || contract.visibility || contract.projectReview || contract.toolPolicyVersion !== 'cross-action-v1' ||
        run.status !== 'running' || run.acceptance !== 'accepted' || !grant || grant.mode !== 'project-work' ||
        !current || canonical(current) !== canonical(grant) || !grant.memberIds?.includes(run.memberId) ||
        !grant.memberBindings?.[run.memberId] || grant.memberBindings[run.memberId] !== this.workbench.projectMemberBinding(run.memberId)) {
      throw new AppError(409,'原委托或项目授权已变化，请重新发起请求。');
    }
    this.visibility.validateInvocation(id);
    this.visibility.assertTool(id,key === 'webResearch' ? 'project_web_read' : key==='projectPreview' ? 'project_service_start' : key==='projectBrowser' ? 'project_browser_check' : 'project_git_deliver');
    this.validateContract(contract);
    verifyWorkspace(grant);
    return grant;
  }
  projectToolEvents(id:string, origin:string) {
    const rows = this.db.prepare("SELECT value FROM cc_evidence WHERE invocation_id=? AND json_extract(value,'$.detail.origin')=? ORDER BY rowid").all(id,origin) as {value:string}[];
    return rows.map(row => (JSON.parse(row.value) as AcceptanceEvidence).detail);
  }
  private validateContract(c: ExecutionContractSnapshot): void {
    this.obligations.validateInvocation(c.invocationId);
    if (c.roomMember) {
      const run = this.invocation(c.invocationId);
      this.roomMembers.assertCurrent(c.roomMember, run.conversationId, run.memberId);
      if (run.roomMember?.id !== c.roomMember.id) throw new AppError(409, '执行与冻结契约的成员身份不一致。', 'room_member_conflict');
    }
    if (c.projectReview) {
      const source = this.get<SourceWork>('cc_sources',c.primarySourceId!);
      this.projectRevisions.validateRetest(source,c.memberSnapshot.id);
      if (c.visibility || c.projectWork || !c.workspaceGrant || !source.projectReview || canonical(source.projectReview)!==canonical(c.projectReview)) throw new AppError(409,'评审来源已变化。');
      this.projectReviews.requireGrant(source.conversationId,c.memberSnapshot.id,c.projectReview.grantRevision,c.workspaceGrant);
    }
    if (c.projectWork) {
      if (!c.primarySourceId) throw new AppError(409, '项目执行缺少授权来源。');
      this.verifyProjectWork(this.get<SourceWork>('cc_sources', c.primarySourceId), c.memberSnapshot.id, c.workspaceGrant);
    }
    if (!['0.2.1', '0.3.0', '0.4.0', '0.5.0', '0.6.0', '0.7.0', '0.8.0', '0.9.0', '0.10.0', '0.11.0'].includes(c.behaviorVersion) || !['legacy-history-40-v1', CONTEXT_POLICY_VERSION, 'bounded-public-context-tasks-v2', 'bounded-public-context-artifacts-v3', 'bounded-public-context-cooperation-v4', 'bounded-visible-context-v5'].includes(c.contextPolicyVersion) || !['readonly-v1', 'readonly-tasks-v1', 'managed-artifacts-v1', 'cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(c.toolPolicyVersion) || !['native-fresh-v1', 'native-continuity-v1'].includes(c.adapterCapabilityVersion)) throw new AppError(503, '此执行的冻结规则版本不受当前服务支持，已保留待处理。', 'contract_not_supported');
  }
  blockInvocation(invocationId: string, reason: string): void { this.tx(() => { const i = this.invocation(invocationId); if (i.status !== 'prepared' || i.dispatchStarted) return; i.blockedReason = reason; this.saveInvocation(i); this.event(i.conversationId, 'invocation.blocked', { invocationId, reason }); }); }
  private tx<T>(fn: () => T): T {
    if (this.emitted) return fn();
    this.owner.assertLease(); this.db.exec('BEGIN IMMEDIATE'); this.emitted = [];
    let events: CollaborationEvent[]; let result: T;
    try { this.owner.assertLease(); result = fn(); this.db.exec('COMMIT'); events = this.emitted; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.emitted = undefined; }
    // Capture immutable committed identities before ordinary listeners can mutate their view.
    const cancellations = Object.freeze([...new Set(events!.flatMap(event =>
      event.type === 'invocation.cancel_requested' && typeof event.data.invocationId === 'string'
        ? [event.data.invocationId] : []))]);
    for (const listener of this.listeners) { try { listener(events!); } catch { /* Replay committed events. */ } }
    // Aborting an execution can synchronously persist more lifecycle events. Deliver the
    // complete original batch to every ordinary listener first, preserving event order.
    if (cancellations.length) for (const listener of this.cancellationListeners) {
      try { listener(cancellations); } catch { /* Durable cancellation remains recoverable by the Engine poll. */ }
    }
    return result!;
  }
  private rows<T>(table: string, where = '', args: SQLInputValue[] = []): T[] { return (this.db.prepare(`SELECT value FROM ${table} ${where}`).all(...args) as { value: string }[]).map(r => JSON.parse(r.value) as T); }
  private get<T>(table: string, key: string): T { const item = this.rows<T>(table, 'WHERE id=?', [key])[0]; if (!item) throw new AppError(404, 'Record not found.', 'not_found'); return item; }
  private put(table: string, value: { id: string }): void { this.db.prepare(`UPDATE ${table} SET value=? WHERE id=?`).run(JSON.stringify(value), value.id); }
  private event(conversationId: string, type: string, data: Record<string, unknown>): void {
    const createdAt = now(); const inserted = this.db.prepare('INSERT INTO cc_events(conversation_id,type,data,created_at) VALUES(?,?,?,?)').run(conversationId, type, JSON.stringify(data), createdAt);
    this.emitted!.push({ id: Number(inserted.lastInsertRowid), conversationId, type, data, createdAt });
  }
  subscribe(listener: (events: CollaborationEvent[]) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  /** Synchronous notification after commit and ordinary event publication; never on rollback. */
  subscribeCancellation(listener: (invocationIds: readonly string[]) => void): () => void {
    this.cancellationListeners.add(listener); return () => this.cancellationListeners.delete(listener);
  }
  events(after = 0, conversationId?: string, limit = -1): CollaborationEvent[] {
    const rows = this.db.prepare(`SELECT * FROM cc_events WHERE id>? ${conversationId ? 'AND conversation_id=?' : ''} ORDER BY id LIMIT ?`).all(...(conversationId ? [after, conversationId, limit] : [after, limit])) as { id: number; conversation_id: string; type: string; data: string; created_at: string }[];
    return rows.map(r => ({ id: Number(r.id), conversationId: r.conversation_id, type: r.type, data: JSON.parse(r.data), createdAt: r.created_at }));
  }
  cursor(): number { return Number((this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM cc_events').get() as { n: number }).n); }
  accounts(): CollaborationAccount[] { return this.rows('cc_accounts', 'ORDER BY rowid'); }
  members(): Member[] { return this.rows('cc_members', 'ORDER BY rowid'); }
  list(): Conversation[] { return this.rows<Conversation>('cc_conversations', 'ORDER BY rowid DESC'); }
  saveAccount(input: CollaborationAccount): CollaborationAccount {
    checkText(input.id, 'id', 100); checkText(input.name, 'name', 100);
    if (!['codex', 'claude', 'openai', 'anthropic'].includes(input.provider) || !['cli', 'api'].includes(input.auth)) throw new AppError(400, 'Unsupported account.');
    if (input.auth === 'cli' && !['codex', 'claude'].includes(input.provider)) throw new AppError(400, 'Only native CLI runtimes support official CLI login.');
    if (input.auth === 'api' && (!input.apiKeyEnv || !/^[A-Z_][A-Z0-9_]{0,100}$/.test(input.apiKeyEnv))) throw new AppError(400, 'API account requires an environment variable reference.');
    if (input.auth === 'api' && ['codex', 'claude'].includes(input.provider) && !input.baseUrl?.trim()) throw new AppError(400, 'CLI API accounts require an explicit API base URL.');
    if (input.baseUrl) { try { const url = new URL(input.baseUrl); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('invalid URL'); } catch { throw new AppError(400, 'Invalid API base URL.'); } }
    const account: CollaborationAccount = { id: input.id, name: input.name, provider: input.provider, auth: input.auth, ...(input.auth === 'api' ? { apiKeyEnv: input.apiKeyEnv, ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}) } : {}) };
    return this.tx(() => { const old = this.accounts().find(a => a.id === input.id); if (old?.deletedAt) throw new AppError(409, '已删除账户的 ID 不能复用。'); if (input.codexHome !== undefined && input.codexHome !== old?.codexHome) throw new AppError(400,'普通账户不能改为项目专用登录。');
      if (old?.codexHome === 'project') {
        if (input.auth!=='cli' || input.provider!=='codex') throw new AppError(400,'项目专用登录使用 Codex 官方 CLI。');
        account.codexHome='project';
      }
      if (old && (old.auth !== input.auth || old.provider !== input.provider) && (this.members().some(m => !m.deletedAt && m.accountBinding !== 'follow' && m.accountId === input.id) || this.workbench.defaults().some(d => d.accountId === input.id))) throw new AppError(409, 'Referenced account cannot change authentication kind.'); account.revision = (old?.revision ?? 0) + 1; this.db.prepare('INSERT INTO cc_accounts VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(account.id, JSON.stringify(account)); this.configurationChanged(); return account; });
  }
  saveMember(input: Member): Member {
    checkText(input.id, 'id', 100); checkText(input.name, 'name', 100); if (typeof input.instructions !== 'string' || input.instructions.length > 10000) throw new AppError(400, 'instructions must contain at most 10000 characters.');
    if (!/^[A-Za-z0-9_-]+$/.test(input.id) || !supported.includes(input.carrier) || typeof input.enabled !== 'boolean') throw new AppError(400, 'Invalid member.');
    if (this.members().some(m => m.id === input.id && m.deletedAt)) throw new AppError(409, '已删除成员的 ID 不能复用。');
    const aliases = input.aliases ?? [];
    if (!Array.isArray(aliases) || aliases.length > 8 || aliases.some(a => typeof a !== 'string' || !/^[\p{L}\p{N}_-]{1,40}$/u.test(a))) throw new AppError(400, '别名最多 8 个，每个为 1–40 位文字、数字、下划线或连字符。');
    const names = [input.id, input.name, ...aliases].map(v => v.toLocaleLowerCase());
    if (names.some(n => this.list().some(c => c.memberGroups?.some(g => g.name.toLocaleLowerCase() === n)))) throw new AppError(409, '名称或别名与成员组冲突。');
    if (new Set(aliases.map(a => a.toLocaleLowerCase())).size !== aliases.length || names.some(n => ['all', '全体', 'thread', '本帖'].includes(n)) || this.members().some(m => m.id !== input.id && [m.id, m.name, ...(m.aliases ?? [])].some(n => names.includes(n.toLocaleLowerCase())))) throw new AppError(409, '名称或别名与其他成员/保留提及冲突。');
    if (input.accountBinding && !['follow', 'override'].includes(input.accountBinding) || input.modelBinding && !['follow', 'override'].includes(input.modelBinding)) throw new AppError(400, '配置跟随模式无效。');
    if (input.effort !== undefined) checkText(input.effort, 'effort', 30);
    if (input.model !== undefined) checkText(input.model, 'model', 200);
    const effective = this.workbench.resolveMember(input);
    const account = this.get<CollaborationAccount>('cc_accounts', effective.accountId);
    if (account.auth === 'api' && !effective.model?.trim()) throw new AppError(400, 'API 认证的成员需要明确填写模型名称。');
    const member: Member = { id: input.id, name: input.name, instructions: input.instructions, ...(input.publicStyle && {publicStyle:input.publicStyle}), carrier: input.carrier, accountId: input.accountId, enabled: input.enabled, aliases, ...(input.accountBinding ? { accountBinding: input.accountBinding } : {}), ...(input.modelBinding ? { modelBinding: input.modelBinding } : {}), ...(input.effort ? { effort: input.effort } : {}), ...(input.model ? { model: input.model } : {}) };
    return this.tx(() => { member.revision = (this.members().find(m => m.id === member.id)?.revision ?? 0) + 1; this.db.prepare('INSERT INTO cc_members VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET account_id=excluded.account_id,value=excluded.value').run(member.id, member.accountId, JSON.stringify(member)); this.configurationChanged(); this.cross.sweep(); return member; });
  }
  private command<T>(requestId: string, input: unknown, work: () => T): { result: T; replayed: boolean } {
    checkText(requestId, 'requestId', 250); const digest = hash(input);
    const old = this.db.prepare('SELECT digest,result FROM cc_commands WHERE request_id=?').get(requestId) as { digest: string; result: string } | undefined;
    if (old) { if (old.digest !== digest) throw new AppError(409, 'Request ID has different content.', 'idempotency_conflict'); const result=JSON.parse(old.result) as T; this.responsibilityActions.onCommandCommitted(requestId,result); return { result, replayed: true }; }
    const result = work(); this.db.prepare('INSERT INTO cc_commands VALUES(?,?,?)').run(requestId, digest, JSON.stringify(result)); this.responsibilityActions.onCommandCommitted(requestId,result,true); return { result, replayed: false };
  }
  create(input: CreateConversation): { conversation: Conversation; replayed: boolean } {
    checkText(input.title, 'title', 200);
    if (input.collaborationMode !== undefined && !['continuous','legacy'].includes(input.collaborationMode)) throw new AppError(400, '协作模式无效。');
    if (!Array.isArray(input.memberIds) || input.memberIds.length < 1 || input.memberIds.length > MAX_ROOM_MEMBERS || new Set(input.memberIds).size !== input.memberIds.length || !input.memberIds.includes(input.defaultMemberId)) throw new AppError(400, 'Invalid conversation members.');
    return this.tx(() => {
      const result = this.command(`conversation:${input.requestId}`, input, () => {
        for (const memberId of input.memberIds) if (!this.get<Member>('cc_members', memberId).enabled) throw new AppError(400, 'Member disabled.');
        const createdAt = now(); const conversation: Conversation = { id: id(), collaborationMode: input.collaborationMode ?? 'continuous', title: input.title, memberIds: [...input.memberIds], defaultMemberId: input.defaultMemberId, createdAt, updatedAt: createdAt, revision: 1 };
        this.db.prepare('INSERT INTO cc_conversations VALUES(?,?)').run(conversation.id, JSON.stringify(conversation));
        this.roomMembers.sync(conversation.id, conversation.memberIds); this.event(conversation.id, 'conversation.created', { conversationId: conversation.id }); return conversation;
      }); return { conversation: result.result, replayed: result.replayed };
    });
  }
  setCollaborationMode(conversationId: string, mode: NonNullable<Conversation['collaborationMode']>): Conversation {
    if (!['continuous','legacy'].includes(mode)) throw new AppError(400, '协作模式无效。');
    return this.tx(() => {
      const c = this.get<Conversation>('cc_conversations', conversationId);
      if (c.deletedAt || c.archivedAt) throw new AppError(409, '请先恢复会话。');
      if (c.importedFor && mode === 'continuous') throw new AppError(409, '导入的个人历史会话保留原有模式。');
      if ((c.collaborationMode ?? 'legacy') === mode) return c;
      if (mode === 'legacy' && this.obligations.list(c.id).some(o => o.state !== 'delivered' && o.state !== 'cancelled')) {
        throw new AppError(409, '会话还有未结责任，请先交付或取消后再关闭持续跟进。', 'open_obligations');
      }
      c.collaborationMode = mode; c.revision = (c.revision ?? 1) + 1; c.updatedAt = now();
      this.put('cc_conversations', c); this.configurationChanged(); this.event(c.id, 'conversation.updated', { collaborationMode: mode }); return c;
    });
  }
  importReplay(token: string, first: number, last: number): { conversationId: string } | undefined {
    const row = this.db.prepare('SELECT digest,result FROM cc_commands WHERE request_id=?').get('native-import:' + token) as { digest: string; result: string } | undefined;
    if (!row) return;
    if (row.digest !== hash({ first, last })) throw new AppError(409, '此预览已按其他范围导入。');
    return JSON.parse(row.result);
  }
  importSelected(token: string, first: number, last: number, memberId: string, lines: HistoryLine[],
                 origin: Omit<ImportedOrigin, 'anchor' | 'timestamp' | 'digest'>) {
    return this.tx(() => this.command('native-import:' + token, { first, last }, () => {
      const title = origin.carrier === 'codex-app-server' ? '导入的 Codex 会话' : '导入的 Claude Code 会话';
      const { conversation, replayed } = this.create({ title, collaborationMode:'legacy', memberIds: [memberId], defaultMemberId: memberId, requestId: id() });
      if (replayed) throw new AppError(409, '无法创建新会话，请重试。');
      conversation.importedFor = memberId;
      this.put('cc_conversations', conversation);
      for (const line of lines) {
        this.addMessage({
          conversationId: conversation.id, author: line.role === 'user' ? 'user' : 'member', content: line.text,
          visibility: { kind: 'private', memberIds: [memberId] },
          importedOrigin: { ...origin, anchor: line.anchor, timestamp: line.time, digest: textDigest(line.text) },
        });
      }
      this.event(conversation.id, 'history.imported', { count: lines.length });
      return { conversationId: conversation.id };
    }).result);
  }
  updateConversation(conversationId: string, input: { memberIds: string[]; defaultMemberId: string; preferredMemberIds?: string[]; routingMode?: 'normal' | 'concierge' }): Conversation {
    if (!Array.isArray(input.memberIds) || input.memberIds.length < 1 || input.memberIds.length > MAX_ROOM_MEMBERS || new Set(input.memberIds).size !== input.memberIds.length || !input.memberIds.includes(input.defaultMemberId)) throw new AppError(400, 'Invalid conversation members.');
    return this.tx(() => {
      const detail = this.detail(conversationId);
      if (input.preferredMemberIds && (new Set(input.preferredMemberIds).size !== input.preferredMemberIds.length || input.preferredMemberIds.some(m => !input.memberIds.includes(m)))) throw new AppError(400, '偏好成员必须属于会话且不重复。');
      if (input.routingMode !== undefined && !['normal', 'concierge'].includes(input.routingMode)) throw new AppError(400, '路由模式无效。');
      for (const memberId of input.memberIds) if (!this.get<Member>('cc_members', memberId).enabled) throw new AppError(400, 'Member disabled.');
      if (detail.conversation.memberGroups?.some(g => g.memberIds.some(id => !input.memberIds.includes(id)))) throw new AppError(409, '先从成员组移除该成员。');
      const removed = detail.conversation.memberIds.filter(m => !input.memberIds.includes(m));
      if (detail.deliveries.some(d => removed.includes(d.memberId) && ['pending', 'held'].includes(d.status)) || detail.invocations.some(i => removed.includes(i.memberId) && this.busy(i))) throw new AppError(409, 'A removed member still owns pending or active work.');
      const conversation = { ...detail.conversation, memberIds: [...input.memberIds], defaultMemberId: input.defaultMemberId, ...(input.preferredMemberIds ? { preferredMemberIds: [...input.preferredMemberIds] } : { preferredMemberIds: detail.conversation.preferredMemberIds?.filter(m => input.memberIds.includes(m)) }), ...(input.routingMode ? { routingMode: input.routingMode } : {}), updatedAt: now(), revision: (detail.conversation.revision ?? 1) + 1 };
      if (hash(detail.conversation.memberIds) !== hash(input.memberIds)) {
        this.roomMembers.sync(conversationId, input.memberIds); this.visibility.changed(conversationId);
      }
      this.put('cc_conversations', conversation); this.configurationChanged(); this.cross.sweep(); this.event(conversationId, 'conversation.updated', { memberIds: input.memberIds, defaultMemberId: input.defaultMemberId }); return conversation;
    });
  }
  /** User mentions are routing, without any extra composer selectors. */
  mentions(content: string, conversationId: string, lineStart = false): string[] {
    const conversation = this.get<Conversation>('cc_conversations', conversationId);
    return parseMentions(content, conversation, this.members(), lineStart);
  }
  previewRoute(conversationId: string, content: string): RoutingDecision {
    checkText(content, 'content');
    const conversation = this.get<Conversation>('cc_conversations', conversationId);
    const decisions = this.rows<RoutingDecision>('cc_routing', 'WHERE source_id IN (SELECT id FROM cc_sources WHERE conversation_id=?)', [conversationId]);
    const mentions = new Map(decisions.filter(r => r.sourceId && r.reason === 'explicit_mention').map(r => [r.sourceId!, r.targets]));
    const messages = this.rows<ConversationMessage>('cc_messages', 'WHERE conversation_id=? ORDER BY rowid', [conversationId])
      .filter(m => !m.deletedAt && !privateScope(this.visibility.messageScope(m)))
      .map(m => ({ ...m, ...(m.sourceId && mentions.has(m.sourceId) ? { explicitTargets: mentions.get(m.sourceId) } : {}) }));
    const responses = this.rows<CollaborationResponse>('cc_responses', 'WHERE conversation_id=? ORDER BY rowid', [conversationId]);
    const routing = resolveRouting({ content, conversation, members: this.members(), messages, responses, historyCursor: this.messageCursor(conversationId), configurationRevision: this.configurationRevision() });
    return { id: hash({ conversationId, content, ...routing }), ...routing };
  }
  validateResponsibilityGuardInput(conversationId: string, input: SendMessage): void {
    if (input.responsibilityGuard !== undefined && typeof input.responsibilityGuard !== 'boolean')
      throw new AppError(400,'责任保障选项必须为布尔值。');
    if (!input.responsibilityGuard) return;
    // A replay keeps its original response; command comparison below still rejects changed input.
    if (this.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('message:'+input.requestId)) return;
    const acceptedIntent=this.db.prepare('SELECT 1 FROM cc_commands WHERE request_id=?').get('project-submit:'+input.requestId);
    if (this.options.atomicFollowup !== true && !acceptedIntent)
      throw new AppError(409,'当前服务未启用责任保障。请保留草稿，待服务支持后发送。','responsibility_guard_unavailable');
    const c=this.get<Conversation>('cc_conversations',conversationId);
    if (c.collaborationMode!=='continuous' || c.importedFor || input.privateTo || input.excerptRefs || input.excerptTargets || input.publicStatementFor)
      throw new AppError(400,'责任保障目前用于持续协作中的公开委托；当前发送范围不支持，请保留原消息选择其他方式。','responsibility_guard_scope');
    if (!input.content.trim()) throw new AppError(400,'请写明本条任务，再启用责任保障；附件会随原委托提供。');
    if (input.deliveryMode==='continue_current') throw new AppError(400,'责任保障需要单独接单，请选择下一轮发送。','responsibility_guard_append');
  }
  send(conversationId: string, input: SendMessage, project?: { routing: RoutingDecision; work: boolean; origin?: SourceWork['projectFollowupOf'] }): { source: SourceWork; routing?: RoutingDecision; replayed: boolean } {
    checkText(input.requestId, 'requestId', 200);
    this.validateResponsibilityGuardInput(conversationId,input);
    return this.tx(() => {
      const result = this.command(`message:${input.requestId}`, { conversationId, ...input }, () => {
        const c = this.get<Conversation>('cc_conversations',conversationId);
        const privateDefault = c.importedFor && c.memberIds.length===1 && c.memberIds[0]===c.importedFor && !input.privateTo && !input.excerptRefs?.length;
        const visibility = this.visibility.validateSend(conversationId, privateDefault ? {...input,privateTo:[c.importedFor!]} : input);
        const content = this.workbench.compose(conversationId, input.excerptRefs?.length ? { ...input, content: input.content || '请处理选定材料。' } : input);
        const routingContent = input.content.trim() || '请处理附件内容。';
        let routing: RoutingDecision | undefined;
        if (visibility) routing = { id: id(), targets: visibility.memberIds, reason: input.excerptRefs?.length ? 'explicit_excerpt' : 'explicit_private', policyVersion: 'visible-routing-v2', historyCursor: this.messageCursor(conversationId), configurationRevision: this.configurationRevision() };
        if (input.publicStatementFor !== undefined) {
          if (c.collaborationMode !== 'continuous' || c.archivedAt || c.importedFor || project || visibility && !visibility.memberIds.includes(input.publicStatementFor) || input.attachmentIds?.length ||
              input.replyTo || input.excerptRefs || input.excerptTargets || input.deliveryMode || input.resolveWhenIdle) {
            throw new AppError(400, '公开发言邀请需要在本房间单独发送。');
          }
          this.artifacts.target(c.id, input.publicStatementFor);
          routing = { id: id(), targets: [input.publicStatementFor], reason: 'public_statement', policyVersion: 'member-context-v1',
            historyCursor: this.messageCursor(c.id), configurationRevision: this.configurationRevision() };
        } else if (project && !visibility) routing = structuredClone(project.routing);
        else if (!visibility && !input.resolveWhenIdle) { try { routing = this.previewRoute(conversationId, routingContent); } catch (e) { if (!(e instanceof AppError) || e.code !== 'no_routable_member') throw e; } }
        const source = this.addSource({ conversationId, kind: 'user', ...(input.responsibilityGuard && {responsibilityGuard:'required-v1' as const}), ...(input.publicStatementFor && { publicStatement: true }), content, routingContent, attachmentIds:input.attachmentIds, visibility, excerptRefs: input.excerptRefs, replyTo: input.replyTo, requestedTargets: routing?.targets ?? [], depth: 0, ...(routing ? {} : { bindingState: 'unresolved' as const }) });
        if (project?.work && !visibility) {
          if (!isNativeProjectGrant(c.workspaceGrant)) throw new AppError(409,'缺少原生项目权限。','project_grant_changed');
          source.projectWork = true; source.projectAccessMode = c.workspaceGrant.mode; source.projectGrantRevision = c.workspaceGrant.revision;
          if (c.workspaceGrant.mode === 'project-work' && requestsCiRepair(input.content)) source.allowCiRepair=true;
          if (c.workspaceGrant.mode === 'project-work' && !project.origin && source.requestedTargets.length === 1 && requestsReviewRevision(input.content)) source.allowReviewRevision = true;
        }
        if (project && !project.work) source.projectConsultation = true;
        if (project?.origin) source.projectFollowupOf = project.origin;
        if(!project && !input.resolveWhenIdle && !input.replyTo && !visibility && !input.excerptRefs?.length && !input.publicStatementFor &&
          source.finalTextPolicy && source.deliveryEvidencePolicy && source.requestedTargets.length===1){
          source.itemEvidenceField=requestedEvidenceField(input.content);
          if(source.itemEvidenceField)source.itemNames=requestedItemNames(withoutLeadingMemberAddress(input.content, c, this.members()));
        }
        source.routingContent = routingContent; source.attachmentIds = input.attachmentIds; this.put('cc_sources', source);
        if (routing) { routing.id = id(); routing.sourceId = source.id; source.routingDecisionId = routing.id;
        this.db.prepare('INSERT INTO cc_routing VALUES(?,?,?)').run(routing.id, source.id, JSON.stringify(routing)); this.put('cc_sources', source); }
        if (!source.responsibilityGuard) this.cooperation.bindContinuation(source, project && !project.work ? 'next_turn' : input.deliveryMode);
        this.addMessage({ conversationId, author: 'user', sourceId: source.id, content: input.content, attachmentIds: input.attachmentIds, replyTo: input.replyTo, visibility, excerptRefs: input.excerptRefs }); return source;
      }); if (!result.replayed) this.cooperation.newUserInput(conversationId, result.result.requestedTargets); return { source: result.result, routing: this.rows<RoutingDecision>('cc_routing', 'WHERE source_id=?', [result.result.id])[0], replayed: result.replayed };
    });
  }
  admitSource(input: Parameters<CollaborationStore['addSource']>[0]): SourceWork { return this.tx(() => this.addSource(input)); }
  sourceDigest(source: SourceWork) { return hash(source.content); }
  publishSource(source: SourceWork) { this.tx(() => this.addMessage({ conversationId: source.conversationId, author: source.kind === 'user' ? 'user' : 'system', sourceId: source.id, content: source.content })); }
  systemMessage(conversationId: string, content: string): void { this.tx(() => this.addMessage({ conversationId, content, author: 'system' })); }
  private addMessage(message: Omit<ConversationMessage, 'id' | 'createdAt'>): void {
    const value: ConversationMessage = { ...message, revision: 1, id: id(), createdAt: now() };
    if (!value.visibility && value.sourceId) value.visibility = this.get<SourceWork>('cc_sources', value.sourceId).visibility;
    if (!value.visibility && value.responseId) value.visibility = this.contract(this.response(value.responseId).invocationId).visibility;
    const inserted = this.db.prepare('INSERT INTO cc_messages VALUES(?,?,?,?)').run(value.id, value.conversationId, value.responseId ?? null, JSON.stringify(value));
    value.sequence = Number(inserted.lastInsertRowid); this.put('cc_messages', value);
    this.factors.recordMessage(value);
    const c = this.get<Conversation>('cc_conversations', value.conversationId); c.updatedAt = value.createdAt; this.put('cc_conversations', c);
  }
  /** Called inside settlement after the successful public run and its exact edition have been verified. */
  recordDeliveryReply(message: ConversationMessage, rendered: string, exact=false) {
    const response = this.response(message.responseId!);
    if (response.content !== message.content || (response.carrierContentDigest && (!exact || response.content!==pendingPublicText))) throw new AppError(409, '原执行回复已变化，无法登记此次交付。');
    response.carrierContentDigest ??= hash(response.content);
    response.content = rendered;
    this.put('cc_responses',response);
    message.content = rendered;
    message.revision = (message.revision ?? 1) + 1;
    this.put('cc_messages',message);
    this.factors.recordMessage(message);
  }
  private addSource(input: Pick<SourceWork, 'conversationId' | 'kind' | 'content' | 'requestedTargets' | 'depth'> & Partial<Pick<SourceWork, 'id' | 'executionClosePolicy' | 'responsibilityGuard' | 'routingContent' | 'attachmentIds' | 'parentInvocationId' | 'authorMemberId' | 'roomRuleTurn' | 'taskRef' | 'handoffPolicy' | 'reviewRef' | 'projectReview' | 'projectWork' | 'projectAccessMode' | 'projectGrantRevision' | 'projectRepair' | 'projectCiRepair' | 'bindingState' | 'groupId' | 'visibility' | 'publicStatement' | 'excerptRefs' | 'replyTo' | 'crossRef' | 'actionRef'>> & {coordinationOriginSourceId?: string; statementSlot?:string; retryStatement?:string}): SourceWork {
    const conversation = this.get<Conversation>('cc_conversations', input.conversationId);
    if ((!input.requestedTargets.length && !(input.bindingState === 'unresolved' && input.kind === 'user')) || input.requestedTargets.some(t => !conversation.memberIds.includes(t))) throw new AppError(400, 'Targets must belong to this conversation.');
    const sequence = Number((this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM cc_sources').get() as { n: number }).n);
    const parent = input.parentInvocationId ? this.invocation(input.parentInvocationId) : undefined;
    const instanceBound = parent?.conversationId === conversation.id ? !!parent.roomMember : conversation.collaborationMode === 'continuous';
    const continuation = instanceBound && (!parent || this.contract(parent.id).continuationPolicy === 'durable-v1');
    const personal = instanceBound && !conversation.importedFor && !input.crossRef && !input.actionRef &&
      (!parent || parent.conversationId === conversation.id && this.visibility.primary(parent.id).memberContextPolicy === 'member-context-v1');
    const issuerPolicy = parent && this.contract(parent.id).handoffPolicy;
    const handoffPolicy = continuation && (!parent || issuerPolicy)
      ? input.handoffPolicy ?? (!parent || issuerPolicy === 'consent-v2' ? 'consent-v2' : 'consent-v1') : undefined;
    const {coordinationOriginSourceId, statementSlot, retryStatement, executionClosePolicy:requestedExecutionClosePolicy, ...sourceInput} = input;
    Reflect.deleteProperty(sourceInput, 'progressPolicy');
    const origin = coordinationOriginSourceId ? this.get<SourceWork>('cc_sources', coordinationOriginSourceId) : undefined;
    if (origin && origin.conversationId !== conversation.id) throw new AppError(409, '接回来源属于其他会话。');
    if (input.projectWork && parent && this.contract(parent.id).projectWork) {
      const inherited = this.contract(parent.id).projectAccessMode;
      if (input.projectAccessMode && input.projectAccessMode !== (inherited ?? 'project-work') ||
          origin?.projectWork && (origin.projectAccessMode ?? 'project-work') !== (inherited ?? 'project-work'))
        throw new AppError(409,'派生项目委托不能改变原执行权限。','project_grant_changed');
      if (inherited) sourceInput.projectAccessMode = inherited;
      else delete sourceInput.projectAccessMode;
    }
    const inheritsCoordination = parent
      ? parent.conversationId === conversation.id && !!this.contract(parent.id).coordinationPolicy
      : origin ? !!origin.coordinationPolicy : input.kind === 'user';
    const coordinate = instanceBound && conversation.collaborationMode === 'continuous' && inheritsCoordination &&
      !conversation.importedFor && !input.visibility && !input.excerptRefs?.length && !input.publicStatement &&
      !input.crossRef && !input.actionRef && !input.projectWork && !input.projectReview && handoffPolicy !== 'candidate-v1';
    const packageReplyReceipt = coordinate && (parent ? this.contract(parent.id).packageReplyReceipt : origin ? origin.packageReplyReceipt : true);
    // Derive the player's policy only from the frozen issuing host. A legacy
    // collection or return must keep the request behaviour of its original source.
    let roomRuleTurn:SourceWork['roomRuleTurn'];
    if(coordinate){
      if(input.roomRuleTurn?.kind==='player'){
        const {gameId,epoch}=input.roomRuleTurn;
        const parentTurn=parent?.conversationId===conversation.id ? this.contract(parent.id).roomRuleTurn : undefined;
        roomRuleTurn={kind:'player',gameId,epoch,...(parentTurn?.kind==='host' && parentTurn.requestPolicy && {requestPolicy:parentTurn.requestPolicy})};
      }else if(origin?.roomRuleTurn?.kind==='host')roomRuleTurn=origin.roomRuleTurn;
      else if(input.kind==='user' && !origin)roomRuleTurn=this.roomRules.request(input.routingContent ?? input.content, input.requestedTargets.length===1 && conversation.memberIds.length===13 && !input.replyTo);
    }
    const externalMember = coordinate && input.requestedTargets.length===1 ? this.roomMembers.resolve(conversation.id,input.requestedTargets[0]!) : undefined;
    let externalScope;
    if (roomRuleTurn?.kind!=='player' && externalMember?.active && !parent) {
      if(origin?.externalScope?.instanceId===externalMember.id) externalScope=origin.externalScope;
      else if(input.kind==='user' && !origin && this.options.externalOperations) {
        const actor={conversationId:conversation.id,memberId:externalMember.memberId,instanceId:externalMember.id};
        const targets=externalTargets(this.options.externalOperations,actor);
        if(targets.length) externalScope={...actor,targets};
      }
    }
    const collectForOwner = coordinate && continuation && roomRuleTurn?.kind !== 'player' &&
      (input.kind === 'user' || !!parent || !!origin) &&
      (!parent || this.contract(parent.id).collectionOwnerPolicy === 'same-execution-v1') &&
      (!origin || origin.collectionOwnerPolicy === 'same-execution-v1');
    const grounded=coordinate && !roomRuleTurn && !externalScope &&
      (input.kind==='user' || !!parent || !!origin) &&
      (!parent || this.contract(parent.id).deliveryEvidencePolicy==='source-grounded-v1') &&
      (!origin || origin.deliveryEvidencePolicy==='source-grounded-v1');
    const publicProjectDelivery=continuation && !conversation.importedFor && !input.visibility && !input.excerptRefs?.length &&
      !input.publicStatement && !input.crossRef && !input.actionRef && !input.projectReview &&
      ((input.kind==='user' && !!input.projectWork) || (input.kind==='job_result' && !!origin?.projectWork));
    const finalText=(grounded || publicProjectDelivery) && (!parent || this.contract(parent.id).finalTextPolicy==='registered-v1') &&
      (!origin || origin.finalTextPolicy==='registered-v1');
    const ownerReviewsReports = continuation && !conversation.importedFor && !roomRuleTurn && !input.visibility &&
      !input.publicStatement && !input.excerptRefs?.length && !input.crossRef && !input.actionRef &&
      (input.kind==='user' || !!parent || !!origin || !!input.taskRef && this.options.atomicFollowup === true) &&
      (!parent || this.contract(parent.id).reportAcceptancePolicy==='owner-review-v1') &&
      (!origin || origin.reportAcceptancePolicy==='owner-review-v1');
    // Rollout affects only fresh work. Every continuation inherits its issuing
    // contract and origin, so a restart/configuration change cannot upgrade it.
    const atomicFollowup = ownerReviewsReports && !externalScope &&
      (parent ? this.contract(parent.id).followupPolicy === 'atomic-followup-v1'
        : origin ? origin.followupPolicy === 'atomic-followup-v1'
        : (this.options.atomicFollowup === true || input.responsibilityGuard === 'required-v1') && (input.kind === 'user' || !!input.taskRef)) &&
      (!origin || origin.followupPolicy === 'atomic-followup-v1');
    const explicitOutcomeReview = atomicFollowup &&
      (parent ? this.contract(parent.id).reportOutcomeReviewPolicy === 'explicit-v1'
        : origin ? origin.reportOutcomeReviewPolicy === 'explicit-v1' : true) &&
      (!origin || origin.reportOutcomeReviewPolicy === 'explicit-v1');
    const boundReferences = atomicFollowup &&
      (parent ? this.contract(parent.id).responsibilityReferencePolicy === 'bound-v1'
        : origin ? origin.responsibilityReferencePolicy === 'bound-v1' : true) &&
      (!origin || origin.responsibilityReferencePolicy === 'bound-v1');
    const toolGuidancePolicy = atomicFollowup &&
      (parent ? this.contract(parent.id).toolGuidancePolicy === 'capability-v1'
        : origin ? origin.toolGuidancePolicy === 'capability-v1' : true) &&
      (!origin || origin.toolGuidancePolicy === 'capability-v1') ? 'capability-v1' as const : undefined;
    const reportContinuationPolicy = toolGuidancePolicy &&
      (parent ? this.contract(parent.id).reportContinuationPolicy === 'same-child-v1'
        : origin ? origin.reportContinuationPolicy === 'same-child-v1' : true) &&
      (!origin || origin.reportContinuationPolicy === 'same-child-v1') ? 'same-child-v1' as const : undefined;
    const inheritedWaitPolicy = parent ? this.contract(parent.id).waitPresentationPolicy
      : origin ? origin.waitPresentationPolicy : 'explicit-v2';
    const waitPresentationPolicy = atomicFollowup &&
      (inheritedWaitPolicy === 'explicit-v1' || inheritedWaitPolicy === 'explicit-v2') &&
      (!origin || origin.waitPresentationPolicy === inheritedWaitPolicy) ? inheritedWaitPolicy : undefined;
    const responsibilityGuard = input.responsibilityGuard ?? (atomicFollowup ? (parent ? this.contract(parent.id).responsibilityGuard : origin?.responsibilityGuard) : undefined);
    if (responsibilityGuard && (!atomicFollowup || input.visibility || input.publicStatement || input.excerptRefs?.length ||
      input.crossRef || input.actionRef || roomRuleTurn || externalScope))
      throw new AppError(400,'本条委托的专用范围不支持责任保障，尚未发送。','responsibility_guard_scope');
    const actionCustodyPolicy = toolGuidancePolicy &&
      (parent ? this.contract(parent.id).actionCustodyPolicy === 'exact-action-v1'
        : origin ? origin.actionCustodyPolicy === 'exact-action-v1' : true) &&
      (!origin || origin.actionCustodyPolicy === 'exact-action-v1') ? 'exact-action-v1' as const : undefined;
    const verificationPolicy = toolGuidancePolicy && (parent ? this.contract(parent.id).verificationPolicy==='verification-v1' : origin ? origin.verificationPolicy==='verification-v1' : true) && (!origin || origin.verificationPolicy==='verification-v1') ? 'verification-v1' as const : undefined;
    // Only newly admitted root sources use trusted rollout. Legacy sources and their derived work keep the exact original contract.
    const inheritedExecutionClosePolicy=parent?this.contract(parent.id).executionClosePolicy:origin?origin.executionClosePolicy:(requestedExecutionClosePolicy??this.options.executionClosePolicy);
    const executionClosePolicy=inheritedExecutionClosePolicy==='drain-v1'&&(!origin||origin.executionClosePolicy==='drain-v1')?'drain-v1' as const:undefined;
    // The policy follows the issuing contract and the original assignment across retries and returns.
    const progressPolicy = instanceBound && conversation.collaborationMode === 'continuous' &&
      (!parent || this.contract(parent.id).progressPolicy === 'adaptive-v1') &&
      (!origin || origin.progressPolicy === 'adaptive-v1') &&
      (parent || origin || input.kind === 'user') ? 'adaptive-v1' as const : undefined;
    const source: SourceWork = { ...sourceInput, ...(progressPolicy && {progressPolicy}), ...(verificationPolicy && {verificationPolicy}), ...(executionClosePolicy && {executionClosePolicy}), ...(actionCustodyPolicy && {actionCustodyPolicy}), ...(reportContinuationPolicy && {reportContinuationPolicy}), ...(toolGuidancePolicy && {toolGuidancePolicy}), ...(responsibilityGuard && {responsibilityGuard}), ...(waitPresentationPolicy && {waitPresentationPolicy}), ...(explicitOutcomeReview && {reportOutcomeReviewPolicy:'explicit-v1' as const}), ...(boundReferences && {responsibilityReferencePolicy:'bound-v1' as const}), ...(atomicFollowup && {followupPolicy:'atomic-followup-v1' as const}), ...(ownerReviewsReports && {reportAcceptancePolicy:'owner-review-v1' as const}), ...(collectForOwner && {collectionOwnerPolicy:'same-execution-v1' as const}), ...(finalText && {finalTextPolicy:'registered-v1' as const}), ...(grounded && {deliveryEvidencePolicy:'source-grounded-v1' as const}), ...(externalScope && {externalScope}), ...(roomRuleTurn && {roomRuleTurn}), ...(packageReplyReceipt && {packageReplyReceipt:true as const}), ...(coordinate && {coordinationPolicy:'decision-material-v1' as const}), handoffPolicy, ...(personal && { memberContextPolicy: 'member-context-v1' as const, ...((!parent || this.visibility.primary(parent.id).expressionPolicy || statementSlot) && {expressionPolicy:'invitation-v1' as const}) }), ...(continuation && {continuationPolicy: 'durable-v1' as const}), ...(instanceBound && {roomPolicy: 'instance-v1' as const}), id: input.id ?? id(), requestedTargets: [...new Set(input.requestedTargets)], bindingState: input.bindingState ?? 'bound', revision: 1, sequence, createdAt: now(), enqueuedAt: new Date(Math.max(Date.now(), ...this.rows<SourceWork>('cc_sources').slice(-1).map(s => Date.parse(s.enqueuedAt ?? s.createdAt) + 1))).toISOString(), priority: 'normal', orderRevision: 1 };
    this.db.prepare('INSERT INTO cc_sources VALUES(?,?,?,?)').run(source.id, source.conversationId, sequence, JSON.stringify(source));
    for (const memberId of source.requestedTargets) {
      const enabled = this.get<Member>('cc_members', memberId).enabled;
      const delivery: Delivery = { id: id(), sourceId: source.id, memberId, ...(instanceBound && { roomMember: this.roomMembers.resolve(conversation.id, memberId) }), status: enabled ? 'pending' : 'held', ...(enabled ? {} : { holdReason: '成员已禁用；需要显式恢复。' }), revision: 1 };
      this.db.prepare('INSERT INTO cc_deliveries VALUES(?,?,?,?,?,?)').run(delivery.id, source.id, memberId, null, delivery.status, JSON.stringify(delivery));
    }
    this.factors.recordSource(source);
    if(source.publicStatement && source.expressionPolicy){
      if(retryStatement)this.factors.bindRetry(source,retryStatement);
      else this.factors.bindStatement(source,statementSlot);
    }
    this.cooperation.changed(source.conversationId); this.event(source.conversationId, 'source.admitted', { sourceId: source.id, kind: source.kind, targets: source.requestedTargets }); return source;
  }
  detail(conversationId: string, mode: 'full' | 'chat' = 'full'): ConversationDetail {
    const conversation = this.get<Conversation>('cc_conversations', conversationId);
    const sources = this.rows<SourceWork>('cc_sources', 'WHERE conversation_id=? ORDER BY sequence', [conversationId]);
    // Restrict large JSON payloads in SQLite, keeping insertion order across interleaved sources and runs.
    const forSources = 'WHERE source_id IN (SELECT id FROM cc_sources WHERE conversation_id=?) ORDER BY rowid';
    const forInvocations = 'WHERE invocation_id IN (SELECT id FROM cc_invocations WHERE conversation_id=?) ORDER BY rowid';
    const forDeliveries = 'WHERE delivery_id IN (SELECT d.id FROM cc_deliveries d JOIN cc_sources s ON s.id=d.source_id WHERE s.conversation_id=?) ORDER BY rowid';
    return { conversation, workspaceChangeBlock:this.options.workspaceChangeBlock?.(conversationId), obligations: this.obligations.list(conversationId), projectExports: this.projectExports.list(conversationId), projectIntents: this.projects.pending(conversationId), ...this.cross.detail(conversationId), ...this.actions.detail(conversationId), ...this.memory.detail(conversationId), readCursor: this.visibility.readCursor(conversationId), attachments: this.workbench.attachments(conversationId), ...this.artifacts.detail(conversationId), ...this.cooperation.detail(conversationId, mode), interactions: this.interactions.list(conversationId), messages: mode === 'chat' ? [] : this.rows<ConversationMessage>('cc_messages', 'WHERE conversation_id=? ORDER BY rowid', [conversationId]), sources,
      deliveries: this.rows<Delivery>('cc_deliveries', forSources, [conversationId]),
      batches: this.rows<DispatchBatch>('cc_batches', forSources, [conversationId]),
      invocations: this.invocations(conversationId),
      responses: this.rows<CollaborationResponse>('cc_responses', 'WHERE conversation_id=? ORDER BY rowid', [conversationId]),
      consumptions: this.rows<Consumption>('cc_consumptions', forSources, [conversationId]),
      evidence: mode === 'chat' ? [] : this.rows<AcceptanceEvidence>('cc_evidence', forInvocations, [conversationId]), events: mode === 'chat' ? [] : this.events(0, conversationId),
      contracts: mode === 'chat' ? undefined : this.contractHistory.list(conversationId),
      inputManifests: mode === 'chat' ? undefined : this.rows<InputManifest>('cc_manifests', forInvocations, [conversationId]),
      routingDecisions: this.rows<RoutingDecision>('cc_routing', forSources, [conversationId]).filter(r => r.sourceId),
      recoveryChecks: this.rows<RecoveryCheck>('cc_recovery_checks', forInvocations, [conversationId]),
      nativeSessions: this.nativeSessions(conversationId), tasks: this.tasks.list(conversationId), taskHandoffs: this.tasks.handoffs(conversationId), responsibility: this.tasks.projection(conversationId),
      holdRechecks: this.rows<HoldRecheck>('cc_hold_rechecks', forDeliveries, [conversationId]) };
  }
  invocations(conversationId?: string): CollaborationInvocation[] { return this.rows('cc_invocations', conversationId ? 'WHERE conversation_id=? ORDER BY rowid' : 'ORDER BY rowid', conversationId ? [conversationId] : []); }
  invocation(invocationId: string): CollaborationInvocation { return this.get('cc_invocations', invocationId); }
  async searchProjectMcp(id:string, args:Record<string,unknown>, callId:string, signal:AbortSignal, redact:(text:string)=>string = text => text) {
    checkText(callId,'工具调用编号',200);
    const query = args.query;
    if (Object.keys(args).length !== 1 || typeof query !== 'string' || !query.trim() || query.length > 160 ||
        !/^[\p{L}\p{N} _.,，。()-]+$/u.test(query)) throw new AppError(400,'请输入简短的资料检索词。');
    const contract = this.contract(id), reader = contract.workspaceGrant?.mcpReader, clients = this.options.mcpReaders;
    if (!reader || !clients || !contract.projectWork || contract.projectReview || contract.visibility || contract.toolPolicyVersion !== 'cross-action-v1') throw new AppError(403,'本次执行未授权使用外部资料源。');
    const verify = () => {
      signal.throwIfAborted();
      const run = this.invocation(id);
      if (run.status !== 'running' || run.acceptance !== 'accepted' || clients.lookup(reader.id).revision !== reader.revision) throw new AppError(409,'本次资料查询已失效。');
      this.visibility.assertTool(id,'project_mcp_search');
      this.validateContract(contract);
    };
    verify();
    const queryDigest = textDigest(query);
    const rows = this.db.prepare("SELECT value FROM cc_evidence WHERE invocation_id=? AND json_extract(value,'$.detail.origin')='project_mcp' ORDER BY rowid").all(id) as {value:string}[];
    const evidence = rows.map(row => (JSON.parse(row.value) as AcceptanceEvidence).detail);
    const prior = evidence.filter(detail => detail.callId === callId);
    if (prior.length) {
      const last = prior.at(-1)!;
      if (last.state === 'succeeded' && last.queryDigest === queryDigest) return {source:reader.label, text:last.text};
      throw new AppError(409,'该调用编号已使用；请核对状态，重试请发起新的查询。');
    }
    if (evidence.filter(d => d.state === 'started').length >= 16) throw new AppError(409,'本轮已达到资料查询次数上限。');
    const detail = {origin:'project_mcp',callId,readerId:reader.id,tool:reader.tool,queryDigest,configurationRevision:reader.revision};
    this.recordEvidence(id,{kind:'tool',detail:{...detail,state:'started'}});
    try {
      const text = redact(await clients.search(reader,query,signal,verify));
      verify();
      this.recordEvidence(id,{kind:'tool',detail:{...detail,state:'succeeded',text,resultDigest:textDigest(text)}});
      return {source:reader.label,text};
    } catch (error) {
      this.recordEvidence(id,{kind:'tool',detail:{...detail,state:'failed'}});
      if (contract.progressPolicy && error instanceof McpFailure && clients.redactSecrets(error.message)===error.message && redact(error.message)===error.message) {
        verify();
        throw error;
      }
      throw new AppError(409,'资料查询未完成，请确认授权与服务状态后重试。');
    }
  }
  progressUpdate(invocationId: string, args: Record<string,unknown>, callId: string) {
    return this.tx(()=>{
      const run=this.invocation(invocationId), contract=this.contract(invocationId);
      this.visibility.assertTool(invocationId,'work_progress');
      if (!canReportProgress({...contract, memberContextMode:runtimeMemberContextMode(contract.memberContext)}) ||
          run.status!=='running' || run.acceptance!=='accepted' || run.cancelRevision)
        throw new AppError(403,'当前执行无法提交工作进展。');
      if (Object.keys(args).length!==1 || typeof args.message!=='string' || !args.message.trim() || Array.from(args.message).length>400)
        throw new AppError(400,'进展须为 1 至 400 个字符。');
      const message=args.message.trim();
      const {replayed}=this.command('progress:'+invocationId+':'+callId, {message}, ()=>({recorded:true}));
      return {message,replayed};
    });
  }
  bindToolCall(invocationId: string, name: string, args: Record<string, unknown>, callId: string): void {
    checkText(callId, 'tool call identity', 200);
    this.tx(() => this.command(`runtime-tool-binding:${invocationId}:${callId}`, { name, args }, () => ({ registered: true })));
  }
  response(responseId: string): CollaborationResponse { return this.get('cc_responses', responseId); }
  accountFor(invocationId: string): CollaborationAccount { return JSON.parse((this.db.prepare('SELECT account_snapshot FROM cc_invocations WHERE id=?').get(invocationId) as { account_snapshot: string }).account_snapshot); }
  private saveDelivery(delivery: Delivery): void { this.db.prepare('UPDATE cc_deliveries SET status=?,response_id=?,value=? WHERE id=?').run(delivery.status, delivery.responseId ?? null, JSON.stringify(delivery), delivery.id); }
  private busy(i: CollaborationInvocation): boolean { return !terminal.has(i.status) || i.teardown !== 'confirmed'; }
  unfinishedInvocations(status?: 'prepared' | 'cancel_requested'): CollaborationInvocation[] {
    const filter = status ? " AND json_extract(value,'$.status')=?" : '';
    // Without statistics SQLite can prefer a rowid scan over sorting a handful of open runs.
    return this.rows('cc_invocations', `INDEXED BY cc_unfinished_invocations WHERE ${unfinishedSql}${filter} ORDER BY rowid`, status ? [status] : []);
  }
  private busyMembers(conversationId: string) {
    const rows = this.db.prepare(`SELECT member_id FROM cc_invocations INDEXED BY cc_occupied_members
      WHERE conversation_id=? AND ${occupiedSql}`).all(conversationId);
    return new Set(rows.map(row => String(row.member_id)));
  }
  projectWriterReady(i: CollaborationInvocation): boolean {
    const current = this.contract(i.id);
    if (!current.projectWork) return true;
    const root = current.workspaceGrant;
    if (!root) return false;
    // The invocation row order is stable across restarts. Unknown teardown keeps its place.
    const writers = this.db.prepare(`SELECT id FROM cc_invocations INDEXED BY cc_occupied_members
      WHERE rowid < (SELECT rowid FROM cc_invocations WHERE id=?) AND ${occupiedSql}`).all(i.id)
      .map(row => this.contractMetadata(String(row.id))).filter(c => c.projectWork);
    if (this.options.singleProjectVm) return writers.length === 0;
    return !writers.some(row => {
      const prior = row.workspaceGrant;
      return !prior || prior.device === root.device && prior.inode === root.inode || prior.path === root.path ||
        prior.path.startsWith(root.path + sep) || root.path.startsWith(prior.path + sep);
    });
  }
  /** Reads and claims synchronously under the same write lock: there is no async resolver snapshot. */
  admitNext(): Admission | undefined {
    const nested=!!this.emitted;
    try { return this.tx(() => {
      this.tasks.reconcile(); this.obligations.reconcile(); this.cross.sweep(); this.actions.reconcile(); this.artifacts.sweep(); this.interactions.sweep(); this.cooperation.reconcileDeliveries();
      const { rooms, deliveries } = this.cooperation.schedulingQueues('admission');
      for (const { conversation, sources } of rooms) {
        const busy = this.busyMembers(conversation.id); const held = new Set<string>();
        for (const source of sources) {
          if (source.bindingState === 'unresolved') {
            if (busy.size || !this.cooperation.resolveUnbound(source)) break;
            // Commit the routed delivery first: a later guard failure must leave a
            // concrete held item, rather than roll routing back and retry forever.
            if (source.responsibilityGuard) return;
            return this.admitNext();
          }
          const outstanding = deliveries.get(source.id)!; if (!outstanding.length) continue;
          const preparation=source.publicStatement && source.expressionPolicy ? this.factors.preparationState(source.id) : undefined;
          if(preparation===0)continue;
          const taskHold = (preparation===-1 ? '成员的私下判断未完成，请重新邀请发言。' : !this.factors.preparationActive(source.id) ? '原发言邀请已撤回。' : undefined) ?? this.visibility.admissionReason(source) ?? this.obligations.admissionReason(source) ?? this.actions.admissionReason(source) ?? this.tasks.admissionReason(source) ?? this.artifacts.admissionReason(source);
          if (taskHold) { for (const d of outstanding) if (d.status === 'pending') { d.status = 'held'; d.holdReason = taskHold; d.revision++; this.saveDelivery(d); } continue; }
          // Bound recipients never silently fall back to a new default member.
          for (const d of outstanding) if (d.status === 'pending' && ((d.roomMember && !this.roomMembers.isCurrent(d.roomMember)) || !this.get<Member>('cc_members', d.memberId).enabled || !conversation.memberIds.includes(d.memberId))) { d.status = 'held'; d.holdReason = '成员已禁用或离开会话；需要显式恢复。'; d.revision++; this.saveDelivery(d); this.event(conversation.id, 'delivery.held', { deliveryId: d.id }); }
          for (const d of outstanding.filter(d => d.status === 'pending')) { try { this.workbench.resolveMember(this.get<Member>('cc_members', d.memberId)); } catch { d.status = 'held'; d.holdReason = '成员账户或默认模型不可用；请修正配置后重验。'; d.revision++; this.saveDelivery(d); } }
          if(source.publicStatement && source.expressionPolicy){
            for(const delivery of outstanding.filter(d=>d.status==='pending' && d.roomMember)){
              try{this.factors.statementMaterials(source.id,delivery.roomMember!,this.factors.cutoff(conversation.id));}
              catch(error){if(!(error instanceof AppError))throw error;
                delivery.status='held';delivery.holdReason=error.message;delivery.revision++;this.saveDelivery(delivery);
                this.event(conversation.id,'delivery.held',{deliveryId:delivery.id});}
            }
          }
          if (source.projectWork || source.projectReview) {
            for (const delivery of outstanding.filter(d => d.status === 'pending')) {
              try { if (source.projectReview) this.projectReviews.requireGrant(conversation.id,delivery.memberId,source.projectReview.grantRevision);
                else this.verifyProjectWork(source, delivery.memberId, conversation.workspaceGrant); }
              catch (error) {
                if (!(error instanceof AppError)) throw error;
                delivery.status = 'held'; delivery.holdReason = error.message; delivery.revision++;
                this.saveDelivery(delivery); this.event(conversation.id, 'delivery.held', { deliveryId: delivery.id });
              }
            }
          }
          const eligible = outstanding.filter(d => d.status === 'pending'); if (!eligible.length) continue;
          const targets = outstanding.some(d => d.status === 'held') ? eligible.slice(0, 1) : eligible;
          if (this.cooperation.delayed(source.id) || targets.some(d => busy.has(d.memberId) || held.has(d.memberId) || this.cooperation.suppressed(conversation.id, d.memberId))) { for (const d of targets) held.add(d.memberId); continue; }
          const claimId = id(); const createdAt = now();
          this.db.prepare('INSERT INTO cc_claims VALUES(?,?,?,?,?)').run(claimId, source.id, source.revision, JSON.stringify(targets.map(d => d.memberId)), createdAt);
          const batch: DispatchBatch = { ...(source.memberContextPolicy && { factorCutoff: this.factors.cutoff(conversation.id) }), id: id(), sourceId: source.id, targets: targets.map(d => d.memberId), mode: targets.length > 1 ? 'parallel' : 'serial', createdAt, historyCutoff: this.messageCursor(conversation.id) };
          this.db.prepare('INSERT INTO cc_batches VALUES(?,?,?,?)').run(batch.id, source.id, claimId, JSON.stringify(batch));
          const invocations: CollaborationInvocation[] = [];
          for (const delivery of targets) {
            const member = this.workbench.resolveMember(this.get<Member>('cc_members', delivery.memberId)); const account = this.get<CollaborationAccount>('cc_accounts', member.accountId);
            const invocation: CollaborationInvocation = { ...(delivery.roomMember && {roomMember:delivery.roomMember}), id: id(), conversationId: conversation.id, batchId: batch.id, responseId: id(), memberId: member.id, member, status: 'prepared', acceptance: 'unknown', continuity: 'unknown', teardown: 'unknown', dispatchStarted: false, createdAt, invocationRevision: 1, cancelRevision: 0, recoveryState: 'none' };
            const response: CollaborationResponse = { id: invocation.responseId, invocationId: invocation.id, conversationId: conversation.id, memberId: member.id, status: 'prepared', content: '', inputSourceIds: [source.id], inputRevision: 1, createdAt };
            this.db.prepare('INSERT INTO cc_invocations VALUES(?,?,?,?,?,?,?)').run(invocation.id, invocation.conversationId, batch.id, member.id, response.id, JSON.stringify(account), JSON.stringify(invocation));
            this.db.prepare('INSERT INTO cc_responses VALUES(?,?,?,?)').run(response.id, invocation.id, conversation.id, JSON.stringify(response));
            const consumption: Consumption = { id: id(), sourceId: source.id, deliveryId: delivery.id, memberId: member.id, responseId: response.id, kind: 'prompt', sourceRevision: source.revision, sourceDigest: hash(source.content), createdAt };
            this.db.prepare('INSERT INTO cc_consumptions VALUES(?,?,?,?,?)').run(consumption.id, source.id, delivery.id, response.id, JSON.stringify(consumption));
            if ((source.kind === 'a2a' || source.kind === 'mention') && source.authorMemberId && source.parentInvocationId) {
              const proof: FailureProof = { sourceId: source.id, responseId: response.id, invocationId: invocation.id, callerMemberId: source.authorMemberId, callerInvocationId: source.parentInvocationId, identity: 'strict' };
              this.db.prepare('INSERT INTO cc_failure_proofs VALUES(?,?,?)').run(source.id, response.id, JSON.stringify(proof));
            }
            delivery.status = 'consumed'; delivery.responseId = response.id; delivery.revision++; this.saveDelivery(delivery);
            this.cooperation.changed(conversation.id);
            this.tasks.bindAdmission(source, invocation); this.obligations.bindAdmission(source,invocation); this.actions.bind(source, invocation);
            const contract = this.makeContract(invocation, batch); invocation.contractId = contract.id;
            this.contractHistory.insert(conversation.id, contract); this.put('cc_invocations', invocation);
            try { this.obligations.seedGuardedRoot(source,invocation); }
            catch (error) { throw new GuardAdmissionFailure(source.id,error); }
            invocations.push(invocation);
          }
          this.event(conversation.id, 'batch.admitted', { batchId: batch.id, sourceId: source.id, mode: batch.mode, targets: batch.targets, invocationIds: invocations.map(i => i.id) });
          return { batch, invocations };
        }
      }
      return undefined;
    }); } catch (error) {
      if (nested || !(error instanceof GuardAdmissionFailure)) throw error;
      // The failed admission was rolled back, including every task/root/consumption.
      // Hold the original request in a new transaction instead of repeatedly launching it.
      return this.tx(() => {
        const source=this.get<SourceWork>('cc_sources',error.sourceId);
        const reason=error.message+(error.cause instanceof AppError ? ' '+error.cause.message : ' 登记事务失败。');
        for (const d of this.rows<Delivery>('cc_deliveries','WHERE source_id=?',[source.id])) {
          if (d.status!=='pending') continue;
          d.status='held';d.holdReason=reason;d.revision++;this.saveDelivery(d);
        }
        this.cooperation.changed(source.conversationId);
        this.event(source.conversationId,'responsibility.guard_failed',{sourceId:source.id,reason});
        return undefined;
      });
    }
  }
  nativeSessions(conversationId: string): NativeSessionBinding[] { return this.rows('cc_native_sessions', 'WHERE conversation_id=? ORDER BY rowid', [conversationId]); }
  private packageReadsVisible(conversationId: string, bindingId: string): boolean {
    const reads = this.db.prepare(`SELECT DISTINCT r.package_id, r.version_id
      FROM cc_invocations i JOIN cc_version_package_reads r ON r.invocation_id=i.id
      WHERE i.conversation_id=? AND json_extract(i.value,'$.sessionPlan.bindingId')=?`)
      .all(conversationId, bindingId) as {package_id:string; version_id:string}[];
    const packages = new Map<string, Set<string>>();
    for (const {package_id, version_id} of reads) {
      let readable = packages.get(package_id);
      if (!readable) {
        readable = this.versionPackages.readableVersions(conversationId, package_id);
        packages.set(package_id, readable);
      }
      if (!readable.has(version_id)) return false;
    }
    return true;
  }

  // A reserved resume plan can outlive a change to the source it previously read.
  private replaceRevokedSession(i: CollaborationInvocation): void {
    const plan = i.sessionPlan;
    if (plan?.mode !== 'resume' || !plan.bindingId || !plan.identity || this.packageReadsVisible(i.conversationId, plan.bindingId)) return;
    const previous = this.get<NativeSessionBinding>('cc_native_sessions', plan.bindingId);
    const reason = '先前读取的资料已不可见，使用新的原生会话。';
    previous.status = 'sealed'; previous.reason = reason; previous.updatedAt = now();
    this.put('cc_native_sessions', previous);
    const next = this.newSession(i, previous.fingerprint, plan.identity, reason, previous);
    i.sessionPlan = {mode:'replace', bindingId:next.id, identity:plan.identity, reason,
      ...(plan.fingerprint && {fingerprint:plan.fingerprint})};
    this.saveInvocation(i);
    this.event(i.conversationId, 'session.replaced', {invocationId:i.id, bindingId:next.id, previousBindingId:previous.id, reason});
  }

  sessionForDispatch(invocationId: string): NativeSessionPlan | undefined {
    return this.tx(() => {
      const i = this.invocation(invocationId);
      if (i.status !== 'running' || i.acceptance === 'accepted') throw new AppError(409, '本轮已不处于派发阶段。');
      this.replaceRevokedSession(i);
      return i.sessionPlan;
    });
  }

  /** Called after runtime discovery, before dispatch. Replays recheck access to prior tool results. */
  prepareSession(invocationId: string, identity: NativeSessionIdentity): NativeSessionPlan {
    return this.tx(() => {
      const i = this.invocation(invocationId), c = this.contract(i.id);
      if (i.status !== 'prepared' || i.dispatchStarted) throw new AppError(409, '原生会话计划只能在派发前创建。');
      if (i.sessionPlan) {
        this.replaceRevokedSession(i);
        return i.sessionPlan!;
      }
      const previous = this.nativeSessions(i.conversationId).filter(s => s.memberId === i.memberId).at(-1);
      const compatible = identity.supported && !!identity.fingerprint && !!i.member.model && c.adapterCapabilityVersion === 'native-continuity-v1';
      const source = this.visibility.primary(i.id);
      const imageTurn = this.workbench.imageReferences(i.conversationId, source.attachmentIds).length > 0;
      const fingerprint = sessionFingerprint(c, identity, imageTurn ? i.id : undefined);
      if (compatible && previous?.status === 'ready' && previous.fingerprint === fingerprint && previous.nativeSessionId && previous.anchor) {
        const prior = this.invocation(previous.lastInvocationId);
        if (prior.status !== 'succeeded' || prior.acceptance !== 'accepted' || prior.teardown !== 'confirmed' || (prior.cancelRevision ?? 0) > 0) throw new AppError(409, '前序执行未安全释放，不能续接。');
        previous.status = 'reserved'; previous.lastInvocationId = i.id; previous.updatedAt = now(); this.put('cc_native_sessions', previous);
        i.sessionPlan = { bindingId: previous.id, mode: 'resume', ...(c.projectContinuity ? { fingerprint, previousInvocationId:prior.id } : {}), nativeSessionId: previous.nativeSessionId, previousAnchor: previous.anchor, identity, reason: '前序执行成功并已退出，配置与原生身份兼容。' };
      } else if (c.adapterCapabilityVersion !== 'native-continuity-v1' || (i.member.carrier.endsWith('-api') || i.member.carrier === 'hermes-agent')) {
        i.sessionPlan = { mode: 'unsupported', reason: c.adapterCapabilityVersion !== 'native-continuity-v1' ? '保留旧执行的 fresh 契约。' : '此运行时使用平台历史开始新执行。' };
        if (previous && c.adapterCapabilityVersion === 'native-continuity-v1') { previous.status = 'sealed'; previous.reason = i.sessionPlan.reason; previous.updatedAt = now(); this.put('cc_native_sessions', previous); }
      } else {
        const reason = imageTurn ? '截图仅供本轮查看，使用独立原生会话。' : !compatible ? (!i.member.model ? '模型未固定，保守新建以避免默认模型变化。' : identity.reason) : !previous ? '本会话成员首次建立原生会话。' : previous.fingerprint !== fingerprint ? this.sessionChangeReason(previous, c, identity) : '前代缺少可安全续接的成功与历史证据。';
        if (previous) { previous.status = 'sealed'; previous.reason = reason; previous.updatedAt = now(); this.put('cc_native_sessions', previous); }
        const binding = this.newSession(i, fingerprint, identity, reason, previous);
        i.sessionPlan = { bindingId: binding.id, ...(imageTurn ? { imageTurnOnly: true } : {}), ...(c.projectContinuity ? { fingerprint } : {}), mode: previous ? 'replace' : 'fresh', reason, identity };
      }
      this.replaceRevokedSession(i);
      this.saveInvocation(i); this.event(i.conversationId, 'session.planned', { invocationId, ...i.sessionPlan }); return i.sessionPlan;
    });
  }
  private sessionChangeReason(previous: NativeSessionBinding, current: ExecutionContractSnapshot, identity: NativeSessionIdentity): string {
    if (this.invocation(previous.lastInvocationId).sessionPlan?.imageTurnOnly) return '上一轮包含截图，本轮从可见的文字记录开始。';
    const prior = this.contract(previous.lastInvocationId), reasons: string[] = [];
    if (hash(prior.accountMetadataSnapshot) !== hash(current.accountMetadataSnapshot)) reasons.push('账户配置变化');
    if (prior.memberSnapshot.carrier !== current.memberSnapshot.carrier) reasons.push('承载变化');
    if (prior.memberSnapshot.model !== current.memberSnapshot.model) reasons.push('模型变化');
    if (prior.memberSnapshot.instructions !== current.memberSnapshot.instructions) reasons.push('成员职责变化');
    if (prior.mayProposeProject !== current.mayProposeProject || prior.projectWork !== current.projectWork || prior.projectAccessMode !== current.projectAccessMode || prior.workspaceGrant?.revision !== current.workspaceGrant?.revision || prior.toolPolicyVersion !== current.toolPolicyVersion) reasons.push('工具权限变化');
    if (prior.workspaceScope !== current.workspaceScope) reasons.push('工作目录变化');
    if (prior.adapterCapabilityVersion !== current.adapterCapabilityVersion) reasons.push('适配策略变化');
    const oldIdentity = this.invocation(previous.lastInvocationId).sessionPlan?.identity;
    if (oldIdentity?.fingerprint !== identity.fingerprint) reasons.push(oldIdentity?.version !== identity.version ? 'CLI 版本变化' : '认证凭据、CLI 配置或目录身份变化');
    return `${reasons.join('；') || '兼容配置变化'}，封存旧代并新建。`;
  }
  private newSession(i: CollaborationInvocation, fingerprint: string, identity: NativeSessionIdentity, reason: string, previous?: NativeSessionBinding): NativeSessionBinding {
    const c = this.contract(i.id), createdAt = now();
    const b: NativeSessionBinding = { id: id(), conversationId: i.conversationId, memberId: i.memberId, sequence: (previous?.sequence ?? 0) + 1,
      ...(previous ? { previousBindingId: previous.id } : {}), status: 'reserved', reason, fingerprint, accountId: c.accountMetadataSnapshot.id,
      accountRevision: c.accountMetadataSnapshot.revision ?? 1, model: i.member.model, carrier: i.member.carrier, workspaceScope: c.workspaceScope,
      runtimeVersion: identity.version, lastInvocationId: i.id, createdAt, updatedAt: createdAt };
    this.db.prepare('INSERT INTO cc_native_sessions VALUES(?,?,?,?,?)').run(b.id, b.conversationId, b.memberId, b.sequence, JSON.stringify(b));
    return b;
  }
  private validateSessionEvent(i: CollaborationInvocation, e: RuntimeEvent): void {
    if (i.roomMember) {
      this.roomMembers.assertCurrent(i.roomMember, i.conversationId, i.memberId);
      const expected = {conversationId: i.conversationId, memberId: i.memberId, invocationId: i.id, roomMemberId: i.roomMember.id, responseId: i.responseId};
      for (const [key, value] of Object.entries(expected)) if (e.detail[key] !== undefined && e.detail[key] !== value) {
        throw new AppError(409, '回执与执行的房间成员身份不一致。', 'room_member_conflict');
      }
    }
    if (i.roomMember && typeof e.detail.nativeSessionId === 'string') {
      const sid = e.detail.nativeSessionId;
      if ((i.nativeSessionId && sid !== i.nativeSessionId) ||
          (i.sessionPlan?.nativeSessionId && sid !== i.sessionPlan.nativeSessionId)) {
        throw new AppError(409, '回执与本轮原生会话不一致。', 'session_identity_conflict');
      }
      if (!i.nativeSessionId && this.db.prepare(`SELECT 1 FROM cc_invocations
        WHERE json_extract(value,'$.nativeSessionId')=? AND json_extract(value,'$.member.carrier')=?
        AND (conversation_id<>? OR member_id<>? OR COALESCE(json_extract(value,'$.roomMember.id'),'')<>?) LIMIT 1`)
          .get(sid, i.member.carrier, i.conversationId, i.memberId, i.roomMember.id)) {
        throw new AppError(409, '该原生会话属于其他房间成员实例。', 'session_identity_conflict');
      }
      if (i.nativeTurnId && typeof e.detail.nativeTurnId === 'string' && i.nativeTurnId !== e.detail.nativeTurnId) {
        throw new AppError(409, '回执与本轮原生轮次不一致。', 'session_identity_conflict');
      }
    }
    if (!i.sessionPlan?.bindingId) return;
    if (e.kind === 'session_replaced') {
      const exposed = this.rows<AcceptanceEvidence>('cc_evidence', 'WHERE invocation_id=?', [i.id]).some(x => x.kind === 'exposed' && x.detail.source !== 'platform_prompt');
      if (i.status !== 'running' || i.sessionPlan.mode !== 'resume' || i.acceptance === 'accepted' || exposed || e.detail.beforeInput !== true || e.detail.previousSessionId !== i.sessionPlan.nativeSessionId) throw new AppError(409, '输入发送后不能以重建会话重发。', 'session_replace_conflict');
    }
    if (e.kind === 'session' && typeof e.detail.nativeSessionId === 'string' && (i.nativeSessionId && i.nativeSessionId !== e.detail.nativeSessionId || i.sessionPlan.nativeSessionId && i.sessionPlan.nativeSessionId !== e.detail.nativeSessionId)) throw new AppError(409, '原生会话证据身份冲突。', 'session_identity_conflict');
    if (e.kind === 'session' && typeof e.detail.nativeSessionId === 'string' && this.rows<NativeSessionBinding>('cc_native_sessions').some(b => b.id !== i.sessionPlan?.bindingId && b.carrier === i.member.carrier && b.nativeSessionId === e.detail.nativeSessionId)) throw new AppError(409, '该原生会话已绑定其他成员或代次。', 'session_identity_conflict');
  }
  private applySessionEvent(i: CollaborationInvocation, e: AcceptanceEvidence): void {
    if (!i.sessionPlan?.bindingId || i.status !== 'running' || (i.cancelRevision ?? 0) > 0) return;
    let b = this.get<NativeSessionBinding>('cc_native_sessions', i.sessionPlan.bindingId);
    if (b.lastInvocationId !== i.id || b.status === 'sealed') return;
    if (e.kind === 'session_replaced') {
      b.status = 'sealed'; b.reason = String(e.detail.reason || '原生历史不可续接，输入发送前重建。'); b.updatedAt = now(); this.put('cc_native_sessions', b);
      b = this.newSession(i, b.fingerprint, i.sessionPlan.identity!, b.reason, b);
      i.sessionPlan = { bindingId: b.id, ...(i.sessionPlan.fingerprint ? {fingerprint:b.fingerprint} : {}), mode: 'replace', reason: b.reason, identity: i.sessionPlan.identity };
      this.event(i.conversationId, 'session.replaced', { invocationId: i.id, bindingId: b.id, previousBindingId: b.previousBindingId, reason: b.reason });
    }
    if (e.kind === 'session' && typeof e.detail.nativeSessionId === 'string') {
      b.nativeSessionId = e.detail.nativeSessionId;
      if (e.detail.historyVerified === true && typeof e.detail.anchor === 'string' && e.detail.anchor) { b.anchor = e.detail.anchor; b.evidenceId = e.id; }
      b.updatedAt = now(); this.put('cc_native_sessions', b);
    }
  }
  private settleSession(i: CollaborationInvocation): void {
    if (!i.sessionPlan?.bindingId) return;
    const b = this.get<NativeSessionBinding>('cc_native_sessions', i.sessionPlan.bindingId);
    if (b.lastInvocationId !== i.id || b.status === 'sealed') return;
    const evidence = b.evidenceId && this.get<AcceptanceEvidence>('cc_evidence', b.evidenceId);
    const ready = !i.sessionPlan.imageTurnOnly && i.status === 'succeeded' && i.teardown === 'confirmed' && i.acceptance === 'accepted' && (i.cancelRevision ?? 0) === 0 &&
      i.sessionPlan.identity?.supported && !!i.member.model && evidence && evidence.invocationId === i.id && b.anchor && i.continuity !== 'unknown';
    b.status = ready ? 'ready' : 'sealed'; b.updatedAt = now();
    if (!ready) b.reason = i.sessionPlan.imageTurnOnly ? '含截图的原生会话已封存，后续沿用可见的文字记录。' : '本轮未同时取得成功、真实退出及可续接历史证据，后续不复用此代。';
    this.put('cc_native_sessions', b); this.event(i.conversationId, 'session.settled', { invocationId: i.id, bindingId: b.id, status: b.status, reason: b.reason });
  }
  startInvocation(invocationId: string): CollaborationInvocation {
    return this.tx(() => {
      const i = this.invocation(invocationId);
      if (i.status !== 'prepared' || i.dispatchStarted) throw new AppError(409, 'Invocation cannot start again.');
      if (!this.projectWriterReady(i)) throw new AppError(409, '项目正在等待前一执行确认退出。');
      this.validateContract(this.contract(i.id)); this.prepareInput(i.id);
      this.replaceRevokedSession(i);
      i.status = 'running'; i.dispatchStarted = true; i.startedAt = now(); this.saveInvocation(i);
      const r = this.response(i.responseId); r.status = 'running'; this.put('cc_responses', r);
      this.event(i.conversationId, 'invocation.dispatch_started', { invocationId }); return i;
    });
  }
  /** Internal Engine hooks; never exposed as member tools or user HTTP mutations. */
  openExecutionClose(invocationId:string,identity:ExecutionCloseIdentity) {return this.executionCloses.open(invocationId,identity);}
  recordExecutionManagedJob(invocationId:string,receipt:ManagedJobOwnerReceipt,resourceId:string) {this.executionCloses.recordManagedJob(invocationId,receipt,resourceId);}
  recordExecutionCloseEvent(invocationId:string,event:ExecutionLifecycleEvent) {this.executionCloses.record(invocationId,event);}
  commitExecutionClose(invocationId:string,receipt:ExecutionCloseReceipt):ExecutionReleasePermit {return this.executionCloses.commit(invocationId,receipt);}
  recordExecutionLeaseReleased(invocationId:string,permit:ExecutionReleasePermit,confirmed:boolean) {this.executionCloses.release(invocationId,permit,confirmed);}
  failureEvidence(id:string): AcceptanceEvidence[] {
    return this.rows<AcceptanceEvidence>('cc_evidence', "WHERE invocation_id=? AND json_extract(value,'$.detail.observation')='execution_failure' ORDER BY rowid", [id]);
  }
  recordEvidence(invocationId: string, event: RuntimeEvent): void {
    this.tx(() => {
      const i = this.invocation(invocationId);
      this.validateSessionEvent(i, event);
      const frozen=this.contractMetadata(i.id);
      if (frozen.roomRuleTurn?.kind === 'player' || frozen.memberContext?.statementSourceId || frozen.memberContext?.mode==='private') {
        const safe = playerEvidence(event);
        if (!safe) return;
        event = safe;
      }
      const evidence: AcceptanceEvidence = { id: id(), invocationId, kind: event.kind, detail: event.detail, createdAt: now() };
      this.db.prepare('INSERT INTO cc_evidence VALUES(?,?,?)').run(evidence.id, invocationId, JSON.stringify(evidence));
      if (event.kind === 'accepted') i.acceptance = 'accepted';
      if (event.kind === 'not_accepted' && i.acceptance !== 'accepted') i.acceptance = 'not_accepted';
      if (frozen.executionClosePolicy!=='drain-v1' && (event.kind === 'process_exit' || event.kind === 'transport_settled') && event.detail.confirmed === true) i.teardown = 'confirmed';
      if (event.kind === 'session') { if (typeof event.detail.nativeSessionId === 'string') i.nativeSessionId = event.detail.nativeSessionId; if (typeof event.detail.nativeTurnId === 'string') i.nativeTurnId = event.detail.nativeTurnId; if (event.detail.continuity === 'fresh' || event.detail.continuity === 'resumed') i.continuity = event.detail.continuity; }
      if (event.kind === 'usage') i.usage = nativeUsage(event.detail) ?? i.usage;
      this.applySessionEvent(i, evidence);
      this.saveInvocation(i); this.factors.recordEvidence(i, evidence); this.event(i.conversationId, 'invocation.evidence', { invocationId, evidenceId: evidence.id, kind: event.kind });
      if (terminal.has(i.status) && i.teardown === 'confirmed' && i.acceptance === 'accepted') this.cooperation.observeTerminalEvidence(i);
      this.tasks.onInvocationChanged(i);
    });
  }
  requestCollaboration(invocationId: string, callId: string, input: { targets: string[]; content: string; publicStatement?: boolean; statementTo?:string[]; projectReview?: unknown; delivery?: ObligationDelegationInput }, maxDepth = 8): { sourceId: string; targets: string[]; replayed: boolean; actionId?: string; obligationId?: string; childId?: string; state?: 'queued' } {
    checkText(callId, 'callId', 200); checkText(input.content, 'content'); this.visibility.assertTool(invocationId, 'collaboration_request');
    return this.tx(() => {
      const i = this.invocation(invocationId);
      const result = this.command(`tool:${invocationId}:${callId}`, input, () => {
        if (i.status !== 'running') throw new AppError(409, 'Callback belongs to an inactive invocation.', 'stale_callback');
        const atomic = this.contract(i.id).followupPolicy === 'atomic-followup-v1';
        if (atomic && !input.publicStatement && input.delivery === undefined)
          throw new AppError(400, '协作工作需要 delivery 验收约定；首次委托请在其中填写 goal，无需先登记责任。', 'followup_contract_required');
        if (input.publicStatement !== undefined && typeof input.publicStatement !== 'boolean') throw new AppError(400, '发言邀请参数无效。');
        const audience=input.statementTo===undefined ? undefined : this.visibility.audience(i.conversationId,input.statementTo);
        if(audience && (!input.publicStatement || !audience.memberIds.includes(i.memberId) || !audience.memberIds.includes(input.targets?.[0]!)))throw new AppError(400,'限定发言的受众须包含发言者与邀请者。');
        if (input.publicStatement) {
          if (!this.contract(i.id).mayRequestPublicStatement || this.contract(i.id).projectWork && !audience || i.acceptance !== 'accepted' || i.cancelRevision || input.delivery !== undefined ||
              input.projectReview !== undefined || !Array.isArray(input.targets) || input.targets.length !== 1) throw new AppError(403, '当前执行只能从获准的公开协作单独邀请一名房间成员发言。');
          this.visibility.validateInvocation(i.id);
          this.artifacts.target(i.conversationId, input.targets[0]!);
        }
        if (!Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 2 || new Set(input.targets).size !== input.targets.length || (!input.publicStatement && input.targets.includes(i.memberId))) throw new AppError(400, 'Select 1–2 other conversation members.');
        const batch = this.get<DispatchBatch>('cc_batches', i.batchId); const source = this.get<SourceWork>('cc_sources', batch.sourceId);
        if (this.rows<SourceWork>('cc_sources', 'WHERE conversation_id=?', [i.conversationId]).filter(s => s.parentInvocationId === i.id && s.kind === 'a2a').length >= 16) throw new AppError(409, 'Invocation collaboration request limit reached.', 'collaboration_limit');
        if (source.projectRepair) throw new AppError(409,'本次修订完成后由平台交回原评审成员。');
        if (source.depth >= maxDepth) throw new AppError(409, 'Collaboration depth limit reached; wait for user input.', 'collaboration_limit');
        let ancestor: SourceWork | undefined = source; const visited = new Set<string>();
        while (ancestor && !visited.has(ancestor.id)) { visited.add(ancestor.id); if (ancestor.authorMemberId && input.targets.includes(ancestor.authorMemberId) && hash(ancestor.content.trim()) === hash(input.content.trim())) throw new AppError(409, '同内容自动请求不能往返祖先成员。', 'collaboration_bounce'); const parent: CollaborationInvocation | undefined = ancestor.parentInvocationId ? this.invocation(ancestor.parentInvocationId) : undefined; ancestor = parent ? this.get<SourceWork>('cc_sources', this.get<DispatchBatch>('cc_batches', parent.batchId).sourceId) : undefined; }
        let projectReview: SourceWork['projectReview'];
        if (input.projectReview !== undefined) {
          const contract = this.contract(i.id);
          if (i.acceptance !== 'accepted' || !contract.mayRequestProjectReview || !contract.projectWork || !contract.workspaceGrant || contract.visibility || contract.toolPolicyVersion!=='cross-action-v1') {
            if (contract.toolGuidancePolicy === 'capability-v1') throw safeToolDiagnostic('project_review_unavailable',403);
            throw new AppError(403,'只有已授权的公开项目执行能发起项目文件评审。');
          }
          this.validateContract(contract);
          this.visibility.validateInvocation(i.id);
          const paths = reviewPaths(input.projectReview);
          for (const target of input.targets) this.projectReviews.requireGrant(i.conversationId,target,contract.workspaceGrant.revision,contract.workspaceGrant);
          const previous = source.allowReviewRevision && this.cooperation.sources(i.conversationId).find(s=>s.projectReview?.revisionAuthorInvocationId===i.id);
          if (previous && canonical(previous.requestedTargets)===canonical(input.targets)) {
            if (input.delivery!==undefined || previous.content!==input.content || canonical(previous.projectReview!.paths)!==canonical(paths)) {
              throw new AppError(409,'原评审成员已收到本次委托，请等待评审结果。');
            }
            return {sourceId:previous.id,targets:previous.requestedTargets};
          }
          const eligible = input.delivery===undefined && source.allowReviewRevision && !previous && contract.workspaceGrant.reviewMode==='project' &&
            input.targets.length===1 && source.depth + 3 <= maxDepth;
          projectReview = {paths,grantRevision:contract.workspaceGrant.revision,originalSourceId:source.id,
            ...(eligible ? {revisionAuthorInvocationId:i.id} : {}),
            ...(contract.workspaceGrant.reviewMode === 'project' ? {mode:'project' as const, ...(contract.mayRunProjectNpmTest ? {npmTest:true as const} : {}), ...(contract.projectNpmChecks ? {projectNpmChecks:true as const} : {})} : {})};
        }
        const target = this.addSource({ conversationId: i.conversationId, kind: 'a2a', ...(input.publicStatement && { publicStatement: true }), ...(audience && {visibility:audience}), content: input.content, requestedTargets: input.targets, parentInvocationId: i.id, authorMemberId: i.memberId, depth: source.depth + 1, ...(projectReview ? {projectReview} : {}) });
        if(audience && input.publicStatement && source.kind==='user')this.obligations.waitForStatement(i.id,target.id);
        const child = input.delivery === undefined ? undefined : atomic
          ? this.obligations.bindAtomicDelegation(i.id, target, input.delivery, callId)
          : this.obligations.bindDelegation(i.id, target, input.delivery as ObligationDelegation);
        this.addMessage({ conversationId: i.conversationId, author: 'member', memberId: i.memberId, sourceId: target.id, content: input.content });
        return { sourceId: target.id, targets: target.requestedTargets,
          ...(atomic && child && {actionId:target.id,obligationId:child.parentId!,childId:child.id,state:'queued' as const}) };
      }); return { ...result.result, replayed: result.replayed };
    });
  }
  finish(invocationId: string, status: 'succeeded' | 'failed' | 'interrupted' | 'cancelled', content: string, expectedRevision?: number, maxDepth = 8, interruptionCause?: 'runtime_unknown'): void {
    this.finishTransition(invocationId, status, content, expectedRevision, maxDepth, undefined, interruptionCause);
  }
  private finishTransition(invocationId: string, status: 'succeeded' | 'failed' | 'interrupted' | 'cancelled', content: string, expectedRevision?: number, maxDepth = 8, recoveryId?: string, interruptionCause?: 'runtime_unknown'): void {
    this.tx(() => {
      const i = this.invocation(invocationId); const response = this.response(i.responseId);
      const contract = this.contract(i.id);
      if(!terminal.has(i.status) || recoveryId) {
        if(status==='succeeded')validateMemberContext(this,contract);
        if(contract.memberContext?.statementSourceId) {
          if(status==='succeeded' && i.status!=='cancel_requested'){
            this.visibility.validateInvocation(i.id);
            const invitation=this.visibility.primary(i.id);
            if(invitation.groupId) {
              const group=this.cooperation.groups(i.conversationId).find(g=>g.id===invitation.groupId);
              if(!group || group.state!=='collecting' || !group.contract || this.obligations.groupIssue(group) || group.sourceId!==invitation.id ||
                Date.parse(group.deadline)<=(this.options.clock?.() ?? Date.now())) throw new AppError(409,'发言邀请已结束。');
            }
            if(i.acceptance!=='accepted' || i.teardown!=='confirmed' || !content.trim())throw new AppError(409,'发言缺少确认的执行回执或正文。');
          } else content='本次发言未发布。';
        }
      }
      if (contract.roomRuleTurn?.kind === 'player') content = this.werewolf.result(i.id,status)!;
      // A free-form response to personal material may repeat it. Store private observations and
      // notes under their own revocable grants rather than copying them into shareable messages.
      if (contract.memberContext?.mode === 'private') content = status === 'succeeded'
        ? '成员已处理专属资料。' : '本次专属资料处理未完成。';
      if (recoveryId) {
        if (i.status !== 'interrupted' || !['service_restart', 'service_stop'].includes(i.interruptionCause ?? '') || i.recoveryState !== 'pending' || (i.cancelRevision ?? 0) !== 0) throw new AppError(409, '执行不允许修正终态，取消或既有结果不会被覆盖。', 'recovery_not_allowed');
        this.event(i.conversationId, 'recovery.previous_result', { invocationId, status: i.status, content: response.content, finishedAt: i.finishedAt, recoveryId });
      } else if (terminal.has(i.status)) {
        const sameOutput = response.carrierContentDigest ? response.carrierContentDigest === hash(content) : response.content === content;
        if (i.status === status && sameOutput) return;
        throw new AppError(409, 'Terminal replay conflicts with saved result.', 'terminal_conflict');
      }
      if (i.roomMember) this.roomMembers.assertCurrent(i.roomMember, i.conversationId, i.memberId);
      if (expectedRevision !== undefined && response.inputRevision !== expectedRevision) throw new AppError(409, 'Response inputs changed.', 'inputs_changed');
      if (i.status === 'cancel_requested') { status = i.teardown === 'confirmed' ? 'cancelled' : 'interrupted'; content = '用户已请求停止；实际退出证据单独记录。'; }
      const callers = new Set<string>();
      if (status === 'failed' && !contract.memberContext?.statementSourceId) for (const proof of this.rows<FailureProof>('cc_failure_proofs', 'WHERE response_id=?', [response.id])) {
        const source = this.get<SourceWork>('cc_sources', proof.sourceId); const caller = this.invocation(proof.callerInvocationId);
        const receipt = this.rows<Consumption>('cc_consumptions', 'WHERE source_id=? AND response_id=?', [source.id, response.id])[0];
        const delivery = receipt && this.get<Delivery>('cc_deliveries', receipt.deliveryId);
        if (proof.invocationId !== i.id || proof.responseId !== response.id || proof.identity !== 'strict' || source.conversationId !== i.conversationId || caller.conversationId !== i.conversationId || caller.memberId !== proof.callerMemberId || source.authorMemberId !== caller.memberId || source.parentInvocationId !== caller.id || !response.inputSourceIds.includes(source.id) || receipt?.memberId !== i.memberId || delivery?.responseId !== response.id || delivery?.status !== 'consumed') throw new AppError(409, 'Failure return proof is inconsistent.', 'failure_proof_conflict');
        if (!privateScope(this.contract(i.id).visibility) && source.kind !== 'a2a_failure' && !this.cooperation.isDurableGroupSource(source) && !this.obligations.isBoundSource(source.id) && !source.withdrawnAt && caller.memberId !== i.memberId && (!caller.roomMember || this.roomMembers.isCurrent(caller.roomMember))) callers.add(caller.memberId);
      }
      const rejectedItemReply=status==='succeeded' && !!contract.itemEvidenceField && this.obligations.rejectedItemReply(i,content);
      // A rejected direct answer can open the first commitment just before termination.
      // Preserve its actual task fence so the existing release path frees it for correction.
      const unfinishedOpening=status==='succeeded' && !recoveryId ? this.obligations.unfinishedOpening(i) : undefined;
      if(rejectedItemReply || unfinishedOpening)i.taskBindings=this.invocation(i.id).taskBindings;
      i.status = status; i.finishedAt = now(); if (status !== 'succeeded') i.error = content; else delete i.error;
      if (status === 'interrupted') { i.interruptionCause ??= (i.cancelRevision ?? 0) > 0 ? 'user_cancel' : interruptionCause ?? 'service_stop'; i.recoveryState = 'pending'; }
      if (recoveryId) { i.recoveryState = 'resolved'; i.resolutionId = recoveryId; }
      this.saveInvocation(i); this.settleSession(i);
      if(status==='succeeded' && this.obligations.hasPendingPublicText(i)) {
        // Late teardown, a superseded edition or cancellation must never publish an unverified body.
        // Keep the original replay identity without introducing the closing prose into room history.
        response.carrierContentDigest=hash(content);content=pendingPublicText;
      }
      if(unfinishedOpening) { response.carrierContentDigest=hash(content);content=unfinishedOpening; }
      if(rejectedItemReply) {
        response.carrierContentDigest=hash(content);content='成员的证据表待修正，可在原委托查看进度。';
      }
      response.status = status; response.content = content; response.finishedAt = i.finishedAt; this.put('cc_responses', response);
      if (recoveryId) {
        const message = this.rows<ConversationMessage>('cc_messages', 'WHERE response_id=?', [response.id])[0];
        if (!message) throw new AppError(409, '恢复结果缺少原回复记录。', 'recovery_message_missing');
        message.content = content; message.revision = (message.revision ?? 1) + 1; this.put('cc_messages', message); this.factors.recordMessage(message);
      } else this.addMessage({ conversationId: i.conversationId, author: 'member', memberId: i.memberId, responseId: response.id, content });
      if(contract.memberContext?.statementSourceId && status==='succeeded') {
        const message=this.db.prepare('SELECT id FROM cc_messages WHERE response_id=?').get(response.id)!;
        this.factors.publishStatement(contract.memberContext.statementSourceId,String(message.id));
      }
      const batch = this.get<DispatchBatch>('cc_batches', i.batchId); const source = this.get<SourceWork>('cc_sources', batch.sourceId);
      if (callers.size) this.addSource({ id: response.id, conversationId: i.conversationId, kind: 'a2a_failure', parentInvocationId: i.id, content: `成员 ${i.memberId} 的执行失败：${content}`, requestedTargets: [...callers], authorMemberId: i.memberId, depth: source.depth + 1 });
      if (status === 'succeeded' && !this.obligations.isBoundSource(source.id) && !source.projectReview && !source.projectRepair && !source.actionRef && !privateScope(this.contract(i.id).visibility)) {
        const handingOff = new Set(this.tasks.handoffs(i.conversationId).filter(h => h.executionRef?.invocationId === i.id && ['waiting', 'applied'].includes(h.state)).map(h => h.toMemberId));
        const mentioned = this.mentions(content, i.conversationId, true);
        // A writer can name the reviewer again while reporting a successful handoff.
        // The structured request already owns that delivery, even if the user later withdrew it.
        const dispatchedReviewers = source.projectWork && mentioned.length
          ? this.rows<SourceWork>('cc_sources', "WHERE conversation_id=? AND json_extract(value,'$.parentInvocationId')=? AND json_type(value,'$.projectReview')='object'", [i.conversationId, i.id])
              .flatMap(review => review.requestedTargets)
          : [];
        const mentions = mentioned.filter(m => m !== i.memberId && !handingOff.has(m) && !dispatchedReviewers.includes(m)).slice(0, 2);
        if (mentions.length && i.roomMember) this.event(i.conversationId, 'routing.text_suppressed', {invocationId, reason:'structured_requests_only'});
        else if (mentions.length && (batch.mode === 'parallel' || source.groupId)) this.event(i.conversationId, 'routing.text_suppressed', { invocationId, reason: 'parallel_batch' });
        else if (mentions.length && source.depth < maxDepth) this.addSource({ conversationId: i.conversationId, kind: 'mention', content, requestedTargets: mentions, parentInvocationId: i.id, authorMemberId: i.memberId, depth: source.depth + 1 });
      }
      if(i.roomMember && contract.memberContext?.mode==='private')this.factors.finishPreparation(source.id,i.roomMember,
        status==='succeeded' && i.acceptance==='accepted' && i.teardown==='confirmed' && !i.cancelRevision);
      if(contract.memberContext?.statementSourceId && !source.groupId && !source.withdrawnAt && i.roomMember){
        const caller=source.parentInvocationId ? this.invocation(source.parentInvocationId) : undefined;
        const callerCurrent=!caller || !!caller.roomMember && this.roomMembers.isCurrent(caller.roomMember);
        if(callerCurrent && status==='failed' && i.teardown==='confirmed' && !i.cancelRevision && this.factors.mayRetry(source.id,i.roomMember)){
          this.addSource({conversationId:i.conversationId,kind:source.kind,content:source.content,publicStatement:true,
            retryStatement:source.id,requestedTargets:[i.memberId],parentInvocationId:source.parentInvocationId,
            authorMemberId:source.authorMemberId,visibility:source.visibility,depth:source.depth});
        }else if(callerCurrent && caller && (status==='succeeded' || status==='failed')){
          const restricted=privateScope(source.visibility);
          const callback=this.addSource({conversationId:i.conversationId,kind:'job_result',requestedTargets:[caller.memberId],
            parentInvocationId:i.id,authorMemberId:i.memberId,visibility:restricted?this.visibility.audience(i.conversationId,[caller.memberId]):undefined,depth:source.depth+1,
            content:status==='succeeded'?'受邀成员已发表以下原文。请据此继续原委托。\n'+content:'本次邀请未能发布发言。请核对资料授权和执行状态。'});
          const original=this.visibility.primary(caller.id);
          if(restricted && status==='failed'){
            const wait=this.obligations.statementContinuation(caller.id,source.id);
            if(wait)this.obligations.settleStatementWait(wait);
          }
          if(restricted && status==='succeeded' && original.kind==='user' && !original.visibility && !original.publicStatement)
            this.db.prepare('INSERT INTO cc_statement_returns(callback,inviter) VALUES(?,?)').run(callback.id,caller.id);
        }
      }
      if(contract.memberContext?.statementReturn && i.teardown==='confirmed'){
        const binding=this.factors.statementReturn(source.id);
        if(binding && !binding.continuation){
          const inviter=this.invocation(String(binding.inviter)),original=this.visibility.primary(inviter.id);
          const writer=this.visibility.primary(source.parentInvocationId!);
          const wait=this.obligations.statementContinuation(inviter.id,writer.id);
          const frozen=this.contract(inviter.id);
          if(binding.requested && status==='succeeded' && i.acceptance==='accepted' && wait!==false &&
            inviter.roomMember?.id===i.roomMember?.id && !original.withdrawnAt && frozen.sourceRevision===original.revision &&
            frozen.sourceDigest===hash(original.content) && inviter.status==='succeeded' && !inviter.cancelRevision){
            // The public successor has only the original public parent. No private
            // identifiers, tool arguments, observations or reply bodies enter it.
            const next=this.addSource({conversationId:i.conversationId,kind:'job_result',requestedTargets:[i.memberId],
              parentInvocationId:inviter.id,authorMemberId:i.memberId,depth:original.depth+1,coordinationOriginSourceId:original.id,
              ...(original.projectWork && {projectWork:true,projectGrantRevision:original.projectGrantRevision,...(original.projectAccessMode && {projectAccessMode:original.projectAccessMode})}),
              content:'继续原来的公开委托。仅根据本轮公开材料处理并汇报。\n'+original.content});
            this.db.prepare('UPDATE cc_statement_returns SET continuation=? WHERE callback=?').run(next.id,source.id);
            if(wait)this.obligations.settleStatementWait(wait,next);
          }else if(wait)this.obligations.settleStatementWait(wait);
        }
      }
      this.cooperation.observeGroupFinish(source,i);
      this.obligations.onFinish(i);
      if (!recoveryId) this.projectRevisions.onFinished(i,source);
      this.tasks.onInvocationChanged(i);
      this.event(i.conversationId, `invocation.${status}`, { invocationId, responseId: response.id, failureTargets: [...callers] });
    });
  }
  cancel(invocationId: string): void {
    this.tx(() => {
      const i = this.invocation(invocationId);
      // A service interruption is a stored terminal presentation, but a recovery decision
      // may still be in flight. Explicit cancellation must fence that pending decision.
      if (i.status === 'interrupted' && i.recoveryState === 'pending') {
        if (i.interruptionCause === 'user_cancel') return;
        i.cancelRevision = (i.cancelRevision ?? 0) + 1; i.interruptionCause = 'user_cancel'; this.saveInvocation(i);
        this.event(i.conversationId, 'invocation.cancel_requested', { invocationId, interruptedRecovery: true }); return;
      }
      if (terminal.has(i.status) || i.status === 'cancel_requested') return;
      i.status = 'cancel_requested'; i.cancelRevision = (i.cancelRevision ?? 0) + 1; i.interruptionCause = 'user_cancel';
      if (!i.dispatchStarted && !i.executionClose) i.teardown = 'confirmed'; this.saveInvocation(i);
      const r = this.response(i.responseId); r.status = i.status; this.put('cc_responses', r);
      this.event(i.conversationId, 'invocation.cancel_requested', { invocationId });
      // A prepared invocation may already own identity/preparation children. Its bound
      // close coordinator must observe those exits before presenting a terminal cancel.
      if (!i.dispatchStarted && !i.executionClose) this.finish(i.id, 'cancelled', '用户取消了尚未开始的执行。');
    });
  }
  recover(): void {
    this.tx(() => {
      for (const i of this.unfinishedInvocations()) {
        // A persisted close domain can already own identity or preparation children,
        // even before the model dispatch boundary. Only an untouched prepared
        // invocation can start after restart; keep the original domain for inspection.
        if (i.status === 'prepared' && !i.dispatchStarted && !i.executionClose) continue;
        i.interruptionCause = (i.cancelRevision ?? 0) > 0 ? 'user_cancel' : 'service_restart'; this.saveInvocation(i);
        this.finish(i.id, i.status === 'cancel_requested' && i.teardown === 'confirmed' ? 'cancelled' : 'interrupted', '服务重启，原执行结果待核查；不会自动重发。');
      }
    });
  }
  private checkRecoveryVersion(invocationId: string, input: RecoveryRequest): CollaborationInvocation {
    const i = this.invocation(invocationId); const r = this.response(i.responseId);
    if ((i.invocationRevision ?? 1) !== input.expectedInvocationRevision || (i.cancelRevision ?? 0) !== input.expectedCancelRevision || r.inputRevision !== input.expectedInputRevision) throw new AppError(409, '执行状态已变化，请刷新后重新核查。', 'recovery_version_conflict');
    return i;
  }
  recoveryReplay(invocationId: string, input: RecoveryRequest): { check: RecoveryCheck; invocation: CollaborationInvocation; replayed: boolean } | undefined {
    checkText(input.requestId, 'requestId', 200);
    const row = this.db.prepare('SELECT digest,result FROM cc_commands WHERE request_id=?').get(`reconcile:${invocationId}:${input.requestId}`) as { digest: string; result: string } | undefined;
    if (row) { if (row.digest !== hash(input)) throw new AppError(409, '核查请求标识对应不同参数。', 'idempotency_conflict'); return { ...JSON.parse(row.result), replayed: true }; }
    this.checkRecoveryVersion(invocationId, input); return undefined;
  }
  resolveRecovery(invocationId: string, input: RecoveryRequest, observation: RuntimeInspection): { check: RecoveryCheck; invocation: CollaborationInvocation; replayed: boolean } {
    return this.tx(() => {
      const result = this.command(`reconcile:${invocationId}:${input.requestId}`, input, () => {
        let i = this.checkRecoveryVersion(invocationId, input);
        if (observation.invocationId !== i.id || observation.carrier !== i.member.carrier || (i.nativeSessionId && observation.nativeSessionId && i.nativeSessionId !== observation.nativeSessionId) || (i.nativeTurnId && observation.nativeTurnId && i.nativeTurnId !== observation.nativeTurnId)) throw new AppError(409, '核查证据不属于此准确执行。', 'recovery_identity_conflict');
        if ((observation.result || observation.teardown === 'confirmed') && ((i.nativeSessionId && observation.nativeSessionId !== i.nativeSessionId) || (i.nativeTurnId && observation.nativeTurnId !== i.nativeTurnId))) throw new AppError(409, '终态核查缺少原执行的准确原生身份。', 'recovery_identity_conflict');
        const check: RecoveryCheck = { id: id(), invocationId, requestId: input.requestId, expectedInvocationRevision: input.expectedInvocationRevision, expectedCancelRevision: input.expectedCancelRevision, expectedInputRevision: input.expectedInputRevision, resolution: 'unresolved', reason: observation.reason, observation, createdAt: now() };
        const durableClose=this.contract(i.id).executionClosePolicy==='drain-v1';
        // Native exit inspection is a local observation, never authority to release host work.
        const persistedClosed = durableClose ? this.executionCloses.isReleased(i.id) : i.teardown === 'confirmed';
        const confirmedClosed = persistedClosed || (!durableClose && observation.teardown === 'confirmed' && observation.state === 'settled');
        if(durableClose && !persistedClosed)check.reason='局部执行退出不能替代完整收尾回执；仍保留保护占用，不自动重发。';
        if (terminal.has(i.status) && i.status !== 'interrupted' && persistedClosed) {
          check.resolution = 'already_settled'; check.reason = '执行已有终态；核查不覆盖既有结果。';
        } else if (observation.state === 'running') {
          check.resolution = 'running'; check.reason = '同一服务进程仍在观察此调用；接受状态独立记录，不启动第二次调用。';
        } else if (confirmedClosed) {
          if (observation.teardown === 'confirmed' && observation.state === 'settled') {
            for (const event of observation.evidence.filter(e => ['session', 'accepted', 'not_accepted', 'process_exit', 'transport_settled'].includes(e.kind))) this.recordEvidence(i.id, event);
            i = this.invocation(i.id);
            // A normalized inspection from the server adapter is evidence; the HTTP body never supplies it.
            if(!durableClose||persistedClosed)i.teardown = 'confirmed'; if (observation.acceptance !== 'unknown' && i.acceptance !== 'accepted') i.acceptance = observation.acceptance;
            this.saveInvocation(i);
          }
          if (!terminal.has(i.status) && observation.state === 'settled' && observation.teardown === 'confirmed') {
            if (observation.result) {
              this.finish(i.id, observation.result.status, observation.result.content, input.expectedInputRevision);
              check.resolution = 'resolved'; check.reason = '已按原调用的准确结果与退出证据收敛；取消规则继续生效。';
            } else {
              i.interruptionCause = (i.cancelRevision ?? 0) > 0 ? 'user_cancel' : 'runtime_unknown'; this.saveInvocation(i);
              this.finish(i.id, (i.cancelRevision ?? 0) > 0 ? 'cancelled' : 'interrupted', '承载退出已确认，但未取得准确结果；不会自动重发。', input.expectedInputRevision);
              check.resolution = 'closed_result_unknown'; check.reason = '准确执行已退出，结果仍待核查，不自动重发。';
            }
          } else if (terminal.has(i.status) && i.status !== 'interrupted') {
            if (i.teardown === 'confirmed' && i.acceptance === 'accepted') this.cooperation.observeTerminalEvidence(i);
            check.resolution = 'already_settled'; check.reason = '已补齐准确退出证据，保留原有终态。';
          } else if (i.status === 'interrupted' && i.recoveryState === 'pending' && ['service_restart', 'service_stop'].includes(i.interruptionCause ?? '') && (i.cancelRevision ?? 0) === 0 && observation.result && observation.state === 'settled' && observation.teardown === 'confirmed') {
            this.finishTransition(i.id, observation.result.status, observation.result.content, input.expectedInputRevision, 8, check.id);
            check.resolution = 'resolved'; check.reason = '已按准确终态和退出证据收敛；原中断记录保留在审计中。';
          } else {
            check.resolution = 'closed_result_unknown';
            check.reason = (i.cancelRevision ?? 0) > 0 ? '退出已确认；用户取消不被迟到结果覆盖，也不自动重发。' : '退出已确认；结果或历史中断原因仍不充分，不伪造成功或重新派发。';
          }
        }
        // A normalized adapter observation may confirm teardown without separate raw events.
        this.tasks.onInvocationChanged(this.invocation(i.id));
        this.db.prepare('INSERT INTO cc_recovery_checks VALUES(?,?,?)').run(check.id, i.id, JSON.stringify(check));
        this.event(i.conversationId, 'invocation.reconciled', { invocationId: i.id, checkId: check.id, resolution: check.resolution, reason: check.reason });
        return { check, invocation: this.invocation(i.id) };
      }); return { ...result.result, replayed: result.replayed };
    });
  }
  recheckDelivery(deliveryId: string, input: { requestId: string; expectedDeliveryRevision: number; expectedSourceRevision: number }): { check: HoldRecheck; delivery: Delivery; replayed: boolean } {
    return this.tx(() => {
      const result = this.command(`hold-recheck:${deliveryId}:${input.requestId}`, input, () => {
        const d = this.get<Delivery>('cc_deliveries', deliveryId); const source = this.get<SourceWork>('cc_sources', d.sourceId);
        if (d.revision !== input.expectedDeliveryRevision || source.revision !== input.expectedSourceRevision) throw new AppError(409, '来源或投递已变化，请刷新后重新核查。', 'delivery_version_conflict');
        if (d.status !== 'held') throw new AppError(409, '仅阻塞中的投递需要重验。', 'delivery_not_held');
        const conversation = this.get<Conversation>('cc_conversations', source.conversationId); const member = this.get<Member>('cc_members', d.memberId);
        const taskHold = this.visibility.admissionReason(source) ?? this.obligations.admissionReason(source) ?? this.actions.admissionReason(source) ?? this.tasks.admissionReason(source) ?? this.artifacts.admissionReason(source);
        if (d.handoffId && this.cooperation.handoffs().some(h => h.id === d.handoffId && h.state !== 'not_accepted')) throw new AppError(409, '此投递须核查原追加，不可恢复为新执行。');
        if (source.withdrawnAt) throw new AppError(409, '来源已撤回。');
        let accountHold: string | undefined; try { this.workbench.resolveMember(member); } catch { accountHold = '成员账户或默认模型不可用，请先修正配置。'; }
        if ((source.projectWork || source.projectReview) && !accountHold) {
          try { if (source.projectReview) this.projectReviews.requireGrant(conversation.id,d.memberId,source.projectReview.grantRevision);
            else this.verifyProjectWork(source, d.memberId, conversation.workspaceGrant); }
          catch (error) { if (!(error instanceof AppError)) throw error; accountHold = error.message; }
        }
        const available = member.enabled && conversation.memberIds.includes(d.memberId) && !taskHold && !accountHold;
        if (available) { d.status = 'pending'; delete d.holdReason; } else d.holdReason = taskHold || accountHold || '成员未启用或不再属于该会话，仍保留原目标。';
        d.revision++; this.saveDelivery(d);
        const check: HoldRecheck = { id: id(), requestId: input.requestId, sourceId: source.id, deliveryId: d.id, memberId: d.memberId, expectedDeliveryRevision: input.expectedDeliveryRevision, expectedSourceRevision: input.expectedSourceRevision, outcome: available ? 'pending' : 'held', reason: available ? '已恢复原投递待调度；是否启动仍由原来源组及占用规则决定。' : d.holdReason!, createdAt: now() };
        this.db.prepare('INSERT INTO cc_hold_rechecks VALUES(?,?,?)').run(check.id, d.id, JSON.stringify(check)); this.event(source.conversationId, 'delivery.rechecked', { deliveryId: d.id, checkId: check.id, outcome: check.outcome, reason: check.reason });
        return { check, delivery: d };
      }); return { ...result.result, replayed: result.replayed };
    });
  }
  private legacyPrompt(invocationId: string): string {
    const i = this.invocation(invocationId); const detail = this.detail(i.conversationId); const batch = detail.batches.find(b => b.id === i.batchId)!; const source = detail.sources.find(s => s.id === batch.sourceId)!;
    const consumed = new Set(detail.consumptions.filter(c => c.memberId === i.memberId).map(c => c.sourceId));
    const contract = this.contract(invocationId);
    const history = (contract.historySnapshot ?? []).slice(-40).map(m => `${m.author === 'user' ? '用户' : m.memberId ?? '系统'}: ${m.content}`).join('\n\n');
    const members = contract.roster.map(m => `${m.id} (${m.name})`).join(', ');
    return `${i.member.instructions}\n\n你在一个持续协作会话中。本次成员ID: ${i.memberId}；本次批次模式: ${batch.mode}。可协作成员: ${members}。\n需要交接时调用 collaboration_request，参数 targets 为1–2个其他成员ID，content 为完整任务。工具成功仅表示请求已排队，不表示任务已完成。不要重复发起同一工作。普通完成不自动回唤请求者，若需继续协作必须明确调用工具。不要把仅提及成员当作工具成功。\n以下历史只作背景，本次待执行输入在最后。平台采用新原生会话并注入最近40条相关历史。\n<history>\n${history}\n</history>\n<current-input source="${source.id}" kind="${source.kind}">\n${source.content}\n</current-input>`;
  }
  consumeInputs(invocationId: string, sources: SourceWork[], kind: Consumption['kind'], handoffId?: string): void {
    this.tx(() => {
      const i = this.invocation(invocationId), r = this.response(i.responseId);
      if (!['prepared', 'running'].includes(i.status) || (i.cancelRevision ?? 0) !== 0 || !['cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(this.contract(i.id).toolPolicyVersion ?? '')) throw new AppError(409, '此准确执行不能接收新来源。');
      this.artifacts.target(i.conversationId, i.memberId);
      const additions = sources.map(snapshot => {
        const s = this.get<SourceWork>('cc_sources', snapshot.id), d = this.rows<Delivery>('cc_deliveries', 'WHERE source_id=? AND member_id=?', [s.id, i.memberId])[0];
        if (s.conversationId !== i.conversationId || s.revision !== snapshot.revision || hash(s.content) !== hash(snapshot.content) || s.withdrawnAt || !d || d.roomMember?.id !== i.roomMember?.id || r.inputSourceIds.includes(s.id) || (kind === 'append' ? d.status !== 'held' || d.handoffId !== handoffId : !this.cooperation.canConsume(i, s))) throw new AppError(409, '完整输入归并的准确来源或投递已变化。', 'inputs_changed');
        return { s, d };
      });
      if (!additions.length) return;
      r.inputRevision++;
      for (const { s, d } of additions) {
        const consumption: Consumption = { id: id(), sourceId: s.id, deliveryId: d.id, memberId: i.memberId, responseId: r.id, kind, sourceRevision: s.revision, sourceDigest: hash(s.content), createdAt: now() };
        this.db.prepare('INSERT INTO cc_consumptions VALUES(?,?,?,?,?)').run(consumption.id, s.id, d.id, r.id, JSON.stringify(consumption));
        if ((s.kind === 'a2a' || s.kind === 'mention') && s.authorMemberId && s.parentInvocationId) {
          const caller = this.invocation(s.parentInvocationId);
          if (caller.memberId !== s.authorMemberId || caller.conversationId !== i.conversationId) throw new AppError(409, '来源 caller 关联不一致。');
          const proof: FailureProof = { sourceId: s.id, responseId: r.id, invocationId: i.id, callerMemberId: caller.memberId, callerInvocationId: caller.id, identity: 'strict' };
          this.db.prepare('INSERT INTO cc_failure_proofs VALUES(?,?,?)').run(s.id, r.id, JSON.stringify(proof));
        }
        r.inputSourceIds.push(s.id); d.status = 'consumed'; d.responseId = r.id; d.revision++; delete d.holdReason; this.saveDelivery(d);
        const exposure: InputExposure = { id: id(), conversationId: i.conversationId, invocationId: i.id, responseId: r.id, sourceId: s.id, sourceRevision: s.revision, sourceDigest: hash(s.content), content: s.content, kind, inputRevision: r.inputRevision, createdAt: now() };
        this.artifacts.save('cc_input_exposures', exposure, 'input.source_consumed'); this.cooperation.changed(i.conversationId);
      }
      this.put('cc_responses', r); this.tasks.onInputsChanged(i);
    });
  }
  prepareInput(invocationId: string): { manifest: InputManifest; prompt: string } {
    return this.tx(() => {
      const i = this.invocation(invocationId); const c = this.contract(invocationId); this.validateContract(c); this.visibility.validateInvocation(invocationId); this.actions.validateInvocation(invocationId); this.memory.validateInvocation(invocationId);
      validateMemberContext(this, c);
      const existing = this.input(invocationId);
      if (existing) {
        const response = this.response(i.responseId); const batch = this.get<DispatchBatch>('cc_batches', i.batchId); const source = this.get<SourceWork>('cc_sources', batch.sourceId);
        if (existing.manifest.inputRevision !== response.inputRevision || existing.manifest.sourceRevision !== source.revision || hash(source.content) !== c.sourceDigest || existing.manifest.contractId !== c.id) throw new AppError(409, '冻结输入的来源或版本已变化，禁止继续发送。', 'inputs_changed');
        return existing;
      }
      if (i.dispatchStarted || terminal.has(i.status)) throw new AppError(409, '历史执行没有捕获输入，不能事后重建为当时事实。', 'input_not_captured');
      const batch = this.get<DispatchBatch>('cc_batches', i.batchId); const source = this.get<SourceWork>('cc_sources', batch.sourceId);
      if (source.revision !== c.sourceRevision || hash(source.content) !== c.sourceDigest) throw new AppError(409, '来源已变化，不能使用旧执行的输入。', 'inputs_changed');
      const response = this.response(i.responseId); const legacy = c.contextPolicyVersion === 'legacy-history-40-v1';
      const build = (additionalSources: SourceWork[]) => assembleContext({ invocation: i, progressPolicy:c.progressPolicy, verificationPolicy:c.verificationPolicy, actionCustodyPolicy:c.actionCustodyPolicy, reportContinuationPolicy:c.reportContinuationPolicy, toolGuidancePolicy:c.toolGuidancePolicy, toolPolicyVersion:c.toolPolicyVersion, mayProposeProject:c.mayProposeProject, projectPreview:c.projectPreview, workspaceGrant:c.workspaceGrant, responsibilityGuard:c.responsibilityGuard, memberContext: c.memberContext, roomRuleTurn:c.roomRuleTurn, externalScope:c.externalScope, coordinationPolicy:c.coordinationPolicy, collectionOwnerPolicy:c.collectionOwnerPolicy, followupPolicy:c.followupPolicy,reportOutcomeReviewPolicy:c.reportOutcomeReviewPolicy,responsibilityReferencePolicy:c.responsibilityReferencePolicy,waitPresentationPolicy:c.waitPresentationPolicy,reportAcceptancePolicy:c.reportAcceptancePolicy,deliveryEvidencePolicy:c.deliveryEvidencePolicy, finalTextPolicy:c.finalTextPolicy, itemEvidenceField:c.itemEvidenceField, itemNames:c.itemNames, packageReplyReceipt:c.packageReplyReceipt, obligationPolicy:c.obligationPolicy, continuationPolicy:c.continuationPolicy, handoffPolicy:c.handoffPolicy, webResearch:c.webResearch,projectBrowser:c.projectBrowser,gitDelivery:c.gitDelivery,projectWork: c.projectWork, mayRunProjectNpmTest:c.mayRunProjectNpmTest, projectNpmChecks:c.projectNpmChecks, mayExportProjectFile:c.mayExportProjectFile, mayRequestProjectReview:c.mayRequestProjectReview, reviewOrigin: c.projectReview && this.projectReviews.originalRequest(i.conversationId,c.projectReview), crossPolicy: c.toolPolicyVersion === 'cross-action-v1', memorySnapshot: c.memorySnapshot, visibility: c.visibility, taskSnapshot: c.taskSnapshot, taskPolicy: ['bounded-public-context-tasks-v2', 'bounded-public-context-artifacts-v3', 'bounded-public-context-cooperation-v4', 'bounded-visible-context-v5'].includes(c.contextPolicyVersion), artifactPolicy: ['managed-artifacts-v1', 'cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(c.toolPolicyVersion), cooperationPolicy: ['cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(c.toolPolicyVersion ?? ''), additionalSources, additionalCallers: additionalSources.filter(s => s.parentInvocationId).map(s => this.invocation(s.parentInvocationId!)), reviewSnapshot: c.reviewSnapshot, source: { ...source, content: this.obligations.verificationInput(invocationId, this.factors.preparationContent(source) ?? this.visibility.sourceContent(source)) }, batch: { ...batch, historyCutoff: c.historyCutoff }, roster: c.roster,
        history: (c.historySnapshot ?? []).map(m => ({ ...m, sequence: m.sequence! })), historySourceSnapshots: c.historySourceSnapshots,
        ...(source.parentInvocationId ? { caller: this.invocation(source.parentInvocationId) } : {}) });
      let assembly = legacy ? undefined : build([]);
      const additional: SourceWork[] = [];
      if (['cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(c.toolPolicyVersion ?? '')) {
        const completeMessages = new Set(assembly!.items.filter(item => item.kind === 'background' && item.complete && item.representation === 'full').map(item => item.reference));
        for (const s of this.cooperation.sources(i.conversationId)) {
          const full = c.historySnapshot?.some(message => message.sourceId === s.id && message.content === s.content && completeMessages.has(`message:${message.id}`));
          if (!full || additional.length >= 8 || s.id === source.id || !this.cooperation.canConsume(i, s)) continue;
          // An unresolved earlier source is a barrier even for optional full-input coverage.
          if (this.cooperation.sources(i.conversationId).some(x => x.bindingState === 'unresolved' && !x.withdrawnAt && compareSources(x, s) < 0)) continue;
          try { const expanded = build([...additional, s]); additional.push(s); assembly = expanded; } catch (error) { if (!(error instanceof AppError) || error.code !== 'context_budget_exceeded') throw error; }
        }
        this.consumeInputs(i.id, additional, 'prompt'); response.inputRevision = this.response(i.responseId).inputRevision;
      }
      const prompt = assembly?.prompt ?? this.legacyPrompt(invocationId);
      const renderDigest = createHash('sha256').update(prompt).digest('hex');
      const payloadRef = id();
      const images = this.workbench.imageReferences(i.conversationId, source.attachmentIds);
      const manifest: InputManifest = { id: id(), invocationId, ...(images.length ? { images } : {}), responseId: response.id, inputRevision: response.inputRevision, sourceRevision: source.revision, contractId: c.id, historyCutoff: c.historyCutoff, items: assembly?.items ?? [{ kind: 'request', reference: `source:${source.id}@${source.revision}`, representation: 'full', characters: source.content.length, complete: true }], budget: assembly?.budget ?? { maxEstimatedTokens: Buffer.byteLength(prompt), usedEstimatedTokens: Buffer.byteLength(prompt), method: 'legacy-unbounded-utf8-bytes' }, payloadRef, renderVersion: assembly?.renderVersion ?? 'legacy-history-40-v1', renderDigest, digestStage: 'platform_prompt', assemblyState: 'prepared', createdAt: now(), ...(assembly?.caller ? { caller: assembly.caller } : {}) };
      this.db.prepare('INSERT INTO cc_payloads VALUES(?,?,?)').run(payloadRef, prompt, renderDigest);
      this.db.prepare('INSERT INTO cc_manifests VALUES(?,?,?)').run(manifest.id, invocationId, JSON.stringify(manifest));
      this.event(i.conversationId, 'input.prepared', { invocationId, manifestId: manifest.id, renderDigest, providerAcceptance: false });
      return { manifest, prompt };
    });
  }
  input(invocationId: string): { manifest: InputManifest; prompt: string } | undefined {
    this.invocation(invocationId);
    const manifest = this.rows<InputManifest>('cc_manifests', 'WHERE invocation_id=?', [invocationId])[0]; if (!manifest) return undefined;
    const payload = this.db.prepare('SELECT prompt,digest FROM cc_payloads WHERE id=?').get(manifest.payloadRef) as { prompt: string; digest: string } | undefined;
    if (!payload || payload.digest !== manifest.renderDigest || createHash('sha256').update(payload.prompt).digest('hex') !== manifest.renderDigest) throw new AppError(409, '保存的输入快照不完整或校验失败，禁止发送。', 'input_digest_conflict');
    return { manifest, prompt: payload.prompt };
  }
  runtimeImages(invocationId: string, manifest: InputManifest) {
    const source = this.visibility.primary(invocationId);
    const refs = this.workbench.imageReferences(source.conversationId, source.attachmentIds);
    if (manifest.invocationId !== invocationId || JSON.stringify(refs) !== JSON.stringify(manifest.images ?? [])) {
      throw new AppError(409, '截图与本轮冻结输入不一致，请重新发送。');
    }
    if (!refs.length) return undefined;
    const i = this.invocation(invocationId);
    this.visibility.validateInvocation(invocationId);
    const visible = this.visibility.readable(i.conversationId, i.memberId, scopeKey(this.contract(i.id).visibility));
    const message = visible.find(m => m.sourceId === source.id && m.author === 'user');
    if (!message || refs.some(r => !message.attachmentIds?.includes(r.attachmentId))) throw new AppError(403, '当前执行无法读取这条消息的图片。');
    return refs.map(ref => ({
      ...ref, base64: this.workbench.imageBytes(this.workbench.attachment(ref.attachmentId)).toString('base64'),
    }));
  }
  prompt(invocationId: string): string { this.obligations.validateVerificationInput(invocationId); return (this.input(invocationId) ?? this.prepareInput(invocationId)).prompt; }
}
