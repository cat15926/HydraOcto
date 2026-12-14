import {exceptionFailure, failureEvent, isFailureEvent, latestFailureMessage, observedFailure} from './execution-failure.js';
import {randomUUID} from 'node:crypto';
import {ExecutionCloseCoordinator} from './execution-close-coordinator.js';
import { streamRedactor } from './stream-redaction.js';
import { validateMemberContext, memberContextTool, memberContextToolAllowed, runtimeMemberContextMode, requiresFreshMemberContext } from './member-context.js';
import { ciTargets } from './obligation-ci.js';
import type { ProjectBrowser } from './project-browser.js';
import type { ProjectPreviews } from './project-preview.js';
import type { githubApi } from './project-github.js';
import { ProjectPullMonitor } from './project-pulls.js';
import { researchPublicWeb } from './project-research.js';
import { GitFileChanges, deliverGit } from './project-git.js';
import { runEnvironmentCheck } from './project-environment-check.js';
import { RuntimeOutcomeUnknown } from './runtime-common.js';
import { redactRuntimeImages } from './runtime-images.js';
import type { AppendDispatcher, AppendObservation, InputHandoff, NativeSessionIdentity, CollaborationInvocation, CollaborationRuntime, RuntimeEvent, RecoveryRequest, RuntimeInspection } from '../../shared/collaboration.js';
import { verifyWorkspace } from './workbench.js';
import { AppError } from '../store.js';
import { CollaborationStore } from './store.js';

const maxAccountExecutions=4;
const maxRoomAccountExecutions=3;

/** Provider work happens outside SQLite; the exact persisted invocation is always retained. */
export class CollaborationEngine {
  private started = false;
  private stopping = false;
  private draining = false;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribeCancellation?: () => void;
  private executions = new Map<string, { controller: AbortController; done: Promise<void>; accountId:string; conversationId:string }>();
  private closeCoordinators=new Map<string,ExecutionCloseCoordinator>();
  private appenders = new Map<string, AppendDispatcher>();
  private appending = new Map<string, Promise<void>>();
  readonly pulls:ProjectPullMonitor;
  constructor(readonly store: CollaborationStore, readonly runtime: CollaborationRuntime, readonly options: { workspace: string; maxDepth?: number; previews?:ProjectPreviews; browser?:ProjectBrowser; projectGitHub?: typeof githubApi }) {
    this.pulls=new ProjectPullMonitor(store,options.projectGitHub);
  }
  start(): void {
    if (this.started) return;
    this.store.recover(); this.store.projectExports.recover(); this.store.artifacts.recover(); this.store.interactions.sweep(); this.store.cooperation.recover(); this.started = true; this.stopping = false;
    this.unsubscribeCancellation = this.store.subscribeCancellation(ids => {
      // The domain already committed cancellation. Do not mutate Store or admit work here.
      for (const id of ids) this.executions.get(id)?.controller.abort(new Error('Persisted cancellation'));
    });
    this.timer = setInterval(() => this.kick(), 500); this.timer.unref(); this.kick();
  }
  kick(): void {
    if (!this.started || this.stopping || this.draining) return;
    this.draining = true;
    try {
      this.pulls.tick();
      this.store.cross.sweep(); this.store.actions.reconcile();
      for (const item of this.store.invocations().filter(i => i.status === 'cancel_requested')) this.executions.get(item.id)?.controller.abort(new Error('Persisted cancellation'));
      this.store.artifacts.processJobs(); this.store.interactions.sweep(); this.store.cooperation.groupTick();
      const handoff = this.store.cooperation.prepareAppend(new Set(this.appenders.keys()));
      if (handoff) this.append(handoff);
      // Recover the durable human stop intent even if HTTP disconnected before aborting the adapter.
      for (const id of this.store.tasks.pendingStops()) this.cancel(id);
      for (const invocation of this.store.invocations().filter(i => i.status === 'prepared' && !i.dispatchStarted && !i.blockedReason)) this.launch(invocation);
      // A scan admits one source group. Independent groups may run simultaneously.
      for (let count = 0; count < 100 && this.executions.size < 64; count++) {
        const admitted = this.store.admitNext(); if (!admitted) break;
        for (const invocation of admitted.invocations) this.launch(invocation);
      }
    } catch { /* Lease/storage loss does not authorize resending; durable state remains recoverable. */ }
    finally { this.draining = false; }
  }
  private launch(invocation: CollaborationInvocation): void {
    if (this.executions.has(invocation.id)) return;
    // Admission already froze the resolved account on this member snapshot. Keep the exact prepared
    // invocation while it waits, including across restarts; a cancel request alone releases no slot.
    const accountId=invocation.member.accountId;
    const accountRuns=[...this.executions.values()].filter(run=>run.accountId===accountId);
    if (accountRuns.length>=maxAccountExecutions || accountRuns.filter(run=>run.conversationId===invocation.conversationId).length>=maxRoomAccountExecutions) return;
    if (!this.store.cooperation.canLaunch(invocation) || !this.store.projectWriterReady(invocation)) return;
    const controller = new AbortController();
    // Register before running async provider/callbacks, including synchronous fake runtimes.
    const done = Promise.resolve().then(() => this.execute(invocation, controller)).finally(() => { this.appenders.delete(invocation.id); this.executions.delete(invocation.id); this.kick(); });
    this.executions.set(invocation.id, { controller, done, accountId, conversationId:invocation.conversationId });
  }
  private sanitize(value: string, accountId?: string): string {
    let result = redactRuntimeImages(value);
    for (const account of this.store.accounts()) {
      if (accountId && account.id !== accountId) continue;
      const secret = account.apiKeyEnv && process.env[account.apiKeyEnv];
      if (secret) result = result.split(secret).join('[redacted]');
    }
    return result;
  }
  private async execute(invocation: CollaborationInvocation, controller: AbortController): Promise<void> {
    let snapshotSecret = '';
    let closing:ExecutionCloseCoordinator|undefined;
    let runtimeEntered=false;
    let preflightSettled=true;
    const redact = (text: string) => this.sanitize(snapshotSecret ? text.split(snapshotSecret).join('[redacted]') : text);
    try {
      this.store.prepareInput(invocation.id);
      const frozen = this.store.contract(invocation.id);
      if(frozen.executionClosePolicy==='drain-v1'){closing=new ExecutionCloseCoordinator(this.store,invocation.id,frozen,controller);this.closeCoordinators.set(invocation.id,closing);}
      if (frozen.workspaceGrant) verifyWorkspace(frozen.workspaceGrant);
      let identity: NativeSessionIdentity;
      try { preflightSettled=false; identity = frozen.roomRuleTurn?.kind === 'player' || requiresFreshMemberContext(frozen.memberContext) ? {supported:false, reason:'本轮按成员资料权限重建独立输入。'} : frozen.projectReview ? {supported:false, reason:'项目评审使用一次性工作目录。'} : frozen.projectWork && !frozen.projectContinuity ? { supported:false, reason:'原执行保留一次性项目环境。' } : frozen.adapterCapabilityVersion === 'native-continuity-v1' && this.runtime.sessionIdentity
        ? await this.runtime.sessionIdentity({ member: frozen.memberSnapshot, account: frozen.accountMetadataSnapshot, cwd: frozen.workspaceScope || this.options.workspace, projectWork:frozen.projectWork, projectContinuity:frozen.projectContinuity, workspaceGrant:frozen.workspaceGrant, signal:controller.signal, executionLifecycle:closing?.lifecycle })
        : { supported: false, reason: '承载未提供原生会话身份探测，保留新建行为。' }; preflightSettled=true; }
      catch (error) {
        const current = this.store.invocation(invocation.id);
        if (!closing && !controller.signal.aborted && current.status === 'prepared' && !current.dispatchStarted && ['cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(frozen.toolPolicyVersion ?? '')) { this.store.cooperation.defer(current); return; }
        throw error;
      }
      controller.signal.throwIfAborted();
      if(closing?.lifecycle.snapshot().resources.some(resource=>resource.kind!=='tool'&&resource.local!=='settled'))throw new RuntimeOutcomeUnknown('身份准备子进程尚未结清，不能启动成员执行。');
      this.store.prepareSession(invocation.id, identity);
      const i = this.store.startInvocation(invocation.id);
      this.store.cooperation.launched(i);
      const account = this.store.accountFor(i.id);
      snapshotSecret = (account.apiKeyEnv && process.env[account.apiKeyEnv]) || '';
      if(frozen.executionClosePolicy==='drain-v1'&&this.runtime.executionClosePolicy!=='drain-v1')throw new Error('当前适配器未声明安全收尾协议，本次执行未启动。');
      const runReview=this.runtime.runProjectReviewTest?((request:import('../../shared/collaboration.js').ProjectReviewTestRequest)=>this.runtime.runProjectReviewTest!({...request,executionLifecycle:closing?.lifecycle})):undefined;
      const changes = await GitFileChanges.start(this.store,i.id,frozen,controller.signal,closing?.lifecycle);
      const keys = this.store.accounts().flatMap(a => a.apiKeyEnv && process.env[a.apiKeyEnv] ? [process.env[a.apiKeyEnv]!] : []);
      const redactBody = streamRedactor(keys), redactSummary = streamRedactor(keys);
      const onEvent = (event: RuntimeEvent) => {
        if (event.kind==='diagnostic' && event.detail.observation==='execution_failure' && !isFailureEvent(event)) return;
        // Native startup and HTTP preparation can await after admission. Recheck
        // immediately before a carrier exposes the frozen material to its model.
        if(event.kind==='exposed')this.store.obligations.validateVerificationInput(i.id);
        const field = event.kind==='text' ? 'text' : event.detail.observation==='reasoning_summary' ? 'summary' : undefined;
        if (field && typeof event.detail[field] === 'string') {
          const chunk = (field==='text' ? redactBody : redactSummary)(event.detail[field]);
          if (!chunk) return;
          event = {...event,detail:{...event.detail,[field]:chunk}};
        }
        const safe = JSON.parse(redact(JSON.stringify(event))) as RuntimeEvent;
        this.store.recordEvidence(i.id, safe);
        if (frozen.progressPolicy==='adaptive-v1' && safe.kind!=='text') {
          const observed=observedFailure(safe);
          if (observed) this.store.recordEvidence(i.id,failureEvent(observed));
        }
        changes?.observe(safe);
      };
      onEvent({ kind: 'prepared', detail: { source: 'platform', responseId: i.responseId } });
      const prompt = this.store.prompt(i.id);
      const input = this.store.input(i.id)!; const contract = this.store.contract(i.id);
      const images = this.store.runtimeImages(i.id, input.manifest);
      onEvent({ kind: 'exposed', detail: { source: 'platform_prompt', characters: prompt.length, manifestId: input.manifest.id, renderDigest: input.manifest.renderDigest, providerAcceptance: false } });
      if(contract.projectWork) await this.options.previews?.releaseForWriter(i.conversationId);
      validateMemberContext(this.store, contract);
      const sessionPlan = i.sessionPlan?.mode === 'resume' ? this.store.sessionForDispatch(i.id) : i.sessionPlan;
      this.store.obligations.validateVerificationInput(i.id);
      closing?.preflightDone();
      const callRuntime=()=>{runtimeEntered=true;return this.runtime.invoke({ progressPolicy:contract.progressPolicy, executionClosePolicy:contract.executionClosePolicy, executionLifecycle:closing?.lifecycle, deferProjectRelease:closing?.deferRelease, responsibilityGuard:contract.responsibilityGuard, mayRequestPublicStatement: contract.mayRequestPublicStatement, memberContextMode: runtimeMemberContextMode(contract.memberContext), statementReturn:contract.memberContext?.statementReturn, roomRuleTurn:contract.roomRuleTurn, externalScope:contract.externalScope, handoffPolicy:contract.handoffPolicy, coordinationPolicy:contract.coordinationPolicy, collectionOwnerPolicy:contract.collectionOwnerPolicy, followupPolicy:contract.followupPolicy, toolGuidancePolicy:contract.toolGuidancePolicy, reportContinuationPolicy:contract.reportContinuationPolicy, actionCustodyPolicy:contract.actionCustodyPolicy, verificationPolicy:contract.verificationPolicy, reportOutcomeReviewPolicy:contract.reportOutcomeReviewPolicy,responsibilityReferencePolicy:contract.responsibilityReferencePolicy,waitPresentationPolicy:contract.waitPresentationPolicy, reportAcceptancePolicy:contract.reportAcceptancePolicy, deliveryEvidencePolicy:contract.deliveryEvidencePolicy, finalTextPolicy:contract.finalTextPolicy, itemEvidenceField:contract.itemEvidenceField, packageReplyReceipt:contract.packageReplyReceipt, invocationId: i.id, conversationId: i.conversationId, member: i.member, account, prompt, ...(images ? { images } : {}), toolPolicyVersion: contract.toolPolicyVersion, obligationPolicy: contract.obligationPolicy, continuationPolicy: contract.continuationPolicy, sessionPlan, nativeSessionId: sessionPlan?.nativeSessionId, cwd: contract.workspaceScope || this.options.workspace, workspaceGrant: contract.workspaceGrant, projectAccessMode:contract.projectAccessMode, projectWork: contract.projectWork, projectContinuity: contract.projectContinuity, mayProposeProject: contract.mayProposeProject, mayRequestProjectReview:contract.mayRequestProjectReview, mayExportProjectFile:contract.mayExportProjectFile, webResearch:contract.webResearch,projectPreview:contract.projectPreview,projectBrowser:contract.projectBrowser, gitDelivery:contract.gitDelivery, mayRunProjectNpmTest:contract.mayRunProjectNpmTest, projectNpmChecks:contract.projectNpmChecks, projectReview:contract.projectReview, visibility: contract.visibility, signal: controller.signal, onEvent,
        onAppendReady: dispatcher => { if (contract.roomRuleTurn?.kind !== 'player' && !requiresFreshMemberContext(contract.memberContext) && ['cooperation-v2', 'visibility-memory-v1', 'cross-action-v1'].includes(contract.toolPolicyVersion ?? '') && i.member.carrier === 'codex-app-server' && !controller.signal.aborted) { this.appenders.set(i.id, dispatcher); this.kick(); } },
        onInputRead: observation => {
          const h = this.store.cooperation.handoffs(i.conversationId).find(h => h.invocationId === i.id && h.nativeDeliveryId === observation.nativeDeliveryId);
          if (h) this.store.cooperation.appendResult(h.id, observation);
        },
        checkNativePermission: (id,thread,turn,item) => !controller.signal.aborted && this.store.interactions.canReturn(i.id,id,thread,turn,item),
        onNativePermissionCancelled: () => this.cancel(i.id),
        onNativePermissionLost: id => this.store.interactions.revokeReturn(i.id,id),
        onInteraction: request => {
          const interact=()=>{
          const raw = JSON.stringify(request), safe = redact(raw);
          if (contract.roomRuleTurn?.kind === 'player' || requiresFreshMemberContext(contract.memberContext) || request.gitDelivery) return Promise.resolve({state:'declined' as const});
          if ((request.fileChange || request.nativeCommand) && (raw !== safe || !this.store.checkNativeFilePermission(i.id))) return Promise.resolve({state:'declined' as const});
          return this.store.interactions.wait(i.id, JSON.parse(safe), i.member.carrier === 'claude-cli' ? 'claude' : 'codex', controller.signal);
          };return closing?closing.work('permission-callback',interact):interact();
        },
        onInteractionResolved: requestId => this.store.interactions.resolved(i.id, requestId),
        onToolCall: async (name, args, callId) => {
          const performTool=async()=>{
          const current = this.store.invocation(i.id); if (current.status !== 'running' || controller.signal.aborted) throw new AppError(409, 'Invocation no longer accepts callbacks.');
          validateMemberContext(this.store, contract);
          if (!memberContextToolAllowed(runtimeMemberContextMode(contract.memberContext), name,contract.memberContext?.statementReturn)) throw new AppError(403, '本次执行无权使用此工具。');
          this.store.visibility.assertTool(i.id, name);
          if (name.startsWith('game_')) return this.store.werewolf.tool(i.id,name,args);
          if (name==='member_resume_original' || name === 'member_context_read' || name === 'member_note_write' || name === 'member_expression_select') {
            return memberContextTool(this.store, i.id, name, JSON.parse(redact(JSON.stringify(args))), callId);
          }
          this.store.bindToolCall(i.id, name, args, callId);
          if (name==='work_progress') return this.store.progressUpdate(i.id, JSON.parse(redact(JSON.stringify(args))),callId);
          return this.store.responsibilityActions.execute(i.id,name,JSON.parse(redact(JSON.stringify(args))),callId,async()=> {
          if (name === 'obligation_action_inspect') return this.store.responsibilityActions.inspect(i.id,args);
          if (name === 'obligation_action_decide') return this.store.responsibilityActions.decide(i.id,JSON.parse(redact(JSON.stringify(args))),callId);
          if (name.startsWith('project_web_')) return researchPublicWeb(this.store,i.id,name,args,callId,controller.signal,redact);
          if (name === 'project_git_deliver') {
            await changes?.settle();
            return deliverGit(this.store,i.id,args,callId,controller.signal,redact,()=>this.cancel(i.id),closing?.lifecycle);
          }
          if (name === 'project_environment_check') return runEnvironmentCheck(this.store,i.id,args,callId,controller.signal,
            runReview,()=>this.cancel(i.id));
          if (name === 'project_mcp_search') {
            if (typeof args.query === 'string' && redact(args.query) !== args.query) throw new AppError(403,'查询含有受保护信息。');
            return this.store.searchProjectMcp(i.id,args,callId,controller.signal,redact);
          }
          if(name==='project_browser_check') {
            if(!this.options.browser) throw new AppError(409,'当前没有可用的项目浏览器。');
            return this.options.browser.check(i.id,args,callId,controller.signal,closing?.lifecycle);
          }
          if(name==='project_service_start') {
            const grant=this.store.requireProjectCapability(i.id,'projectPreview');
            const previews=this.options.previews;
            if(!previews || Object.keys(args).length) throw new AppError(400,'请使用本会话已授权的项目启动服务。');
            const previous=this.store.projectToolEvents(i.id,'project_service').find(e=>e.callId===callId);
            if(previous) return {id:previous.previewId,state:'already_requested'};
            const job=closing?.lifecycle.begin({id:'preview-job:'+randomUUID(),kind:'job',business:'not_tracked'});
            let transferred=false;
            let state;try{state=previews.start(i.conversationId,previews.state(i.conversationId).id ?? null,grant.revision,'service',()=>{
              const run=this.store.invocation(i.id);
              if(run.cancelRevision!==i.cancelRevision || !['running','succeeded'].includes(run.status))
                throw new Error('原委托已停止。');
              this.store.visibility.validateInvocation(i.id);
              this.store.projectReviews.requireGrant(i.conversationId,i.memberId,grant.revision,grant);
            },closing&&job?{identity:closing.lifecycle.identity,accept:receipt=>{
              this.store.recordExecutionManagedJob(i.id,receipt,job.id);
              if(job.transfer({evidenceId:receipt.id,managedJobId:receipt.managedJobId,ownerId:receipt.ownerId})!=='applied')throw new Error('Background owner transfer was not persisted.');
              transferred=true;
            }}:undefined);}finally{
              if(job&&!transferred)job.confirm({proof:'not_started',evidenceId:'preview-not-created:'+randomUUID()});
            }
            this.store.recordEvidence(i.id,{kind:'tool',detail:{origin:'project_service',callId,previewId:state.id,state:state.status}});
            return {state:state.status,id:state.id,script:'npm run dev',message:'已发起启动，请在回复下的服务卡查看就绪状态、日志与停止操作。'};
          }
          if (name === 'project_npm_test') return this.store.projectReviews.authorNpmTest(i.id,args,callId,controller.signal,runReview);
          if (name === 'project_export_request') return this.store.projectExports.tool(i.id,args,callId,controller.signal);
          if (name === 'project_review_read') return this.store.projectReviews.read(i.id,args,callId,controller.signal);
          if (name === 'project_review_list') return this.store.projectReviews.list(i.id,args,callId,controller.signal);
          if (name === 'project_review_test') return this.store.projectReviews.verifyTests(i.id,args,callId,controller.signal,runReview);
          if (name === 'project_work_propose') return this.store.projects.propose(i.id, JSON.parse(redact(JSON.stringify(args))), callId);
          if (name.startsWith('cross_')) return this.store.cross.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId);
          if (name.startsWith('opinion_') || name.startsWith('package_')) {
            if (contract.coordinationPolicy !== 'decision-material-v1' || contract.toolPolicyVersion !== 'cross-action-v1') throw new AppError(403, '本次执行未获此工具权限。');
            const service = name.startsWith('opinion_') ? this.store.obligations.opinions : this.store.versionPackages;
            const result = service.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId);
            this.kick();
            return result;
          }
          if (name.startsWith('obligation_external_')) return this.store.obligations.externalTool(i.id,name,args);
          if (name === 'obligation_continue_report') {
            const result = await this.store.obligations.continueReport(i.id, JSON.parse(redact(JSON.stringify(args))), callId, controller.signal);
            this.kick(); return result;
          }
          if (name.startsWith('obligation_')) {
            if (!contract.obligationPolicy) throw new AppError(403,'本轮未启用委托跟进。');
            const result=this.store.obligations.tool(i.id,name,JSON.parse(redact(JSON.stringify(args))),callId);
            this.kick(); return name==='obligation_list'?{...result,ciTargets:ciTargets(this.store,i.id)}:result;
          }
          if (name.startsWith('action_')) return this.store.actions.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId);
          if (name.startsWith('memory_')) return this.store.memory.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId);
          if (name === 'material_search') { if (Object.keys(args).some(k => !['query', 'kinds', 'mode'].includes(k))) throw new AppError(400, '搜索不能指定其他身份或会话。'); return this.store.memory.search({ query: String(args.query ?? ''), kinds: args.kinds as string[] | undefined, mode: args.mode as string | undefined, invocationId: i.id, signal: controller.signal }); }
          if (['conversation_pending', 'conversation_read', 'multi_mention'].includes(name)) {
            this.store.cooperation.actor(current);
            if (name === 'conversation_pending') {
              if (Object.keys(args).length) throw new AppError(400, '待办目录不接受参数。');
              return { sources: this.store.cooperation.pending(i.id).map(s => ({ id: s.id, kind: s.kind, revision: s.revision, authorMemberId: s.authorMemberId, characters: s.content.length })) };
            }
            if (name === 'conversation_read') return this.store.cooperation.read(i.id, args, callId);
            if (args.obligationId !== undefined && contract.continuationPolicy !== 'durable-v1') throw new AppError(403, '本轮未启用持续征询。');
            if (Object.keys(args).some(k => !['targets', 'question', 'context', 'timeoutMs', 'obligationId'].includes(k))) throw new AppError(400, '征询参数包含未知字段。');
            const group = this.store.cooperation.createGroup(i.conversationId, { ...args, question: typeof args.question === 'string' ? redact(args.question) : args.question, context: typeof args.context === 'string' ? redact(args.context) : args.context, requestId: i.id + ':' + callId }, i.id);
            this.kick(); return group;
          }
          if (name === 'user_question') return this.store.interactions.tool(i.id, JSON.parse(redact(JSON.stringify(args))), callId, controller.signal);
          if (name.startsWith('artifact_') || name.startsWith('review_')) { const result = this.store.artifacts.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId); this.kick(); return result; }
          if (name.startsWith('task_')) { const result = this.store.tasks.tool(i.id, name, JSON.parse(redact(JSON.stringify(args))), callId); this.kick(); return result; }
          if (name !== 'collaboration_request') throw new AppError(400, 'Unsupported collaboration tool.');
          const content = typeof args.content === 'string' ? redact(args.content) : '';
          const admitted = this.store.requestCollaboration(i.id, callId, { targets: args.targets as string[], content, ...(args.statementTo!==undefined && {statementTo:args.statementTo as string[]}), ...(args.publicStatement !== undefined && { publicStatement: args.publicStatement as boolean }), ...(args.delivery !== undefined ? {delivery:JSON.parse(redact(JSON.stringify(args.delivery)))} : {}), ...(args.projectReview !== undefined ? {projectReview:args.projectReview} : {}) }, this.options.maxDepth);
          this.kick(); return admitted;
          });
          };return closing?closing.work('engine-tool',performTool):performTool();
        },
      });};
      const result=closing?await closing.work('runtime-call',callRuntime):await callRuntime();
      const postprocess=async()=>{
      await changes?.settle();
      if (contract.projectReview && !controller.signal.aborted) {
        const check = await this.store.projectReviews.check(i.conversationId,i.id,controller.signal);
        if (this.store.invocation(i.id).status === 'running') onEvent({kind:'tool',detail:{origin:'project_review',state:'checked',...check}});
      }
      await this.appending.get(i.id);
      if (result.nativeSessionId) onEvent({ kind: 'session', detail: { nativeSessionId: result.nativeSessionId, nativeTurnId: result.nativeTurnId, continuity: result.continuity } });
      if(contract.obligationPolicy && !this.stopping && !controller.signal.aborted) await this.store.obligations.verifyDelivery(i.id,controller.signal);
      validateMemberContext(this.store, contract);
      };
      if(closing)await closing.postprocess(postprocess);else await postprocess();
      await closing?.close();
      this.store.finish(i.id, this.stopping ? 'interrupted' : 'succeeded', this.stopping ? '服务停止，执行结果等待核查。' : redact(result.text), undefined, this.options.maxDepth);
    } catch (error) {
      // Synchronous input checks may reject before the close scope is opened.
      // Bind an exact no-start scope only after
      // synchronous preparation or a successfully settled identity probe; an
      // entered/unknown carrier or outstanding probe is never no-start proof.
      if(!closing&&!runtimeEntered&&preflightSettled&&!(error instanceof AppError&&error.code==='contract_not_supported'))try{
        const current=this.store.invocation(invocation.id),frozen=this.store.contract(invocation.id);
        if(current.status==='prepared'&&!current.dispatchStarted&&frozen.executionClosePolicy==='drain-v1'){
          closing=new ExecutionCloseCoordinator(this.store,current.id,frozen,controller);
          this.closeCoordinators.set(current.id,closing);
        }
      }catch{/* A missing exact scope remains protected, never raw-exit confirmed. */}
      if(closing&&!runtimeEntered)try{this.store.recordEvidence(invocation.id,{kind:'diagnostic',detail:{observation:'execution_not_started',scope:'runtime',lifecycleId:closing.lifecycle.identity.lifecycleId,contractId:closing.lifecycle.identity.contractId}});}catch{}
      try {await closing?.close();}catch(closeError){error=closeError;}
      try {
        const current = this.store.invocation(invocation.id);
        if (!current.dispatchStarted && error instanceof AppError && error.code === 'contract_not_supported') { this.store.blockInvocation(current.id, error.message); return; }
        if (['succeeded', 'failed', 'interrupted', 'cancelled'].includes(current.status)) return;
        if (!current.dispatchStarted) {
          this.store.recordEvidence(current.id, { kind: 'not_accepted', detail: { reason: '平台输入准备失败，尚未调用承载。' } });
          this.store.recordEvidence(current.id, { kind: 'transport_settled', detail: { confirmed: true, scope: 'platform_preflight', reason: 'No runtime invocation started.' } });
        }
        const unknown = error instanceof RuntimeOutcomeUnknown;
        const status = this.stopping ? 'interrupted' : current.status === 'cancel_requested' ? 'cancelled' : unknown ? 'interrupted' : 'failed';
        let explanation = redact(error instanceof Error ? error.message : '运行时执行失败。').slice(0,3000);
        const failedContract=this.store.contract(current.id);
        if (failedContract.progressPolicy==='adaptive-v1' && runtimeEntered && status!=='cancelled' && !this.stopping) {
          const facts=this.store.failureEvidence(current.id);
          const last=latestFailureMessage(facts);
          const errorFact=exceptionFailure(error,'execution');
          if (!last || errorFact.code!=='unknown') this.store.recordEvidence(current.id,failureEvent(errorFact));
          // Preserve the independent unknown/exit classification; do not treat a tool failure as proof of the terminal cause.
          const summary=latestFailureMessage(this.store.failureEvidence(current.id)) ?? errorFact.message;
          explanation=redact((unknown?'本轮执行结果尚待核查。':'本轮未完成。')+'已记录的异常：'+summary);
        }
        this.store.finish(current.id, status, explanation, undefined, this.options.maxDepth, unknown && !this.stopping ? 'runtime_unknown' : undefined);
      } catch { /* Preserve exact invocation when storage/lease ownership is unavailable. */ }
    }finally{this.closeCoordinators.delete(invocation.id);}
  }
  private unknown(h: InputHandoff, reason: string): AppendObservation { return { state: 'unknown', nativeSessionId: h.nativeSessionId, nativeTurnId: h.nativeTurnId, nativeDeliveryId: h.nativeDeliveryId, reason, observedAt: new Date().toISOString() }; }
  private async boundedAppend(h: InputHandoff, action: 'send' | 'inspect'): Promise<AppendObservation> {
    const dispatcher = this.appenders.get(h.invocationId);
    if (!dispatcher) return action === 'send' ? { ...this.unknown(h, '准确运行句柄已经结束，未调用追加接口。'), state: 'not_accepted' } : this.unknown(h, '原运行句柄不可用；没有新的原生读取证据，保持原绑定且不重发。');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closing=this.closeCoordinators.get(h.invocationId);
    if(closing&&closing.lifecycle.snapshot().phase!=='active')return {...this.unknown(h,'原执行已进入收尾，不再追加新的输入。'),state:'not_accepted'};
    try { const work=()=>dispatcher[action](h);return await Promise.race([closing?closing.work('native-append',work):work(), new Promise<AppendObservation>(resolve => { timer = setTimeout(() => resolve(this.unknown(h, '准确追加核查或发送超时；不推断未接受。')), 5000); timer.unref(); })]); }
    catch { return this.unknown(h, '追加通道未返回确定证据；不自动重发。'); }
    finally { if (timer) clearTimeout(timer); }
  }
  private append(h: InputHandoff) {
    const done = this.boundedAppend(h, 'send').then(observation => { this.store.cooperation.appendResult(h.id, observation); }).catch(() => { /* Keep persisted sent/unknown identity for recovery. */ }).finally(() => { this.appending.delete(h.invocationId); this.kick(); });
    this.appending.set(h.invocationId, done);
  }
  async inspectAppend(id: string, expectedRevision: number) {
    const h = this.store.cooperation.handoffs().find(h => h.id === id);
    if (!h) throw new AppError(404, '追加记录不存在。');
    if (h.revision !== expectedRevision) throw new AppError(409, '追加记录已变化，请刷新。');
    const observation = await this.boundedAppend(h, 'inspect');
    return { handoff: this.store.cooperation.appendResult(h.id, observation) };
  }
  async reconcile(invocationId: string, input: RecoveryRequest) {
    const replay = this.store.recoveryReplay(invocationId, input); if (replay) return replay;
    const i = this.store.invocation(invocationId); const account = this.store.accountFor(i.id);
    const unsupported = (reason: string): RuntimeInspection => ({ invocationId, carrier: i.member.carrier, state: 'unsupported', acceptance: 'unknown', teardown: 'unknown', reason, observedAt: new Date().toISOString(), evidence: [] });
    let observation: RuntimeInspection;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      observation = this.runtime.inspect ? await Promise.race([
        this.runtime.inspect({ executionClosePolicy:this.store.contract(i.id).executionClosePolicy,executionCloseIdentity:i.executionClose?.identity, invocationId, conversationId: i.conversationId, member: i.member, account, nativeSessionId: i.nativeSessionId, nativeTurnId: i.nativeTurnId, workspaceScope: this.store.contract(i.id).workspaceScope || this.options.workspace }),
        new Promise<RuntimeInspection>(resolve => { timer = setTimeout(() => resolve(unsupported('承载核查超时；接受与退出仍保持未知。')), 5000); timer.unref(); }),
      ]) : unsupported('此承载没有可用的准确核查接口；已保存事实保留，不会自动重发。');
    } catch { observation = unsupported('承载核查暂不可用；未获得新的接受或退出证据。'); }
    finally { if (timer) clearTimeout(timer); }
    const secret = account.apiKeyEnv && process.env[account.apiKeyEnv];
    let serialized = JSON.stringify(observation); if (secret) serialized = serialized.split(secret).join('[redacted]');
    const result = this.store.resolveRecovery(invocationId, input, JSON.parse(this.sanitize(serialized)) as RuntimeInspection); this.kick(); return result;
  }
  cancel(invocationId: string): void { this.store.cancel(invocationId); this.executions.get(invocationId)?.controller.abort(new Error('User requested cancellation.')); this.kick(); }
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true; if (this.timer) clearInterval(this.timer);
    this.unsubscribeCancellation?.(); this.unsubscribeCancellation = undefined;
    await this.pulls.stop();
    for (const item of this.executions.values()) item.controller.abort(new Error('Service stopping.'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.executions.values()].map(e => e.done)), new Promise<void>(resolve => { timer = setTimeout(resolve, 5000); })]);
    if (timer) clearTimeout(timer);
    // A non-cooperative adapter is quarantined, never assumed stopped.
    for (const i of this.store.invocations()) if (['running', 'cancel_requested'].includes(i.status) || (i.status === 'prepared' && i.executionClose)) { try { this.store.finish(i.id, 'interrupted', '服务停止，承载退出状态未知；不会自动重发。'); } catch { /* Preserve for recovery. */ } }
  }
}
