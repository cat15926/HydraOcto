import { useComposerMention } from './useComposerMention';
import { startWorkbenchSync, type RuntimeCheck } from './workbench-sync';
import { CollaborationRequest, ReplyProcess } from './ReplyProcess';
import { isRunning as active, progressScope, replyProgress, type ReplyProgress } from './reply-progress';
import { memberRuntimeDescription } from './member-runtime-description';
import { ComposerDirectory } from './ComposerDirectory';
import type { DirectoryChoice } from './ProjectFolder';
import { AgentMarkdown } from './AgentMarkdown';
import { ProjectPreviewPanel } from './ProjectPreviewPanel';
import { MAX_ROOM_MEMBERS } from '../shared/room-limits';
import { carrierNames, supportsAccount } from '../shared/collaboration';
import { isNpmDownload } from './ProjectNpmActivity';
import { ObligationReceipt,ResponsibilityActionList } from './ObligationReceipt';
import { ObligationDraftStore } from './obligation-drafts';
import {ObligationSupplementDrafts,supplementContent,composerRoutingContent,type ObligationSupplementTarget,type ObligationComposerDraft} from './obligation-supplement';
import {canRestoreObligationFocus} from './obligation-focus';
import {ResponsibilityGuard,GuardPendingReceipt} from './ResponsibilityGuard';
import {freezeComposerMessage,sameComposerMessage,isSentDraft,clearSavedSentDraft,guardUnavailableReason,readGuardReceipt,readPersistedGuardReceipt,type FrozenComposerMessage,type ComposerSnapshot} from './composer-send';
import { ProjectGuidanceReceipt } from './ProjectGuidanceReceipt';
import { RuntimeIdentity } from './RuntimeIdentity';
import { ReplyRecordButton, ReplyExecutionRecord } from './ReplyExecutionRecord';
import { NativeProjectActivity } from './NativeProjectActivity';
import { ProjectGatewaySummary } from './ProjectGatewaySummary';
import { executionInputEvidenceLabel } from './execution-input-evidence';
import { attachmentAccept, DraftFile, imageType, readBase64, SentImage, validateFile, type DraftAttachment } from './ChatAttachments';
import { HistoryImportDialog } from './HistoryImportDialog';
import { ConversationList } from './ConversationList';
import { MessageWindow, type MessageWindowHandle } from './MessageWindow';
import { WorkspaceIcon } from './WorkspaceIcon';
import { WorkspaceCollection, WorkspaceButtonIcon, workspaceAttention, type WorkspaceRequest } from './WorkspacePanel';
import { targetPage, type WorkspacePage, type WorkspaceTarget, type WorkspaceOrigin } from './workspace-state';
import { ActionPanel } from './ActionPanel';
import { KnowledgePanel, MessageActions, PrivateComposer } from './KnowledgePanel';
import { MemoryLibrary, MemorySection, pendingMemories } from './MemoryPanel';
import { KnowledgeIcon } from './KnowledgeUI';
import { WorkbenchPanel, DefaultConfiguration, type WorkbenchCommand } from './WorkbenchPanel';
import { CooperationPanel } from './CooperationPanel';
import { ArtifactPanel } from './ArtifactPanel';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Dispatch, type SetStateAction } from 'react';
import type {
  Carrier, CollaborationAccount, CollaborationBootstrap, CollaborationInvocation,
  Conversation, ConversationDetail, ConversationAttachment, Delivery, HoldRecheck, InputManifest, Member, RecoveryCheck, RecoveryRequest, RoutingDecision, SendMessage,
} from '../shared/collaboration';

import { TaskPanel } from './TaskPanel';

const API = '/api';
const statusNames: Record<string, string> = {
  prepared: '准备输入', running: '执行中', succeeded: '执行完成', finished_after_decline: '本轮已结束', failed: '执行失败',
  interrupted: '执行中断', cancel_requested: '等待停止确认', cancelled: '已取消',
  pending: '等待投递', consumed: '已交给执行', held: '暂缓投递', withdrawn: '已撤回',
};
const evidenceNames: Record<string, string> = {
  session: '原生会话证据', session_replaced: '原生会话重建', usage: '承载报告用量', text: '输出片段', tool: '工具调用', process_exit: '退出证据', transport_settled: '请求传输终结', diagnostic: '运行诊断',
};
const routingNames: Record<string, string> = {
  explicit_mention: '本条消息点名', explicit: '本条消息点名', recent_user_mention: '延续最近点名',
  historical_mention: '延续最近点名', latest_user_mention: '延续最近点名',
  last_user_mention: '延续最近点名', last_healthy_responder: '延续最近成功回复',
  recent_responder: '延续最近成功回复', last_responder: '延续最近成功回复',
  default_member: '会话默认成员', default: '会话默认成员', participant_fallback: '可用参与成员',
  available_participant: '可用参与成员', preferred_parallel: '会话并行讨论偏好', concierge_preferred: '会话接待成员', preferred_member: '会话偏好成员',
};
const recoveryNames: Record<RecoveryCheck['resolution'], string> = {
  running: '原执行仍在运行', unresolved: '仍待核查', closed_result_unknown: '退出已确认，结果仍未知',
  resolved: '已按准确证据收敛', already_settled: '执行已收敛',
};
const date = (value: string) => new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
const short = (id: string) => id.slice(0, 8);
const uncertain = (run: CollaborationInvocation) => run.recoveryState === 'pending' || (run.dispatchStarted && run.teardown === 'unknown' && !['prepared', 'running'].includes(run.status));
class CommandError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

function Icon({ name, size = 18 }: { name: 'plus' | 'send' | 'settings' | 'close' | 'chat' | 'activity' | 'menu' | 'chevron' | 'check' | 'stop' | 'arrow' | 'refresh'; size?: number }) {
  const paths = {
    plus: 'M12 5v14M5 12h14', send: 'M12 19V5m-6 6 6-6 6 6', settings: 'M9 4h6l1 3 3 1 2 4-2 4-3 1-1 3H9l-1-3-3-1-2-4 2-4 3-1 1-3Zm3 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    close: 'm6 6 12 12M6 18 18 6', chat: 'M21 11a8 8 0 0 1-8 8H8l-5 3 1-6a8 8 0 1 1 17-5Z', activity: 'M3 12h4l3-8 4 16 3-8h4', menu: 'M4 6h16M4 12h16M4 18h16', chevron: 'm9 5 7 7-7 7', check: 'm5 12 4 4L19 6', stop: 'M6 6h12v12H6z', arrow: 'M5 12h14m-6-6 6 6-6 6', refresh: 'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1',
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}
function Avatar({ member, user = false, small = false }: { member?: Member; user?: boolean; small?: boolean }) {
  return <span className={`cc-avatar ${user ? 'cc-avatar-user' : member?.carrier.startsWith('claude') || member?.carrier === 'anthropic-api' ? 'cc-avatar-claude' : ''} ${small ? 'cc-avatar-small' : ''}`} aria-hidden="true">{user ? '你' : member?.carrier.startsWith('claude') || member?.carrier === 'anthropic-api' ? '✳' : '⌘'}</span>;
}
function runDisplayStatus(run: CollaborationInvocation, detail?: ConversationDetail) {
  const declined = run.status === 'succeeded' && detail?.interactions?.some(i =>
    i.invocationId === run.id && i.kind === 'approval' && i.state === 'declined');
  return declined ? 'finished_after_decline' : run.status;
}
function Status({ status, warning = false }: { status: string; warning?: boolean }) { return <span className={`cc-status cc-status-${warning ? 'warning' : status}`}><i />{warning ? '待核查' : statusNames[status] ?? status}</span>; }
async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', signal });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || '读取失败，请稍后重试。');
  return body as T;
}
function Modal({ title, children, onClose, wide = false }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  return <dialog ref={ref} className={`cc-dialog ${wide ? 'cc-dialog-wide' : ''}`} onCancel={e => { e.preventDefault(); onClose(); }} aria-labelledby="cc-dialog-title"><header><div><span className="cc-eyebrow">工作空间设置</span><h2 id="cc-dialog-title">{title}</h2></div><button className="cc-icon-button" onClick={onClose} aria-label="关闭设置"><Icon name="close" /></button></header>{children}</dialog>;
}

function Settings({ data, saving, onSaveMember, onSaveAccount, onRefresh, onClose, command, runtimeCheck, onRecheck }: {
  runtimeCheck: RuntimeCheck; onRecheck: () => void;
  command: WorkbenchCommand;
  data: CollaborationBootstrap; saving: boolean;
  onSaveMember: (member: Member) => Promise<void>; onSaveAccount: (account: CollaborationAccount) => Promise<void>;
  onRefresh: () => Promise<void>; onClose: () => void;
}) {
  const [tab, setTab] = useState<'members' | 'accounts'>('members');
  const [editMember, setEditMember] = useState<Member>();
  const [editAccount, setEditAccount] = useState<CollaborationAccount>();
  const [carrier, setCarrier] = useState<Carrier>('codex-app-server');
  const [memberAccountId, setMemberAccountId] = useState('');
  const [binding, setBinding] = useState<'follow' | 'override'>('override'), [modelBinding, setModelBinding] = useState<'follow' | 'override'>('override');
  const [model, setModel] = useState(''), [effort, setEffort] = useState(''), [probing, setProbing] = useState(false);
  const defaultConfig = data.defaults?.find(d => d.carrier === carrier);
  const [provider, setProvider] = useState<CollaborationAccount['provider']>('codex');
  const [auth, setAuth] = useState<CollaborationAccount['auth']>('cli');
  const [error, setError] = useState('');
  const [formRevision, setFormRevision] = useState(0);
  const projectAccount = editAccount?.codexHome === 'project';
  const loginGuidance = data.accounts.find(a=>a.id===editAccount?.id);
  const nativeProvider = provider === 'codex' || provider === 'claude';
  const matchingAccounts = data.accounts.filter(a => !a.deletedAt && supportsAccount(carrier, a));
  const selectedAccountId = binding === 'follow' ? defaultConfig?.accountId ?? '' : matchingAccounts.some(a => a.id === memberAccountId) ? memberAccountId : matchingAccounts[0]?.id ?? '';
  const selectedAccount = matchingAccounts.find(a => a.id === selectedAccountId);
  const modelRequired = selectedAccount?.auth === 'api' && modelBinding !== 'follow';
  const observed = data.accountObservations?.find(o => o.accountId === selectedAccountId);
  const catalog = observed?.models ?? [];
  const editObservation = data.accountObservations?.find(o => o.accountId === editAccount?.id);
  async function probeAccount(accountId: string) { setError(''); setProbing(true); try { await command(`/api/accounts/${accountId}/probe`, {}); await onRefresh(); } catch (e) { setError((e as Error).message); } finally { setProbing(false); } }
  function selectCarrier(next: Carrier) {
    setCarrier(next); setMemberAccountId(''); setModel(''); setEffort('');
    const first = data.accounts.find(a => !a.deletedAt && supportsAccount(next, a));
    if (next === 'hermes-agent' && first?.configured && binding === 'override') void probeAccount(first.id);
  }
  async function remove(kind: 'members' | 'accounts') { const value = kind === 'members' ? editMember : editAccount; if (!value) return; try { await command(`/api/${kind}/${value.id}/delete`, { expectedRevision: value.revision ?? 1, requestId: crypto.randomUUID() }); await onRefresh(); kind === 'members' ? newMember() : newAccount(); } catch (e) { setError((e as Error).message); } }
  const keyDefaults = { codex: 'COLLAB_CODEX_API_KEY', claude: 'COLLAB_CLAUDE_API_KEY', openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };
  const urlExamples = { codex: 'https://api.deepseek.com', claude: 'https://open.bigmodel.cn/api/anthropic', openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1' };
  function newMember() { setEditMember(undefined); setCarrier('codex-app-server'); setMemberAccountId(''); setBinding('override'); setModelBinding('override'); setModel(''); setEffort(''); setError(''); }
  function newAccount() { setEditAccount(undefined); setProvider('codex'); setAuth('cli'); setError(''); }
  async function saveMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); const form = new FormData(event.currentTarget);
    const selectedModel = modelBinding === 'follow' ? '' : model.trim();
    if (modelRequired && !selectedModel) { setError('API 认证需要填写服务实际支持的模型名称。'); return; }
    try {
      await onSaveMember({ id: editMember?.id ?? crypto.randomUUID(), name: String(form.get('name')), instructions: String(form.get('instructions')), publicStyle:String(form.get('publicStyle') ?? '').trim(), carrier, accountId: selectedAccountId, model: selectedModel || undefined, effort: modelBinding === 'follow' ? undefined : effort || undefined, accountBinding: binding, modelBinding, aliases: String(form.get('aliases') ?? '').split(/[,，\s]+/).filter(Boolean), revision: editMember?.revision, enabled: form.get('enabled') === 'on' });
      newMember(); setFormRevision(value => value + 1);
    } catch (e) { setError((e as Error).message); }
  }
  async function saveAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); const form = new FormData(event.currentTarget);
    try {
      await onSaveAccount({ id: editAccount?.id ?? crypto.randomUUID(), name: String(form.get('name')), revision: editAccount?.revision, provider, auth, ...(auth === 'api' ? { apiKeyEnv: String(form.get('apiKeyEnv')), baseUrl: String(form.get('baseUrl')).trim() || undefined } : {}) });
      newAccount(); setFormRevision(value => value + 1);
    } catch (e) { setError((e as Error).message); }
  }
  return <Modal title="成员与运行时" onClose={onClose} wide>
    <div className="cc-tabs" role="tablist" aria-label="设置类别"><button role="tab" aria-selected={tab === 'members'} onClick={() => { setTab('members'); setError(''); }}>成员与运行时</button><button role="tab" aria-selected={tab === 'accounts'} onClick={() => { setTab('accounts'); setError(''); }}>账户与登录</button></div>
    {error && <p className="cc-form-error" role="alert">{error}</p>}
    {tab === 'members' ? <div className="cc-settings-grid"><section className="cc-settings-list">
      <h3>协作成员 <span>{data.members.length}</span></h3>
      {data.members.filter(m => !m.deletedAt).map(m => <button key={m.id} className={`cc-settings-item ${editMember?.id === m.id ? 'selected' : ''}`} onClick={() => { setEditMember(m); setCarrier(m.carrier); setMemberAccountId(m.accountId); setBinding(m.accountBinding ?? 'override'); setModelBinding(m.modelBinding ?? 'override'); setModel(m.model ?? ''); setEffort(m.effort ?? ''); setError(''); }}><Avatar member={m} /><span><strong>{m.name}</strong><small>{memberRuntimeDescription(data,m)}</small></span><span className="cc-member-enabled">{m.enabled ? '已启用' : '已停用'}</span></button>)}
      <button className="cc-text-button" onClick={newMember}><Icon name="plus" size={15} />添加成员</button><p className="cc-note">成员的职责由你定义。协作中的交接由实际请求触发，不预设固定执行顺序。</p>
    </section><form key={`${editMember?.id ?? 'new-member'}-${formRevision}`} onSubmit={saveMember} className="cc-settings-form">
      <h3>{editMember ? `编辑 ${editMember.name}` : '添加协作成员'}</h3>
      <label>成员名称<input name="name" required maxLength={60} defaultValue={editMember?.name ?? ''} placeholder="例如：产品分析师" /></label>
      <label>提及别名<input name="aliases" defaultValue={editMember?.aliases?.join(", ") ?? ""} placeholder="用逗号分隔，如 reviewer, 评审" maxLength={328} /></label>
      <label>公开发言风格<input name="publicStyle" maxLength={500} defaultValue={editMember?.publicStyle ?? ''} placeholder="例如：先给判断，再用一句反问请对方举证" /></label>
      <label>职责与工作方式<textarea name="instructions" rows={4} maxLength={10000} defaultValue={editMember?.instructions ?? ''} placeholder="描述擅长的工作、协作方式和交付要求。" /></label>
      <label>运行时<select value={carrier} onChange={e => selectCarrier(e.target.value as Carrier)}>{Object.entries(carrierNames).map(([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>
      <label>账户绑定<select value={binding} onChange={e => { setBinding(e.target.value as typeof binding); setModel(''); setEffort(''); }}><option value="override">成员独立账户</option><option value="follow">跟随运行时默认账户</option></select></label>
      <label>使用账户<select name="accountId" disabled={binding === 'follow'} required value={selectedAccountId} onChange={e => { setMemberAccountId(e.target.value); setModel(''); setEffort(''); }}><option value="" disabled>请选择相应账户</option>{matchingAccounts.map(a => <option value={a.id} key={a.id}>{a.name} · {a.auth === 'api' ? 'API 密钥' : '官方登录'}</option>)}</select></label>
      {carrier === 'hermes-agent' && runtimeCheck === 'ready' && !data.runtimes.find(r => r.carrier === carrier)?.available && <p className="cc-note">{data.runtimes.find(r => r.carrier === carrier)?.reason ?? '请先安装 Hermes Agent 0.18.2。'}</p>}
      {carrier === 'hermes-agent' && selectedAccount && !selectedAccount.configured && <p className="cc-note">请在服务端配置此账户的密钥环境变量，再刷新模型目录。</p>}
      {!matchingAccounts.length && <p className="cc-note">{carrier === 'hermes-agent' ? 'Hermes 需要 OpenAI 兼容 API 账户，可复用 Codex 的 API 密钥账户。' : '请先在「账户与登录」添加匹配的账户。'}</p>}
      {selectedAccount && <p className="cc-note">{selectedAccount.auth === 'api' ? '使用此账户的 API 密钥启动运行时，不要求本机官方账号登录。' : selectedAccount.codexHome==='project' ? '使用项目专用登录。此成员用于已授权的项目委托，普通聊天请选择其他成员。' : '使用本机官方 CLI 登录。'}</p>}
      <label>模型绑定<select value={modelBinding} onChange={e => setModelBinding(e.target.value as typeof modelBinding)}><option value="override">成员独立模型</option><option value="follow">跟随运行时默认模型</option></select></label>
      <label>模型<select name="model" value={model} disabled={modelBinding === 'follow'} required={modelRequired} onChange={e => { setModel(e.target.value); setEffort(''); }}><option value="">{modelBinding === 'follow' ? defaultConfig?.model ?? '默认模型未固定' : modelRequired ? (probing ? '正在读取模型目录…' : '请选择模型') : '运行时默认（仅官方 CLI）'}</option>{model && !catalog.some(m => m.id === model) && <option value={model}>{model} · 已保存，目录未验证</option>}{catalog.map(m => <option value={m.id} key={m.id}>{m.name}</option>)}</select></label>
      {carrier !== 'hermes-agent' && <label>推理强度<select name="effort" value={effort} disabled={modelBinding === 'follow'} onChange={e => setEffort(e.target.value)}><option value="">模型默认</option>{effort && !catalog.find(m => m.id === model)?.efforts.includes(effort) && <option value={effort}>{effort} · 已保存</option>}{catalog.find(m => m.id === model)?.efforts.map(e => <option key={e}>{e}</option>)}</select></label>}
      <button type="button" disabled={probing || !selectedAccountId} onClick={() => void probeAccount(selectedAccountId)}>{probing ? '正在探测…' : '刷新所选账户模型目录'}</button><p className="cc-note">{observed ? `${observed.catalogSource} · ${observed.checkedAt} · ${observed.reason ?? '只读探测，不调用模型'}` : '模型选项来自所选账户实际目录；请先刷新。'}{(binding === 'follow' || modelBinding === 'follow') && !defaultConfig && ' 请先在账户页设置运行时默认账户。'}</p>
      <label className="cc-checkbox"><input type="checkbox" name="enabled" defaultChecked={editMember?.enabled ?? true} />启用此成员</label>
      <footer><button className="cc-button-primary" disabled={saving || !selectedAccountId}>{saving ? '保存中…' : '保存成员'}</button>{editMember && <button type="button" onClick={() => void remove('members')} disabled={saving}>删除成员</button>}</footer>
    </form></div> : <div className="cc-settings-grid"><section className="cc-settings-list">
      <h3>运行账户 <span>{data.accounts.length}</span></h3>
      {data.accounts.map(a => <button key={a.id} className={`cc-settings-item ${editAccount?.id === a.id ? 'selected' : ''}`} onClick={() => { setEditAccount(a); setProvider(a.provider); setAuth(a.auth); setError(''); }}><span className="cc-account-icon">{a.auth === 'cli' ? '⌘' : '↗'}</span><span><strong>{a.name}</strong><small>{a.codexHome==='project' ? '项目委托专用 · 独立登录' : a.auth === 'cli' ? '使用本机官方 CLI 身份' : a.configured ? 'API 密钥环境变量已配置' : 'API 密钥环境变量未配置'}</small></span></button>)}
      <button className="cc-text-button" onClick={newAccount}><Icon name="plus" size={15} />添加账户</button>
      <DefaultConfiguration data={data} command={command} refresh={onRefresh} /><div className="cc-runtime-list"><div className="cc-section-title"><h3>本机运行时</h3><button type="button" className={runtimeCheck === 'failed' ? 'cc-text-button' : 'cc-icon-button'} aria-disabled={runtimeCheck === 'pending'} onClick={onRecheck} aria-label="重新检测运行时" title="重新检测运行时">{runtimeCheck === 'failed' ? '重新检测运行时' : <Icon name="refresh" size={15} />}</button></div>
        {runtimeCheck === 'pending' && <p className="cc-note" role="status">正在检测本机运行时，你可以继续使用会话。</p>}
        {runtimeCheck === 'failed' && <p className="cc-note" role="alert">暂时无法确认运行时状态，请重新检测。</p>}
        {runtimeCheck === 'ready' && data.runtimes.map(r => <div key={r.carrier}><strong>{carrierNames[r.carrier]}</strong><small>{r.version ?? (r.installed ? '已安装' : '未检测到')}</small><p>{r.authentication === 'cli' ? `官方登录模式：${r.available ? '可用' : '未就绪'}。API 认证是否可用取决于所选账户和实际调用。` : r.reason || (r.available ? '协议适配器可用，密钥与模型在调用时验证。' : '当前不可用')}</p>{r.authentication === 'cli' && r.reason && <p>{r.reason}</p>}<span className="cc-proof-level">{r.carrier === 'hermes-agent' && r.available ? '平台工具 · 本轮表单 · 使用会话历史' : r.verified === 'live_tested' ? '真实接入已验证' : r.verified === 'protocol_tested' ? '协议测试通过 · 尚待真实验收' : '尚待真实验收'}</span></div>)}
      </div>
    </section><form key={`${editAccount?.id ?? 'new-account'}-${formRevision}`} onSubmit={saveAccount} className="cc-settings-form">
      <h3>{editAccount ? '编辑账户' : '添加运行账户'}</h3>
      <label>账户名称<input name="name" required maxLength={80} defaultValue={editAccount?.name ?? ''} placeholder="例如：我的 Codex API 账户" /></label>
      <label>运行程序或 API 协议<select name="provider" disabled={projectAccount} value={provider} onChange={e => { const next = e.target.value as CollaborationAccount['provider']; setProvider(next); if (next === 'openai' || next === 'anthropic') setAuth('api'); }}><option value="codex">Codex CLI</option><option value="claude">Claude Code CLI</option><option value="openai">OpenAI 兼容 API</option><option value="anthropic">Anthropic API</option></select></label>
      <label>认证方式<select name="auth" disabled={projectAccount} value={auth} onChange={e => setAuth(e.target.value as CollaborationAccount['auth'])}>{nativeProvider && <option value="cli">本机官方 CLI 登录</option>}<option value="api">API 密钥</option></select></label>
      {projectAccount ? <div className="cc-login-guide"><strong>项目专用官方登录</strong><p>在本机终端运行此命令，完成官方登录后点击「检查账户与模型」。项目的原生历史保存在此专用目录。</p>{loginGuidance?.loginCommand ? <code>{loginGuidance.loginCommand}</code> : <span>{loginGuidance?.loginIssue || '请先核对项目专用登录配置。'}</span>}</div> : auth === 'cli' ? <div className="cc-login-guide"><strong>沿用本机官方登录</strong><p>在本机终端完成官方 CLI 登录，再回到这里发送消息。平台不会读取或保存你的登录令牌。</p><code>{provider === 'codex' ? 'codex login' : 'claude auth login'}</code><small>CLI 已安装不代表账户已登录，实际运行结果会显示在会话中。</small></div> : <>
        <label>API 密钥环境变量名<input key={`key-${provider}`} name="apiKeyEnv" required pattern="[A-Z][A-Z0-9_]*" maxLength={100} defaultValue={editAccount?.apiKeyEnv ?? keyDefaults[provider]} placeholder={keyDefaults[provider]} autoComplete="off" /></label>
        <label>API 地址 <span className="cc-optional">{nativeProvider ? '必填，使用供应商提供的兼容接口根地址' : '可选'}</span><input key={`url-${provider}`} name="baseUrl" type="url" required={nativeProvider} maxLength={2000} defaultValue={editAccount?.baseUrl ?? ''} placeholder={urlExamples[provider]} /></label>
        <p className="cc-note">这里只填写环境变量名称，不填写密钥。请在服务启动环境配置相应变量，修改环境后重启服务。CLI 的 API 认证使用所选服务与模型，不回退到官方登录。</p>
      </>}
      <footer><button className="cc-button-primary" disabled={saving}>{saving ? '保存中…' : '保存账户'}</button>{editAccount && !projectAccount && <button type="button" disabled={saving} onClick={() => void remove('accounts')}>删除账户</button>}</footer>
      {editAccount && <section className="cc-account-observation"><h4>连接与身份</h4><button type="button" disabled={probing} onClick={() => void probeAccount(editAccount.id)}>{probing ? '正在探测…' : '检查账户与模型'}</button><p>配置：{projectAccount ? '独立项目登录目录' : editAccount.auth === 'cli' ? '沿用本机官方登录' : data.accounts.find(a => a.id === editAccount.id)?.configured ? '密钥引用已配置' : '密钥引用未配置'}</p><p>连接：{editObservation?.connection ?? '未知'} · 安装：{editObservation ? editObservation.installed ? editObservation.version ?? '已安装' : '未检测到' : '未知'}</p><p>身份：{editObservation?.identity.state === 'authenticated' ? editObservation.identity.label ?? '官方 CLI 已认证' : editObservation?.identity.state === 'not_authenticated' ? '尚未认证' : '未知'}</p><p>最近调用：{editObservation?.latestInvocation ? `${statusNames[editObservation.latestInvocation.status]} · ${editObservation.latestInvocation.at}` : '此账户版本暂无调用证据'}</p><p>额度：{editObservation?.quota.state === 'known' ? editObservation.quota.windows?.map(w => `${w.name} 已用 ${w.usedPercent}%`).join('；') : '未知'}</p><p className="cc-note">{editObservation?.checkedAt} {editObservation?.reason}</p>{editAccount.auth==='cli' && !projectAccount && <p className="cc-note">普通官方 CLI 账户沿用个人终端登录。</p>}</section>}
    </form></div>}
  </Modal>;
}

function InputAudit({ invocationId, manifest }: { invocationId: string; manifest?: InputManifest }) {
  const [payload, setPayload] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const manifestRef = useRef(manifest?.id);
  manifestRef.current = manifest?.id;
  useEffect(() => { setPayload(undefined); setError(''); }, [manifest?.id]);
  async function loadPayload() {
    if (!manifest) return;
    setBusy(true); setError('');
    try {
      const result = await read<{ manifest: InputManifest; prompt: string }>(`${API}/invocations/${encodeURIComponent(invocationId)}/input`);
      if (manifestRef.current !== manifest.id) return;
      if (result.manifest.id !== manifest.id || result.manifest.renderDigest !== manifest.renderDigest) throw new Error('输入记录已变化，请刷新会话后再查看。');
      setPayload(result.prompt);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(false); }
  }
  if (!manifest) return <p className="cc-note">此执行尚无输入清单。历史执行未捕获的内容不会事后重建为原始输入。</p>;
  return <div className="cc-input-audit" data-manifest-id={manifest.id}>
    <p className="cc-note">记录平台准备的输入，不代表承载已经接受或模型已读。</p>
    <dl><dt>输入版本 / 截止点</dt><dd>{manifest.inputRevision} / {manifest.historyCutoff}</dd><dt>输入预算（估算）</dt><dd>{manifest.budget.usedEstimatedTokens} / {manifest.budget.maxEstimatedTokens} tokens · {manifest.budget.method}</dd><dt>渲染策略 / 阶段</dt><dd>{manifest.renderVersion} · 平台输入</dd><dt>内容摘要值</dt><dd>{manifest.renderDigest}</dd></dl>
    <ul className="cc-input-items">{manifest.items.map((item, index) => <li key={`${item.kind}-${item.reference}-${index}`} className={item.representation === 'omitted' ? 'cc-input-omitted' : ''}>
      <div><strong>{({ source: '本次请求', request: '本次请求', current_request: '本次请求', trigger: '本次请求', history: '相关历史', identity: '成员身份', roster: '协作成员', caller: '准确请求者', instructions: '成员职责', task: '普通任务与准确执行绑定', context: '背景材料', background: '背景材料' } as Record<string, string>)[item.kind] ?? item.kind}</strong><span>{item.representation === 'omitted' ? '已省略' : item.complete ? '完整' : '部分 / 引用'}</span></div>
      <code>{item.reference}</code><small>{item.characters} 字符 · {item.representation}</small>{item.reason && <p>{item.reason}</p>}
      {item.visibilityOnly && <div className="cc-source-responsibility" data-source-id={item.sourceResponsibility?.sourceId}>
        <p>此条目仅记录背景可见性；是否另行全文纳入，请查看本轮准确请求与输入归并记录。</p>
        {item.sourceResponsibility ? <><code>来源 {item.sourceResponsibility.sourceId} · 版本 {item.sourceResponsibility.sourceRevision}</code><small>输入冻结时的原投递责任 · 目标：{item.sourceResponsibility.requestedTargets.join('、')}</small>
          {item.sourceResponsibility.deliveries.map(delivery => <div key={delivery.deliveryId} className="cc-responsibility-delivery"><span>{delivery.memberId} · {statusNames[delivery.status] ?? delivery.status}</span>
            {(delivery.status === 'pending' || delivery.status === 'held') && <small>仍由此原投递负责{delivery.holdReason ? `：${delivery.holdReason}` : '，尚未交给执行'}</small>}
            {delivery.consumptions.map(consumption => <code key={consumption.id}>既有消费 → 回复 {consumption.responseId}</code>)}
          </div>)}</> : <small>{item.responsibilityEvidence === 'not_applicable' ? '此背景不关联来源投递。' : '历史投递责任未捕获，无法核验当时状态；不按当前状态重建。'}</small>}
      </div>}
    </li>)}</ul>
    <button type="button" className="cc-text-button" onClick={() => { if (payload !== undefined) setPayload(undefined); else void loadPayload(); }} disabled={busy}>{busy ? '读取输入…' : payload === undefined ? '查看本次平台输入' : '收起平台输入'}</button>
    {error && <p className="cc-operation-note cc-operation-error" role="alert">{error}</p>}
    {payload !== undefined && <pre className="cc-input-payload" tabIndex={0} aria-label="本次平台输入正文">{payload}</pre>}
  </div>;
}

function ExecutionPanel({ detail, members, command, refresh, cancelling, operating, notices, onCancel, onReconcile, onRecheck, focusInvocationId, visible = true }: {
  command: WorkbenchCommand; refresh: () => Promise<void>; visible?: boolean; focusInvocationId?: string; detail?: ConversationDetail; members: Member[]; cancelling?: string; operating?: string; notices: Record<string, string>;
  onCancel: (id: string) => void; onReconcile: (run: CollaborationInvocation) => void; onRecheck: (delivery: Delivery) => void;
}) {
  const executionRoot = useRef<HTMLDivElement>(null);
  const locatedInvocation = useRef<string | undefined>(undefined);
  useEffect(() => { if (!visible || !focusInvocationId || locatedInvocation.current === focusInvocationId) return; const frame = requestAnimationFrame(() => { const card = Array.from(executionRoot.current?.querySelectorAll<HTMLDetailsElement>('.cc-execution') ?? []).find(e => e.dataset.invocationId === focusInvocationId); if (card) { locatedInvocation.current = focusInvocationId; card.open = true; card.scrollIntoView({ block: 'nearest' }); } }); return () => cancelAnimationFrame(frame); }, [focusInvocationId, visible]);
  if (detail && focusInvocationId) detail = { ...detail, invocations: detail.invocations.filter(i => i.id === focusInvocationId), deliveries: [], nativeSessions: detail.nativeSessions?.filter(s => s.id === detail!.invocations.find(i => i.id === focusInvocationId)?.sessionPlan?.bindingId) };

  const pending = detail?.deliveries.filter(d => d.status === 'pending' || d.status === 'held') ?? [];
  const running = detail?.invocations.filter(active) ?? [];
  const uncertainRuns = detail?.invocations.filter(uncertain) ?? [];
  const name = (id: string) => members.find(m => m.id === id)?.name ?? id;
  const recovery = (run: CollaborationInvocation) => detail?.recoveryChecks?.filter(check => check.invocationId === run.id).at(-1);
  const reconcileButton = (run: CollaborationInvocation) => <button type="button" className="cc-text-button cc-reconcile-button" data-invocation-id={run.id} onClick={() => { if (!operating) onReconcile(run); }} aria-disabled={!!operating}><Icon name="refresh" size={12} />{operating === run.id ? '正在核查…' : '核查原执行'}</button>;
  return <div ref={executionRoot}>
    <section className="cc-monitor-section"><div className="cc-section-title"><h3>当前执行</h3><span>{running.length}</span></div>
      {running.length ? running.map(run => <div className="cc-run-card" key={run.id}><div><strong>{name(run.memberId)}</strong><Status status={runDisplayStatus(run, detail)} /></div><p>{run.blockedReason || (run.acceptance === 'accepted' ? '运行时已确认接受输入' : '输入已分配，等待运行时证据')}</p><button className="cc-text-button" onClick={() => onCancel(run.id)} disabled={cancelling === run.id || run.status === 'cancel_requested'}><Icon name="stop" size={12} />{run.status === 'cancel_requested' ? '已请求停止' : '停止本次执行'}</button></div>) : <p className="cc-panel-empty">当前没有正在执行的成员。</p>}
    </section>
    <section className="cc-monitor-section"><div className="cc-section-title"><h3>等待投递</h3><span>{pending.length}</span></div>
      {pending.length ? pending.map(delivery => {
        const source = detail?.sources.find(s => s.id === delivery.sourceId);
        const check = detail?.holdRechecks?.filter(c => c.deliveryId === delivery.id).at(-1);
        return <div className="cc-queue-item" key={delivery.id}><span className="cc-queue-dot" /><div><strong>{name(delivery.memberId)}</strong><small>{source?.kind === 'a2a_failure' ? '失败回报' : source?.kind === 'a2a' ? '成员协作请求' : '会话消息'}</small><p>{delivery.holdReason || source?.content}</p><Status status={delivery.status} />
          {delivery.status === 'held' && !delivery.handoffId && <button type="button" className="cc-text-button cc-recheck-button" data-delivery-id={delivery.id} onClick={() => onRecheck(delivery)} disabled={!!operating}><Icon name="refresh" size={12} />{operating === delivery.id ? '正在重验…' : '重新检查投递条件'}</button>}
          {(notices[delivery.id] || check) && <div className="cc-operation-note" role="status">{notices[delivery.id] || `${check?.outcome === 'pending' ? '投递条件已满足' : '仍暂缓投递'}：${check?.reason}`}</div>}
        </div></div>;
      }) : <p className="cc-panel-empty">新消息和成员请求会在这里等待可用的执行机会。</p>}
    </section>
    {uncertainRuns.length > 0 && <section className="cc-monitor-section cc-uncertain"><div className="cc-section-title"><h3>需要核查</h3><span>{uncertainRuns.length}</span></div><p>原执行的结果或退出证据尚不完整。核查读取已有执行证据，不会重新发送任务。</p>{uncertainRuns.map(run => {
      const check = recovery(run);
      return <div key={run.id}><strong>{name(run.memberId)}</strong><small>{run.error || '等待准确的运行证据'}</small><code>{short(run.id)}</code>{reconcileButton(run)}
        {(notices[run.id] || check) && <p className="cc-operation-note" role="status">{notices[run.id] || `${recoveryNames[check!.resolution]}：${check!.reason}`}</p>}
      </div>;
    })}</section>}
    {!!detail?.nativeSessions?.length && <section className="cc-monitor-section cc-session-chain"><div className="cc-section-title"><h3>成员原生会话链</h3><span>{detail.nativeSessions.length}</span></div>
      <p className="cc-note">各成员独立保存原生历史。续接沿用既有上下文；不代表可向运行中的执行追加输入。</p>
      {[...detail.nativeSessions].reverse().map(session => <details key={session.id} data-session-id={session.id}><summary>{name(session.memberId)} · 第 {session.sequence} 代 · {session.status === 'ready' ? '可续接' : session.status === 'sealed' ? '已封存' : '本轮使用中'}</summary>
        <p>{session.reason}</p><dl><dt>运行版本</dt><dd>{session.runtimeVersion || '未知'}</dd><dt>原生身份</dt><dd>{session.nativeSessionId || '尚未取得'}</dd><dt>模型 / 账户</dt><dd>{session.model || '默认'} / {session.accountId} · 修订 {session.accountRevision}</dd><dt>上一代绑定</dt><dd>{session.previousBindingId || '首代'}</dd><dt>最近历史锚点</dt><dd>{session.anchor || '未知'}</dd></dl>
      </details>)}
    </section>}
    <section className="cc-monitor-section"><div className="cc-section-title"><h3>执行记录</h3><span>{detail?.invocations.length ?? 0}</span></div>
      {detail?.invocations.length ? [...detail.invocations].reverse().map(run => {
        const batch = detail.batches.find(b => b.id === run.batchId);
        const source = detail.sources.find(s => s.id === batch?.sourceId);
        const evidence = detail.evidence.filter(e => e.invocationId === run.id);
        const response = detail.responses.find(r => r.id === run.responseId);
        const contract = detail.contracts?.find(c => c.id === run.contractId);
        const manifest = detail.inputManifests?.find(m => m.invocationId === run.id);
        const routing = detail.routingDecisions?.find(r => r.id === source?.routingDecisionId);
        const check = recovery(run);
        return <details className="cc-execution" key={run.id} data-invocation-id={run.id}><summary><div><strong>{name(run.memberId)}</strong><small>{date(run.createdAt)} · {batch?.mode === 'parallel' ? '多人并行' : '单成员执行'}</small></div><Status status={runDisplayStatus(run, detail)} warning={uncertain(run)} /></summary><div className="cc-execution-body">
          {(run.error || run.blockedReason) && <p className="cc-execution-error">{run.blockedReason || run.error}</p>}
          <RuntimeIdentity detail={detail} run={run} />
          <ProjectGatewaySummary run={run} evidence={evidence} />
          <NativeProjectActivity command={command} refresh={refresh} detail={detail} run={run} />
          <dl><dt>执行身份</dt><dd>{run.id}</dd><dt>输入接受</dt><dd>{run.acceptance === 'accepted' ? '已确认接受' : run.acceptance === 'not_accepted' ? '明确未接受' : '未知'}</dd><dt>退出状态</dt><dd>{run.teardown === 'confirmed' ? '已确认' : '尚未确认'}</dd><dt>会话连续性</dt><dd>{run.continuity === 'resumed' ? '已恢复原生会话' : run.continuity === 'fresh' ? '新建原生会话' : '尚未确认'}</dd>
            {run.nativeSessionId && <><dt>原生会话</dt><dd>{run.nativeSessionId}</dd></>}{run.nativeTurnId && <><dt>原生轮次</dt><dd>{run.nativeTurnId}</dd></>}
            {run.sessionPlan && <><dt>会话选择</dt><dd>{({ fresh: '首次新建', resume: '请求续接', replace: '重建新代', unsupported: '不支持续接' })[run.sessionPlan.mode]}：{run.sessionPlan.reason}</dd></>}
            <dt>承担输入</dt><dd>{response?.inputSourceIds.map(short).join('、') || '—'}</dd>
            <dt>准确请求者</dt><dd>{manifest?.caller ? `${name(manifest.caller.memberId)} · ${manifest.caller.invocationId}` : source?.authorMemberId && source.parentInvocationId ? `${name(source.authorMemberId)} · ${source.parentInvocationId}` : source?.kind === 'user' ? '用户输入' : '未记录准确调用者'}</dd>
            <dt>路由依据</dt><dd>{routing ? routingNames[routing.reason] ?? routing.reason : source?.kind === 'a2a' ? '成员结构化协作请求' : source?.kind === 'mention' ? '串行回复的有效行首点名' : source?.kind === 'a2a_failure' ? '准确调用者的失败回报' : '历史记录未捕获路由决定'}</dd>
          </dl>
          <div className="cc-native-usage"><strong>承载报告用量</strong><p className="cc-note">{run.usage ? `${run.usage.scope === 'invocation' ? '本次 CLI 执行' : '最后一次模型请求（非整轮合计）'} · ${run.usage.source}` : '未取得原生用量；未知不记为零。'}</p><dl>
            <dt>输入 / 输出 tokens</dt><dd>{run.usage?.inputTokens ?? '未知'} / {run.usage?.outputTokens ?? '未知'}</dd><dt>缓存读取 / 写入</dt><dd>{run.usage?.cachedInputTokens ?? '未知'} / {run.usage?.cacheWriteInputTokens ?? '未知'}</dd><dt>原生报告成本（USD）</dt><dd>{run.usage?.costUsd !== undefined ? `$${run.usage.costUsd.toFixed(6)}（非供应商账单）` : '未知'}</dd>
          </dl></div>
          <h4>本次冻结规则</h4>{contract ? <dl className="cc-contract-audit"><dt>行为 / 上下文</dt><dd>{contract.behaviorVersion} / {contract.contextPolicyVersion}</dd><dt>路由 / 工具</dt><dd>{contract.routingPolicyVersion} / {contract.toolPolicyVersion}</dd><dt>承载能力</dt><dd>{contract.adapterCapabilityVersion}</dd><dt>成员与账户</dt><dd>{contract.memberSnapshot.name} · {contract.accountMetadataSnapshot.name}</dd><dt>历史截止点</dt><dd>{contract.historyCutoff}</dd></dl> : <p className="cc-note">历史执行未保存此版本的契约快照。</p>}
          <h4>本轮材料</h4><InputAudit invocationId={run.id} manifest={manifest} />
          {(check || notices[run.id]) && <div className="cc-recovery-result"><h4>最近核查</h4><p className="cc-operation-note" role="status">{notices[run.id] || `${recoveryNames[check!.resolution]}：${check!.reason}`}</p>{check && <small>{date(check.createdAt)} · {check.observation.state === 'unsupported' ? '承载暂不支持此项核查' : check.observation.state === 'unknown' ? '证据仍不充分' : '基于原执行观察'}</small>}</div>}
          {uncertain(run) && reconcileButton(run)}
          <h4>真实运行证据 · {evidence.length}</h4>{evidence.length ? evidence.map(e => <details className="cc-evidence" key={e.id}><summary>{executionInputEvidenceLabel(e,run) ?? evidenceNames[e.kind] ?? e.kind}<time>{date(e.createdAt)}</time></summary><pre>{JSON.stringify(e.detail, null, 2)}</pre></details>) : <p className="cc-note">尚无承载回执。执行记录本身不代表模型已经接受输入。</p>}
        </div></details>;
      }) : <p className="cc-panel-empty">每次执行的输入、状态和运行证据都会保留。</p>}
    </section>
  </div>;
}

type RoomRoster = Pick<Conversation, 'memberIds' | 'defaultMemberId'>;

function ConversationSettings({ conversation, members, onSave, onClose }: { conversation: RoomRoster; members: Member[]; onSave: (memberIds: string[], defaultMemberId: string) => Promise<void>; onClose: () => void }) {
  const [selected, setSelected] = useState(conversation.memberIds);
  const [defaultMember, setDefaultMember] = useState(conversation.defaultMemberId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const available = members.filter(member => member.enabled && !member.deletedAt || selected.includes(member.id));
  const [query, setQuery] = useState('');
  const needle = query.trim().toLocaleLowerCase();
  const visible = available.filter(member => member.name.toLocaleLowerCase().includes(needle));
  const additions = visible.filter(member => !selected.includes(member.id)).map(member => member.id);
  const overflow = selected.length + additions.length > MAX_ROOM_MEMBERS;
  function select(next: string[]) {
    setSelected(next);
    if (!next.includes(defaultMember)) setDefaultMember(next[0] ?? '');
    setError('');
  }
  const save = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try { await onSave(selected, defaultMember); onClose(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <Modal title="选择会话成员" onClose={busy ? () => {} : onClose}>
    <form className="cc-conversation-settings" onSubmit={save}>
      <input type="search" aria-label="搜索成员名称" placeholder="搜索成员名称" value={query}
        onChange={event => setQuery(event.target.value)} />
      <div className="cc-roster-actions">
        <span aria-live="polite">已选 {selected.length} / {available.length} 位</span>
        <button type="button" disabled={busy || !additions.length || overflow}
          onClick={() => select([...selected, ...additions])}>全选当前结果</button>
        <button type="button" disabled={busy || !selected.length} onClick={() => select([])}>清空</button>
      </div>
      {available.length > MAX_ROOM_MEMBERS && <p className="cc-note">每个会话最多 {MAX_ROOM_MEMBERS} 位成员</p>}
      <div className="cc-roster-grid" role="group" aria-label="参与成员">
        {visible.map(member => <label className="cc-checkbox" key={member.id}>
          <input type="checkbox" checked={selected.includes(member.id)} disabled={busy || !selected.includes(member.id) && selected.length >= MAX_ROOM_MEMBERS}
            onChange={() => select(selected.includes(member.id) ? selected.filter(id => id !== member.id) : [...selected, member.id])} />
          <Avatar member={member} small /><span>{member.name}{!member.enabled && <small> · 已停用</small>}</span>
        </label>)}
        {!visible.length && <p role="status">没有匹配的成员</p>}
      </div>
      <label>默认接收人<select value={defaultMember} onChange={e => setDefaultMember(e.target.value)} required disabled={busy || !selected.length}>
        {!selected.length && <option value="">请先选择一位成员</option>}
        {members.filter(member => selected.includes(member.id)).map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select></label>
      <p className="cc-note">首条消息没有 @ 成员时，由默认接收人先回应。</p>
      {error && <p className="cc-form-error" role="alert">{error}</p>}
      <footer><button type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="cc-button-primary" disabled={busy || !selected.length || selected.length > MAX_ROOM_MEMBERS}>{busy ? '保存中…' : `确定（${selected.length}）`}</button></footer>
    </form></Modal>;
}

export default function CollaborationApp() {
  const [data, setData] = useState<CollaborationBootstrap>();
  const [detail, setDetail] = useState<ConversationDetail>();
  const [selected, setSelected] = useState<string>();
  const [importing,setImporting]=useState(false);
  const importTrigger=useRef<HTMLButtonElement>(null);
  type ComposerDraft = ObligationComposerDraft;
  const savedDrafts = useRef(new Map<string | undefined, ComposerDraft>());
  const supplementDrafts=useRef(new ObligationSupplementDrafts());
  const [supplement,setSupplement]=useState<ObligationSupplementTarget>();
  const supplementOrigins=useRef(new Map<string,HTMLButtonElement>());
  const obligationDrafts = useRef(new ObligationDraftStore());
  function dismissImport(){setImporting(false);requestAnimationFrame(()=>importTrigger.current?.focus({preventScroll:true}));}
  const draftId=useRef<string>(crypto.randomUUID());
  const [draft, setDraftValue] = useState('');
  const [attachments, setAttachmentsValue] = useState<DraftAttachment[]>([]);
  const [replyTo, setReplyToValue] = useState<string>();
  const [privateTo, setPrivateToValue] = useState<string[]>([]), [showDeleted, setShowDeleted] = useState(false);
  const [responsibilityGuard,setResponsibilityGuardValue]=useState(false);
  // Every edit has its own identity, even if a user later types the same text again.
  const setDraft=useCallback<Dispatch<SetStateAction<string>>>(value=>{draftId.current=crypto.randomUUID();setDraftValue(value);},[]);
  const setAttachments=useCallback<Dispatch<SetStateAction<DraftAttachment[]>>>(value=>{draftId.current=crypto.randomUUID();setAttachmentsValue(value);},[]);
  const setReplyTo=useCallback<Dispatch<SetStateAction<string|undefined>>>(value=>{draftId.current=crypto.randomUUID();setReplyToValue(value);},[]);
  const setPrivateTo=useCallback<Dispatch<SetStateAction<string[]>>>(value=>{draftId.current=crypto.randomUUID();setPrivateToValue(value);},[]);
  const setResponsibilityGuard=useCallback((value:boolean)=>{draftId.current=crypto.randomUUID();setResponsibilityGuardValue(value);},[]);
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(false);
  const [sending, setSending] = useState(false);
  const busyComposer = useRef(false);
  const [saving, setSaving] = useState(false);
  const [settings, setSettings] = useState(false);
  const [conversationSettings, setConversationSettings] = useState(false);
  const [draftRoster, setDraftRoster] = useState<RoomRoster>();
  const folderButton = useRef<HTMLButtonElement>(null);
  const [folderDialog, setFolderDialog] = useState<{conversationId: string; choice: DirectoryChoice}>();
  const [folderApplying, setFolderApplying] = useState(false);
  function closeFolder() {
    if (folderApplying) return;
    const origin = folderDialog?.conversationId;
    setFolderDialog(undefined);
    requestAnimationFrame(() => { if (selectedRef.current === origin) folderButton.current?.focus({preventScroll:true}); });
  }
  const folderCreation = useRef<{version:number;requestId:string;roster:string;title:string} | undefined>(undefined);
  const rosterTrigger = useRef<HTMLButtonElement|null>(null);
  function openRoster(button:HTMLButtonElement) { rosterTrigger.current=button;setConversationSettings(true); }
  function closeRoster() {
    setConversationSettings(false);
    requestAnimationFrame(()=>rosterTrigger.current?.focus({preventScroll:true}));
  }
  const [sidebar, setSidebar] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width:760px)').matches);
  const [folded, setFolded] = useState(() => { try { return localStorage.getItem('hydra.sidebar.folded') === '1'; } catch { return false; } });
  const sidebarVisible = narrow ? sidebar : !folded;
  const restoreNav = useRef<HTMLButtonElement>(null), foldNav = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const media = matchMedia('(max-width:760px)');
    const update = () => { setNarrow(media.matches); setSidebar(false); };
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  function toggleNav(show:boolean) {
    const pane = log.current, first = pane && Array.from(pane.querySelectorAll('article[id]')).find(el => el.getBoundingClientRect().bottom > pane.getBoundingClientRect().top);
    const y = first?.getBoundingClientRect().top, bottom = atBottom.current;
    if (narrow) setSidebar(show);
    else { setFolded(!show); try { localStorage.setItem('hydra.sidebar.folded', show ? '0' : '1'); } catch {} }
    requestAnimationFrame(() => {
      if (pane && !narrow) {
        if (bottom) pane.scrollTop = pane.scrollHeight;
        else if (first && y !== undefined) pane.scrollTop += first.getBoundingClientRect().top - y;
      }
      (show ? foldNav : restoreNav).current?.focus({preventScroll:true});
    });
  }
  const [workspaceOpen, setWorkspaceOpen] = useState(false), [workspaceRequest, setWorkspaceRequest] = useState<WorkspaceRequest>();
  const workspaceSequence = useRef(0);
  const [library, setLibrary] = useState(false);
  const [libraryTarget, setLibraryTarget] = useState<string>();

  const [query, setQuery] = useState('');
  const [cancelling, setCancelling] = useState<string>();
  const [operating, setOperating] = useState<string>();
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [operationResult, setOperationResult] = useState('');
  const [routePreview, setRoutePreview] = useState<{ content: string; conversationId: string; routing?: RoutingDecision; error?: string }>();
  const selectedRef = useRef<string | undefined>(undefined);
  const selectionMade = useRef(false);
  const csrf = useRef('');
  const sync = useRef<ReturnType<typeof startWorkbenchSync> | undefined>(undefined);
  const [runtimeCheck, setRuntimeCheck] = useState<RuntimeCheck>('pending');
  const [syncError, setSyncError] = useState('');
  const requestVersion = useRef(0);
  const mounted = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const messageWindow = useRef<MessageWindowHandle>(null);
  const atBottom = useRef(true);
  const focusRevision = useRef(0);
  type PendingMessage = FrozenComposerMessage;
  type SendNotice={kind:'unconfirmed'|'refresh_failed'|'send_failed';draftId:string;pending:PendingMessage;response:unknown;message:string};
  const [sendNotices,setSendNotices]=useState<Record<string,SendNotice>>({});
  const [confirmingSend,setConfirmingSend]=useState<string>();
  const sendNoticesRef=useRef(sendNotices);sendNoticesRef.current=sendNotices;
  const pendingMessages = useRef(new Map<string | undefined, PendingMessage>());
  const pendingOperations = useRef(new Map<string, RecoveryRequest | { requestId: string; expectedDeliveryRevision: number; expectedSourceRevision: number }>());

  const windowStart = useRef<number | undefined>(undefined);
  const paging = useRef<{ room:string; target?:string; anchor?:HTMLElement; top?:number; focus:boolean; from?:number; origin:Element|null } | undefined>(undefined);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [audit, setAudit] = useState<ConversationDetail>();
  const [auditError, setAuditError] = useState('');
  // Only the opened workbench needs full input manifests and audit records.
  useEffect(() => {
    setAuditError('');
    if (!workspaceOpen || !selected || detail?.conversation.id !== selected) {
      setAudit(undefined);
      return;
    }
    const request = new AbortController();
    void read<ConversationDetail>(`${API}/conversations/${encodeURIComponent(selected)}`, request.signal)
      .then(result => { if (!request.signal.aborted) setAudit(result); })
      .catch(error => { if (!request.signal.aborted) { setAudit(undefined); setAuditError(error.message); } });
    return () => request.abort();
  }, [workspaceOpen, selected, detail]);
  const chatWindow = useRef<ConversationDetail | undefined>(undefined);
  const detailRead = useRef<AbortController | undefined>(undefined);
  const retryDetail = useRef(false);
  const loadDetail = useCallback(async (id: string) => {
    const version = ++requestVersion.current;
    sync.current?.cancelProgress();
    detailRead.current?.abort();
    const request = detailRead.current = new AbortController();
    const current = () => mounted.current && !request.signal.aborted && selectedRef.current === id && version === requestVersion.current;
    retryDetail.current = false;
    try {
      const params = new URLSearchParams();
      const from = paging.current?.from ?? windowStart.current;
      if (from) params.set('from',String(from));
      if (paging.current?.target) params.set('anchor',paging.current.target);
      const value = await read<ConversationDetail>(`${API}/conversations/${encodeURIComponent(id)}/chat${params.size ? '?' + params : ''}`, request.signal);
      if (current()) {
        if (paging.current) windowStart.current = value.chatPage?.from;
        chatWindow.current = value;
        setDetail(value);
      }
    } catch (cause) {
      if (current()) {
        if (paging.current) {
          paging.current = undefined;
          setLoadingEarlier(false);
        } else retryDetail.current = true;
        throw cause;
      }
    } finally {
      if (detailRead.current === request) detailRead.current = undefined;
    }
  }, []);
  function loadEarlier(target?: string) {
    if (!selected || !detail || paging.current || (!target && !detail.chatPage?.nextFrom)) return;
    const pane = log.current;
    const anchor = pane && Array.from(pane.querySelectorAll<HTMLElement>('article[id]')).find(item =>
      item.getBoundingClientRect().bottom > pane.getBoundingClientRect().top);
    const focus = document.activeElement?.classList.contains('cc-load-earlier') ?? false;
    atBottom.current = false;
    if (!target && anchor) messageWindow.current?.retain(anchor);
    paging.current = {room:selected,target,anchor:anchor ?? undefined,focus,origin:document.activeElement,
      top:anchor && pane ? anchor.getBoundingClientRect().top-pane.getBoundingClientRect().top : undefined,
      from:target ? undefined : detail.chatPage?.nextFrom};
    setLoadingEarlier(true);
    setError('');
    void loadDetail(selected).catch(e => setError(e.message));
  }
  useLayoutEffect(() => {
    const pending = paging.current;
    if (!pending || !detail || detail.conversation.id !== pending.room) return;
    paging.current = undefined;
    setLoadingEarlier(false);
    const {target,anchor,top,focus} = pending;
    if (target) {
      messageWindow.current?.reveal(target, canRestoreObligationFocus(pending.origin, document.activeElement, document.body, true));
    } else if (anchor?.isConnected && log.current && top !== undefined) {
      log.current.scrollTop += anchor.getBoundingClientRect().top - log.current.getBoundingClientRect().top - top;
      if (focus && canRestoreObligationFocus(pending.origin,document.activeElement,document.body)) anchor.focus({preventScroll:true});
    }
  }, [detail]);
  const currentDraft = useRef<ComposerDraft>({ draftId:draftId.current,draft, attachments, privateTo, replyTo,responsibilityGuard });
  currentDraft.current = { draftId:draftId.current,draft, attachments, privateTo, replyTo,responsibilityGuard,supplement };
  function captureComposer():ComposerDraft {
    const input=textarea.current;
    return {...currentDraft.current,...(input&&{selection:{start:input.selectionStart,end:input.selectionEnd,direction:input.selectionDirection}})};
  }
  function applyComposer(next:ComposerDraft,room:string,focus=false) {
    draftId.current=next.draftId;currentDraft.current=next;
    setDraftValue(next.draft);setAttachmentsValue(next.attachments);setPrivateToValue(next.privateTo);setReplyToValue(next.replyTo);
    setResponsibilityGuardValue(next.responsibilityGuard);setSupplement(next.supplement);
    requestAnimationFrame(()=>{
      if(selectedRef.current!==room || draftId.current!==next.draftId)return;
      const input=textarea.current;if(!input)return;
      if(focus)input.focus({preventScroll:true});
      if(next.selection)input.setSelectionRange(next.selection.start,next.selection.end,next.selection.direction);
    });
  }
  function beginSupplement(target:ObligationSupplementTarget,origin:HTMLButtonElement) {
    if(busyComposer.current || selectedRef.current!==target.conversationId)return;
    supplementOrigins.current.set(JSON.stringify([target.conversationId,target.rootId]),origin);
    const next=supplementDrafts.current.begin(target.conversationId,captureComposer(),target,()=>crypto.randomUUID());
    applyComposer(next,target.conversationId,true);
  }
  function cancelSupplement() {
    const room=selectedRef.current,current=captureComposer();
    if(!room || !current.supplement || busyComposer.current)return;
    const target=current.supplement,origin=supplementOrigins.current.get(JSON.stringify([room,target.rootId]));
    applyComposer(supplementDrafts.current.cancel(room,current),room);
    requestAnimationFrame(()=>{if(selectedRef.current===room){
      if(origin?.isConnected)origin.focus({preventScroll:true});
      else document.querySelector<HTMLElement>(`[data-obligation-id="${CSS.escape(target.rootId)}"] > details > summary`)?.focus({preventScroll:true});
    }});
  }
  function quoteMessage(message:ConversationDetail['messages'][number]) {
    const room=selectedRef.current;
    if(room && currentDraft.current.supplement && !busyComposer.current) {
      const normal=supplementDrafts.current.cancel(room,captureComposer());
      applyComposer({...normal,draftId:crypto.randomUUID(),replyTo:message.id,
        ...(message.visibility?.kind==='private'&&!message.visibility.revealedAt?{privateTo:message.visibility.memberIds}:{})},room,true);
      return;
    }
    setReplyTo(message.id);
    if(message.visibility?.kind==='private'&&!message.visibility.revealedAt)setPrivateTo(message.visibility.memberIds);
    textarea.current?.focus();
  }
  const choose = useCallback((id?: string) => {
    const previous = {...currentDraft.current,...(textarea.current&&{selection:{start:textarea.current.selectionStart,end:textarea.current.selectionEnd,direction:textarea.current.selectionDirection}})};
    if (previous.draft || previous.attachments.length || previous.replyTo || previous.privateTo.length || previous.responsibilityGuard || previous.supplement) savedDrafts.current.set(selectedRef.current, previous);
    else savedDrafts.current.delete(selectedRef.current);
    sync.current?.cancelProgress();
    chatWindow.current = undefined;
    detailRead.current?.abort();
    retryDetail.current = false;
    windowStart.current = undefined;
    paging.current = undefined;
    setLoadingEarlier(false);
    setAudit(undefined);
    selectedRef.current = id; selectionMade.current = true; requestVersion.current++;
    setFolderDialog(undefined); setFolderApplying(false); setWorkspaceOpen(false); setConversationSettings(false); setLibrary(false); setLibraryTarget(undefined); setSelected(id); setDetail(undefined); setSidebar(false); setError(''); setOperationResult('');
    atBottom.current = true;
    const saved = savedDrafts.current.get(id);
    const next=saved??{draftId:crypto.randomUUID(),draft:'',attachments:[],privateTo:[],responsibilityGuard:false};
    draftId.current=next.draftId;currentDraft.current=next;
    setDraftValue(next.draft);setAttachmentsValue(next.attachments);setPrivateToValue(next.privateTo);setReplyToValue(next.replyTo);setResponsibilityGuardValue(next.responsibilityGuard);
    setSupplement(next.supplement);
    requestAnimationFrame(()=>{if(selectedRef.current===id && draftId.current===next.draftId && next.selection)
      textarea.current?.setSelectionRange(next.selection.start,next.selection.end,next.selection.direction);});
    if(saved)savedDrafts.current.delete(id);
    setSyncError('');
    if (id) void loadDetail(id).catch(e => setSyncError(e.message));
  }, [loadDetail]);
  const refresh = useCallback(async () => { await sync.current?.refresh(); }, []);
  useEffect(() => {
    mounted.current = true;
    const session = sync.current = startWorkbenchSync({
      read, online: setOnline, runtimeCheck: setRuntimeCheck, error: setSyncError,
      selection: () => selectedRef.current, retryDetail: () => retryDetail.current,
      chat() {
        if (!chatWindow.current || detailRead.current || paging.current) return;
        return { detail: chatWindow.current, replace(next) {
          chatWindow.current = next;
          setDetail(next);
        } };
      },
      snapshot(value) { csrf.current = value.csrfToken; setData(value); },
      async reload(value) {
        const first = !selectionMade.current && value.conversations.find(c => !c.archivedAt && !c.deletedAt);
        if (first) choose(first.id);
        else if (selectedRef.current) await loadDetail(selectedRef.current);
      },
    });
    return () => {
      mounted.current = false;
      session.dispose();
      sync.current = undefined;
      detailRead.current?.abort();
    };
  }, [choose, loadDetail]);
  useEffect(() => { if (atBottom.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [detail]);
  useEffect(() => {
    const content = composerRoutingContent(currentDraft.current);
    if (!selected || !content || !data?.csrfToken || sending || privateTo.length) { setRoutePreview(undefined); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetch(`${API}/conversations/${encodeURIComponent(selected)}/route-preview`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.current },
        body: JSON.stringify({ content }), signal: controller.signal,
      }).then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '暂未取得路由预览，发送时由服务端解析。');
        if (!controller.signal.aborted) setRoutePreview({ content, conversationId: selected, routing: result.routing });
      }).catch(cause => {
        if (!controller.signal.aborted) setRoutePreview({ content, conversationId: selected, error: (cause as Error).message });
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [draft, supplement, selected, data?.csrfToken, data?.eventCursor, detail?.conversation.revision, sending, privateTo]);
  async function command<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(path, { signal, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.current }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) { if (response.status === 403) await refresh(); throw new CommandError(result.error || '操作失败。', response.status, result.code); }
    return result as T;
  }
  async function configureFolder(choice: DirectoryChoice) {
    if (busyComposer.current || !data) return;
    if (selectedRef.current) { setFolderApplying(false); setFolderDialog({conversationId:selectedRef.current,choice}); return; }
    if (!newRoster.memberIds.length) { setError('请先启用一名成员。'); return; }
    const version = requestVersion.current;
    const roster = JSON.stringify(newRoster);
    if (folderCreation.current?.version !== version || folderCreation.current.roster !== roster)
      folderCreation.current = {version,requestId:crypto.randomUUID(),roster,title:draft.trim().slice(0,60) || '新的协作'};
    busyComposer.current = true; setSending(true); setError('');
    try {
      const result = await command<{conversation:Conversation}>(`${API}/conversations`, {
        title:folderCreation.current.title, ...newRoster, requestId:folderCreation.current.requestId,
      });
      if (!mounted.current || requestVersion.current !== version || selectedRef.current) return;
      const id = result.conversation.id;
      selectedRef.current = id; selectionMade.current = true;
      setSelected(id); setDraftRoster(undefined); savedDrafts.current.delete(undefined);
      const pending = pendingMessages.current.get(undefined);
      if (pending) { pendingMessages.current.set(id,pending); pendingMessages.current.delete(undefined); }
      setFolderApplying(false); setFolderDialog({conversationId:id,choice}); setSidebar(false);
      await refresh();
    } catch (e) {
      if (mounted.current && requestVersion.current === version) {
        setError((e as Error).message);
        requestAnimationFrame(() => {
          if (mounted.current && requestVersion.current === version && !selectedRef.current)
            folderButton.current?.focus({preventScroll:true});
        });
      }
    }
    finally { busyComposer.current = false; if (mounted.current) setSending(false); }
  }
  function clearSentDraft(room:string,sentDraftId:string) {
    const visible=selectedRef.current===room && draftId.current===sentDraftId;
    const sent=visible ? captureComposer() : savedDrafts.current.get(room);
    const restored=sent && supplementDrafts.current.complete(room,sentDraftId,sent);
    if(restored) {
      if(visible)applyComposer(restored,room);
      else savedDrafts.current.set(room,restored);
      return;
    }
    clearSavedSentDraft(savedDrafts.current,room,sentDraftId);
    if(selectedRef.current===room&&draftId.current===sentDraftId) {
      draftId.current=crypto.randomUUID();
      setDraftValue('');setAttachmentsValue([]);setReplyToValue(undefined);setResponsibilityGuardValue(false);
      currentDraft.current={...currentDraft.current,draftId:draftId.current,draft:'',attachments:[],replyTo:undefined,responsibilityGuard:false};
      atBottom.current=true;
    }
  }
  function clearSendNotice(room:string,requestId:string) {
    setSendNotices(old=>{if(old[room]?.pending.requestId!==requestId)return old;const next={...old};delete next[room];return next;});
  }
  async function confirmSend(room:string,notice:SendNotice) {
    if(confirmingSend)return;
    const origin=document.activeElement;setConfirmingSend(room);
    try {
      const roomDetail=await read<ConversationDetail>(`${API}/conversations/${encodeURIComponent(room)}`);
      if(notice.kind==='unconfirmed') {
        if(!readPersistedGuardReceipt(roomDetail,notice.response,room,notice.pending.content))
          throw new Error('消息已收到，但服务仍未确认责任保障。原草稿已保留，请查看原消息；不会再次发送这条请求。');
        clearSentDraft(room,notice.draftId);
        setSendNotices(old=>old[room]?.pending.requestId===notice.pending.requestId?{...old,[room]:{...old[room]!,kind:'refresh_failed',message:'责任保障已确认，正在刷新页面。'}}:old);
      }
      await refresh();
      clearSendNotice(room,notice.pending.requestId);
    } catch(cause) {
      setSendNotices(old=>old[room]?.pending.requestId===notice.pending.requestId?{...old,[room]:{...old[room]!,message:(cause as Error).message}}:old);
    } finally {
      setConfirmingSend(undefined);
      requestAnimationFrame(()=>{
        if(selectedRef.current===room&&canRestoreObligationFocus(origin,document.activeElement,document.body,true)) {
          const button=document.querySelector<HTMLButtonElement>('[data-guard-send-refresh]');
          (button??textarea.current)?.focus({preventScroll:true});
        }
      });
    }
  }
  async function send() {
    const content=draft.trim();
    if((!content&&!attachments.length)||busyComposer.current||!data||detail?.conversation.archivedAt||detail?.conversation.deletedAt)return;
    const current=captureComposer();
    if(current.supplement) {
      const target=current.supplement,root=detail?.obligations?.find(row=>row.id===target.rootId);
      if(detail?.conversation.id!==target.conversationId || !root || ['delivered','cancelled'].includes(root.state) ||
         root.owner.memberId!==target.owner.memberId || root.owner.instanceId!==target.owner.instanceId || root.owner.generation!==target.owner.generation ||
         !availableMembers.some(member=>member.id===target.owner.memberId && member.name===target.ownerName)) {
        setError('这项协作的状态或负责人已变化。补充草稿已保留，请取消补充并查看最新进度。');return;
      }
      if(privateTo.length && !privateTo.includes(target.owner.memberId)) {
        setError('补充信息的可见成员不包含负责人。请调整可见范围，或取消补充返回原草稿。');return;
      }
    }
    const snapshot:ComposerSnapshot={draftId:draftId.current,draft:supplementContent(current),attachmentIds:attachments.map(row=>row.id),
      privateTo:[...privateTo],replyTo:current.supplement?.replyTo ?? replyTo,responsibilityGuard};
    const frozenAttachments=[...attachments],origin=document.activeElement, sendFocus=focusRevision.current;
    let id=selectedRef.current;
    const priorNotice=id?sendNoticesRef.current[id]:undefined;
    if(priorNotice?.kind==='unconfirmed'&&sameComposerMessage(priorNotice.pending,snapshot))return;
    busyComposer.current=true;setSending(true);setError('');
    const noticeKey=id??'__new__';
    setSendNotices(old=>{if(old[noticeKey]?.kind!=='send_failed')return old;const next={...old};delete next[noticeKey];return next;});
    let pending=pendingMessages.current.get(id);
    if(!pending||!sameComposerMessage(pending,snapshot)) {
      pending=freezeComposerMessage(snapshot,crypto.randomUUID(),crypto.randomUUID());
      pendingMessages.current.set(id,pending);
    }
    let response:unknown,received=false,clearedDraftId:string|undefined;
    try {
      if(pending.responsibilityGuard) {
        const reason=guardUnavailableReason({supported:data.responsibilityGuard,imported:!!detail?.conversation.importedFor,privateTo:pending.privateTo,selected:id,mode:detail?.conversation.collaborationMode,loaded:detail?.conversation.id===id,content:pending.content});
        if(reason)throw new Error(reason);
      }
      if(pending.privateTo.some(target=>!availableMembers.some(member=>member.id===target)))throw new Error('私聊收件成员已变化，请先核对收件人。');
      if(!id) {
        if(!newRoster.memberIds.length)throw new Error('请先在「成员与运行时」启用一名成员。');
        const result=await command<{conversation:Conversation}>(`${API}/conversations`,{title:pending.privateTo.length?'协作会话':pending.content.slice(0,60)||'附件协作',...newRoster,requestId:pending.createId});
        id=result.conversation.id;
        if(pendingMessages.current.get(undefined)===pending)pendingMessages.current.delete(undefined);
        pendingMessages.current.set(id,pending);
        const saved=savedDrafts.current.get(undefined);
        if(isSentDraft(saved,snapshot.draftId)){savedDrafts.current.set(id,saved!);savedDrafts.current.delete(undefined);}
        if(selectedRef.current!==id&&!isSentDraft(savedDrafts.current.get(id),snapshot.draftId))savedDrafts.current.set(id,{...snapshot,attachments:frozenAttachments});
        if(!selectedRef.current&&draftId.current===snapshot.draftId){selectedRef.current=id;selectionMade.current=true;setSelected(id);setDetail(undefined);setDraftRoster(undefined);}
      }
      const attachmentIds:string[]=[];
      for(const attachment of frozenAttachments) {
        if('file' in attachment)attachmentIds.push((await uploadFile(id,attachment.file,attachment.id,attachment.mediaType)).id);
        else attachmentIds.push(attachment.id);
      }
      response=await command(`${API}/conversations/${encodeURIComponent(id)}/messages`,{
        content:pending.content,requestId:pending.requestId,attachmentIds,replyTo:pending.replyTo,
        ...(pending.privateTo.length?{privateTo:pending.privateTo}:{}),
        ...(pending.responsibilityGuard?{responsibilityGuard:true,deliveryMode:'next_turn' as const}:{})
      } satisfies SendMessage);
      received=true;
      if(pendingMessages.current.get(id)===pending)pendingMessages.current.delete(id);
      if(pending.responsibilityGuard&&!readGuardReceipt(response,id,pending.content)) {
        setSendNotices(old=>({...old,[id!]:{kind:'unconfirmed',draftId:snapshot.draftId,pending:pending!,response,message:'消息已收到，但服务未确认责任保障。原草稿已保留，请刷新确认状态；不会自动按普通消息重发。'}}));
        await refresh();return;
      }
      clearSendNotice(id,pending.requestId);clearSentDraft(id,snapshot.draftId);
      clearedDraftId=selectedRef.current===id?draftId.current:undefined;
      await refresh();
    } catch(cause) {
      if(received&&id) {
        setSendNotices(old=>old[id!]?.kind==='unconfirmed'?old:{...old,[id!]:{kind:'refresh_failed',draftId:snapshot.draftId,pending:pending!,response,message:'消息已发送，页面刷新失败。请刷新确认状态，无需重复发送。'}});
      } else setSendNotices(old=>({...old,[id??'__new__']:{kind:'send_failed',draftId:snapshot.draftId,pending:pending!,response,message:(cause as Error).message}}));
    } finally {
      busyComposer.current=false;setSending(false);
      requestAnimationFrame(()=>{
        if(focusRevision.current===sendFocus&&selectedRef.current===id&&(draftId.current===snapshot.draftId||draftId.current===clearedDraftId)&&canRestoreObligationFocus(origin,document.activeElement,document.body,true))textarea.current?.focus({preventScroll:true});
      });
    }
  }
  async function uploadFile(cid: string, file: File, requestId: string, mediaType: string) {
    const result = await command<{ result: ConversationAttachment }>(`/api/conversations/${encodeURIComponent(cid)}/attachments`, {
      requestId, name: file.name, mediaType, base64: await readBase64(file),
    });
    return result.result;
  }
  async function upload(files: File[]) {
    if (!files.length || !data || busyComposer.current) return;
    busyComposer.current = true;
    setSending(true); setError('');
    try {
      if (attachments.length + files.length > 4) throw new Error('每条消息最多添加 4 个附件。');
      files.forEach(validateFile);
      selectionMade.current = true;
      const cid = selectedRef.current;
      for (const file of files) {
        const mediaType = imageType(file), id = crypto.randomUUID();
        const item = mediaType || !cid ? { id, name:file.name, bytes:file.size, mediaType:mediaType || file.type, file } : await uploadFile(cid, file, id, file.type);
        setAttachments(old => [...old, item]);
      }
      if (cid) await refresh();
    } catch (e) { setError((e as Error).message); } finally {
      busyComposer.current = false; setSending(false);
      requestAnimationFrame(() => textarea.current?.focus({ preventScroll:true }));
    }
  }
  async function saveMember(member: Member) { setSaving(true); try { await command(`${API}/members`, { ...member, expectedRevision: member.revision ?? 0, requestId: crypto.randomUUID() }); await refresh(); } finally { setSaving(false); } }
  async function saveAccount(account: CollaborationAccount) { setSaving(true); try { await command(`${API}/accounts`, { ...account, expectedRevision: account.revision ?? 0, requestId: crypto.randomUUID() }); await refresh(); } finally { setSaving(false); } }
  async function saveConversation(memberIds: string[], defaultMemberId: string) {
    if (privateTo.some(id=>!memberIds.includes(id))) throw new Error('请先在输入框的「私聊」中调整收件成员，再将其移出会话。');
    if (!selectedRef.current) {
      if(memberIds.some(id=>!eligibleMembers.some(m=>m.id===id))) throw new Error('成员可用状态已变化，请重新选择。');
      setDraftRoster({memberIds,defaultMemberId}); pendingMessages.current.delete(undefined); return;
    }
    await command(`${API}/conversations/${encodeURIComponent(selectedRef.current)}/settings`, { memberIds, defaultMemberId }); await refresh();
  }
  async function cancel(id: string) { setCancelling(id); setError(''); try { await command(`${API}/invocations/${encodeURIComponent(id)}/cancel`, {}); await refresh(); } catch (e) { setError((e as Error).message); } finally { setCancelling(undefined); } }
  async function recoveryCommand(id: string, path: string, body: RecoveryRequest | { requestId: string; expectedDeliveryRevision: number; expectedSourceRevision: number }, kind: 'reconcile' | 'recheck') {
    if (operating) return;
    const origin = selectedRef.current;
    setOperating(id); setError(''); setOperationResult('');
    const pending = pendingOperations.current.get(id) ?? body;
    pendingOperations.current.set(id, pending);
    setNotices(value => ({ ...value, [id]: kind === 'reconcile' ? '正在读取原执行证据…' : '正在重新检查此投递…' }));
    try {
      const result = await command<{ check: RecoveryCheck | HoldRecheck }>(path, pending);
      pendingOperations.current.delete(id);
      const check = result.check;
      const label = 'resolution' in check ? recoveryNames[check.resolution] : check.outcome === 'pending' ? '投递条件已满足，等待合法调度' : '仍暂缓投递';
      setNotices(value => ({ ...value, [id]: `${label}：${check.reason}` }));
      if (selectedRef.current === origin) setOperationResult(`${label}：${check.reason}`);
      await refresh();
    } catch (cause) {
      const failure = cause as Error;
      if (failure instanceof CommandError && failure.status >= 400 && failure.status < 500) pendingOperations.current.delete(id);
      const message = failure instanceof CommandError && failure.status === 409 ? `${failure.message} 状态已变化，正在刷新；请依据最新状态再次操作。` : failure.message;
      setNotices(value => ({ ...value, [id]: message })); if (selectedRef.current === origin) setError(message);
      if (failure instanceof CommandError && failure.status === 409) await refresh().catch(() => undefined);
    } finally { setOperating(undefined); }
  }
  async function reconcile(run: CollaborationInvocation) {
    const response = detail?.responses.find(item => item.id === run.responseId);
    if (!response) { setError('尚未读取该执行的输入版本，请刷新会话后再核查。'); return; }
    await recoveryCommand(run.id, `${API}/invocations/${encodeURIComponent(run.id)}/reconcile`, {
      requestId: crypto.randomUUID(), expectedInvocationRevision: run.invocationRevision ?? 1,
      expectedCancelRevision: run.cancelRevision ?? 0, expectedInputRevision: response.inputRevision,
    }, 'reconcile');
  }
  async function recheck(delivery: Delivery) {
    const source = detail?.sources.find(item => item.id === delivery.sourceId);
    if (!source) { setError('尚未读取该投递的来源版本，请刷新会话后再重验。'); return; }
    await recoveryCommand(delivery.id, `${API}/deliveries/${encodeURIComponent(delivery.id)}/recheck`, {
      requestId: crypto.randomUUID(), expectedDeliveryRevision: delivery.revision, expectedSourceRevision: source.revision,
    }, 'recheck');
  }

  const members = data?.members ?? [];
  const eligibleMembers = members.filter(m=>m.enabled && !m.deletedAt);
  const defaults = eligibleMembers.length > MAX_ROOM_MEMBERS ? eligibleMembers.slice(0,1) : eligibleMembers;
  const draftIds = draftRoster?.memberIds.filter(id=>eligibleMembers.some(m=>m.id===id)) ?? defaults.map(m=>m.id);
  const newRoster:RoomRoster = {memberIds:draftIds,defaultMemberId:draftRoster && draftIds.includes(draftRoster.defaultMemberId) ? draftRoster.defaultMemberId : draftIds[0] ?? ''};
  const roster = selected ? detail?.conversation ?? data?.conversations.find(c=>c.id===selected) : newRoster;
  const availableMembers = eligibleMembers.filter(m=>roster?.memberIds.includes(m.id));
  const picker = useComposerMention(textarea,draft,setDraft,availableMembers);
  useEffect(() => { picker.close(); }, [selected, sending, library]);
  const defaultMember = members.find(m => m.id === roster?.defaultMemberId) ?? availableMembers[0];
  const guardReason=guardUnavailableReason({supported:data?.responsibilityGuard,imported:!!detail?.conversation.importedFor,privateTo,selected,mode:detail?.conversation.collaborationMode,loaded:detail?.conversation.id===selected,content:'本条任务'});
  const sendNotice=sendNotices[selected??'__new__'];
  const guardAwaitingConfirmation=sendNotice?.kind==='unconfirmed'&&sameComposerMessage(sendNotice.pending,{draftId:draftId.current,draft,attachmentIds:attachments.map(row=>row.id),privateTo,replyTo,responsibilityGuard});
  const currentPreview = routePreview && routePreview.conversationId === selected && routePreview.content === composerRoutingContent(currentDraft.current) ? routePreview : undefined;
  const running = detail?.invocations.filter(active) ?? [];
  const waiting = detail?.deliveries.filter(d => d.status === 'pending' || d.status === 'held') ?? [];
  // Expiring grants and approvals must also disappear while the stream is idle.
  const [expiryTick, tickExpiry] = useState(0);
  const now = Date.now();
  let nextExpiry = Infinity;
  for (const item of [...detail?.interactions ?? [], ...detail?.projectExports ?? [], ...detail?.crossGrants ?? []]) {
    if (item.state !== 'pending' && item.state !== 'ready' && item.state !== 'active') continue;
    const at = Date.parse(item.expiresAt);
    if (at > now) nextExpiry = Math.min(nextExpiry, at);
  }
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => tickExpiry(n => n + 1), Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now() + 1)));
    return () => clearTimeout(timer);
  }, [nextExpiry, expiryTick]);
  const pendingExports = new Set(detail?.projectExports?.filter(e=>['pending','ready'].includes(e.state) && Date.parse(e.expiresAt)>Date.now()).map(e=>e.invocationId));
  const pendingDownload = detail?.interactions?.find(i => isNpmDownload(i) && i.state === 'pending' && Date.parse(i.expiresAt) > Date.now() && running.some(r => r.id === i.invocationId && r.status === 'running'));
  const pendingApproval = detail?.interactions?.find(i => i.kind === 'approval' && i.state === 'pending' && Date.parse(i.expiresAt) > Date.now() && running.some(run => run.id === i.invocationId && run.status === 'running'));
  const pendingInteraction = pendingApproval ?? pendingDownload;
  function showPendingInteraction() {
    if (!pendingInteraction) return;
    const attribute = pendingInteraction.kind === 'approval' ? 'data-permission-id' : 'data-download-id';
    const card = document.querySelector<HTMLElement>('.cc-message [' + attribute + '="' + CSS.escape(pendingInteraction.id) + '"]');
    card?.focus();
  }
  const waitingForExport = running.some(run => pendingExports.has(run.id));
  const processChoices = useRef(new Map<string,boolean>());
  const evidenceByRun = useMemo(() => {
    const index = new Map<string, ConversationDetail['evidence']>();
    for (const event of detail?.evidence ?? []) {
      const rows = index.get(event.invocationId);
      if (rows) rows.push(event); else index.set(event.invocationId,[event]);
    }
    return index;
  }, [detail]);
  const byRun = useMemo(() => {
    const runs = new Map(detail?.invocations.map(run => [run.id, run]));
    const progress = new Map<string, ReplyProgress | undefined>();
    // Only visible rows, active runs and open receipts need to interpret their evidence.
    return { get(id: string) {
      if (!detail || detail.conversation.id !== selected) return;
      if (!progress.has(id)) {
        const run = runs.get(id);
        const scope = run && progressScope(detail, run);
        progress.set(id, run && scope ? replyProgress(run, evidenceByRun.get(id) ?? [], scope) : undefined);
      }
      return progress.get(id);
    } };
  }, [detail, selected, evidenceByRun]);
  function processFor(run?: CollaborationInvocation) {
    const progress = run && byRun.get(run.id);
    return run && progress ? <ReplyProcess run={run} progress={progress} preference={processChoices.current.get(run.id)}
      onChange={open=>processChoices.current.set(run.id,open)} /> : null;
  }
  const runningLabel = running.map(run => {
    const label = byRun.get(run.id)?.recent.label;
    return (members.find(m => m.id===run.memberId)?.name ?? '成员')+' · '+(label ?? statusNames[run.status]);
  }).join(' / ');
  // An absent terminal message may have been deleted. Only live responses need a temporary bubble.
  const missingMessages = detail?.responses.filter(response =>
    response.conversationId===selected && running.some(run=>run.id===response.invocationId && run.responseId===response.id) &&
    !detail.messages.some(m => m.responseId === response.id)) ?? [];
  const conversationTitle = detail?.conversation.title ?? (selected ? '正在读取会话…' : '新的协作');
  const filtered = data?.conversations.filter(c => c.title.toLowerCase().includes(query.toLowerCase()) && Boolean(c.deletedAt) === showDeleted && (showDeleted || Boolean(c.archivedAt) === showArchived)).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || Number(!!b.favorite) - Number(!!a.favorite) || b.updatedAt.localeCompare(a.updatedAt)) ?? [];
  const unread = detail?.chatPage?.unread ?? detail?.messages.filter(m => (m.sequence ?? 0) > (detail.readCursor?.sequence ?? 0)).length ?? 0;
  const memoryPending = detail ? pendingMemories((detail.memories ?? []).filter(e => e.scope === 'conversation' && e.conversationId === detail.conversation.id), detail.memoryVersions ?? []).length : 0;
  function openWorkspace(page?: WorkspacePage, targetId?: string) {
    if (selected && page && page !== 'home') setWorkspaceRequest({ sequence: ++workspaceSequence.current, target: page === 'activity' && targetId ? { kind: 'invocation', conversationId: selected, invocationId: targetId } : { kind: 'tool', conversationId: selected, tool: page }, pendingMemory: targetId === 'pending-memory' });
    setWorkspaceOpen(true);
  }
  const [sourceMessage, setSourceMessage] = useState<string>();
  const [record, setRecord] = useState<{ room: string; runId: string; messageId?: string }>();
  const recordRun = detail && record?.room === selected && record?.room === detail.conversation.id
    ? detail.invocations.find(run => run.id === record?.runId) : undefined;
  useEffect(() => setRecord(undefined), [selected]);
  function openObject(target: WorkspaceTarget, origin?: WorkspaceOrigin) { setWorkspaceRequest({ sequence: ++workspaceSequence.current, target, origin }); setWorkspaceOpen(true); }
  function revealMessage(id: string) {
    if (detail?.chatPage && !detail.messages.some(m => m.id === id)) {
      setWorkspaceOpen(false); loadEarlier(id); return;
    }
    if (!detail?.messages.some(m => m.id === id && !m.deletedAt)) { setError('来源消息已移除或不再可见。'); return; }
    setWorkspaceOpen(false); atBottom.current = false;
    messageWindow.current?.reveal(id);
  }
  function closeWorkspace() { setWorkspaceOpen(false); requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.cc-workspace-toggle')?.focus()); }
  function openLibrary(versionId?: string) { setLibraryTarget(versionId); setLibrary(true); setSidebar(false); }
  function mention(member: Member) { setDraft(value => `${value}${value && !/\s$/.test(value) ? ' ' : ''}@${member.name} `); textarea.current?.focus(); }
  return <div className="cc-shell" onFocusCapture={()=>{focusRevision.current++;}}>
    {detail && record && recordRun && <ReplyExecutionRecord key={recordRun.id} detail={detail} run={recordRun}
      onClose={() => setRecord(undefined)} onAudit={() => {
        setRecord(undefined);
        openObject({kind:'invocation', conversationId:record.room, invocationId:record.runId},
          record.messageId ? {kind:'message', messageId:record.messageId} : undefined);
      }} />}
    {importing && <HistoryImportDialog initialPath={detail?.conversation.workspaceGrant?.path} command={command} close={dismissImport} open={id=>{setImporting(false);choose(id);void refresh();}}/>}
    {narrow && sidebar && <button className="cc-mobile-scrim" onClick={() => toggleNav(false)} aria-label="关闭会话列表" />}
    <aside id="cc-sessions" hidden={!sidebarVisible} inert={!sidebarVisible} onKeyDown={e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); toggleNav(false); } }} className={`cc-sidebar ${sidebar ? 'cc-open' : ''}`}><div className="cc-nav-head"><a className="cc-brand" href="/" aria-label="协作工坊首页"><span className="cc-brand-mark"><i /><i /><i /></span><span>HydraOcto</span></a><button ref={foldNav} className="cc-nav-control" aria-controls="cc-sessions" aria-expanded={sidebarVisible} aria-label="收起会话列表" onClick={() => toggleNav(false)}><i aria-hidden="true" />收起</button></div><button className="cc-new-button" onClick={() => choose()}><Icon name="plus" size={17} />新的协作<span>＋</span></button><button ref={importTrigger} className="cc-import-entry" disabled={!data || sending} onClick={()=>setImporting(true)}>导入本机会话</button><button className={`cc-library-nav ${library ? 'selected' : ''}`} onClick={() => openLibrary()} aria-current={library ? 'page' : undefined}><KnowledgeIcon name="book" />记忆库<span>长期共识</span></button><div className="cc-sidebar-heading"><span>会话</span><span>{data?.conversations.length ?? 0}</span></div><label className="cc-search"><span className="cc-visually-hidden">搜索会话</span><input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索会话…" /></label><div className="cc-list-filters"><button className="cc-archive-filter" aria-pressed={showArchived && !showDeleted} onClick={() => { setShowDeleted(false); setShowArchived(!showArchived); }}>{showArchived ? '返回进行中的会话' : '查看归档会话'}</button><button className="cc-archive-filter" aria-pressed={showDeleted} onClick={() => { setShowArchived(false); setShowDeleted(!showDeleted); }}>{showDeleted ? '返回会话列表' : '回收站'}</button></div><ConversationList rows={filtered} selected={library ? undefined : selected} disabled={false} query={query} choose={choose} command={command} refresh={refresh} date={date} /><div className="cc-sidebar-bottom"><button onClick={() => setSettings(true)} disabled={!data}><Icon name="settings" />成员与运行时<Icon name="chevron" size={13} /></button><div className="cc-local-status"><span className={online ? 'connected' : ''} />{online ? '本地服务已连接' : data ? '快照同步中' : '正在连接本地服务'}<small>v{data?.version.split('-')[0] ?? '0.5.0'}</small></div></div></aside>
    <main className="cc-main"><header className="cc-topbar">{!sidebarVisible && <button ref={restoreNav} className="cc-nav-control cc-mobile-menu" onClick={() => toggleNav(true)} aria-label="打开会话列表" aria-expanded={false} aria-controls="cc-sessions"><i aria-hidden="true" />会话列表</button>}<div className="cc-conversation-heading"><span>工作空间 <span>/</span> {!library && detail?.conversation.workspaceGrant?.mode === 'project-work' ? detail.conversation.workspaceGrant.path.split(/[\\/]/).filter(Boolean).at(-1) : '持续协作'}</span><div className="cc-conversation-title-row"><h1>{library ? '记忆库' : conversationTitle}</h1>{!library && unread > 0 && <span className="cc-conversation-unread">{unread} 条未读</span>}</div></div><div className={`cc-topbar-actions ${library ? 'cc-page-hidden' : ''}`}><span className="cc-topbar-members">{availableMembers.slice(0, 4).map(m => <span key={m.id} title={m.name}><Avatar member={m} small /></span>)}</span>{detail && <button className={`cc-workspace-toggle ${workspaceOpen ? 'selected' : ''}`} onClick={() => workspaceOpen ? closeWorkspace() : openWorkspace()} aria-label="工作台" aria-expanded={workspaceOpen} aria-controls="cc-workspace"><WorkspaceButtonIcon /><span>工作台</span>{workspaceAttention(detail).length > 0 && <b aria-label="待处理事项">{workspaceAttention(detail).length}</b>}</button>}</div></header>
      {(error || syncError) && <div className="cc-error-banner" role="alert"><span>{error || syncError}</span><button className="cc-icon-button" onClick={() => error ? setError('') : setSyncError('')} aria-label="关闭提示"><Icon name="close" size={15} /></button></div>}
      {operationResult && <div className="cc-result-banner" role="status"><span>{operationResult}</span><button className="cc-icon-button" onClick={() => setOperationResult('')} aria-label="关闭操作结果"><Icon name="close" size={15} /></button></div>}
      <div className={`cc-main-content ${library ? 'cc-page-hidden' : ''}`}><div className="cc-chat-column">{memoryPending > 0 && <button className="cc-memory-notice" onClick={() => openWorkspace('knowledge', 'pending-memory')}><KnowledgeIcon name="book" /><span>有 {memoryPending} 条记忆待确认</span><span>查看 <Icon name="chevron" size={13} /></span></button>}<div className="cc-chat-scroll" ref={log} onScroll={() => { const element = log.current; if (element) atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; }}>
        {!detail?.messages.length && !missingMessages.length && !detail?.projectIntents?.length ? <div className="cc-welcome"><div className="cc-welcome-symbol"><span>⌘</span><i /><span>✳</span></div><span className="cc-eyebrow">一个会话，持续推进</span><h2>把下一件事，<br />一起做好。</h2><p>说出你的目标，成员会在这里开展协作。<br />随时补充想法，或用 @ 邀请另一位成员。</p><div className="cc-welcome-members">{availableMembers.map(m => <button key={m.id} onClick={() => mention(m)} title={`在消息中提及 ${m.name}`}><Avatar member={m} small /><span>{m.name}<small>{carrierNames[m.carrier]}</small></span><Icon name="plus" size={12} /></button>)}</div><p className="cc-welcome-note">连接真实运行时 · 对话与执行记录保存在本机</p></div> : <div className="cc-message-list" aria-label="会话消息">
          {!!detail?.chatPage?.nextFrom && <button type="button" className="cc-load-earlier" aria-busy={loadingEarlier}
            aria-disabled={loadingEarlier} onClick={()=>loadEarlier()}>{loadingEarlier?'正在加载…':'加载更早的消息'}</button>}
          {detail && <MessageWindow key={detail.conversation.id} ref={messageWindow} pane={log} messages={detail.messages} live={running} onReference={revealMessage}>{message => {
          const member = members.find(m => m.id === message.memberId); const run = message.responseId ? detail.invocations.find(i => i.responseId === message.responseId) : undefined;
          const source = detail.sources.find(s => s.id === message.sourceId);
          const prose = message.author==='member' && message.content ? <AgentMarkdown body={message.content} events={run && evidenceByRun.get(run.id)} invocationId={run?.id} raw={sourceMessage === message.id} /> : message.content;
          const guidance = message.author === 'user' && source?.projectWork
            ? detail.deliveries.find(d => d.sourceId === source.id && d.continuation?.projectGuidance) : undefined;
          return <article className={`cc-message cc-message-${message.author}`} id={`message-${message.id}`} tabIndex={-1} key={message.id}><Avatar member={member} user={message.author === 'user'} /><div className="cc-message-content"><div className="cc-message-meta"><strong>{message.importedOrigin ? (message.author==='user'?'用户':'助手') : message.author === 'user' ? '你' : message.author === 'system' ? '协作记录' : member?.name ?? '成员'}</strong><time>{date(message.importedOrigin?.timestamp ?? message.createdAt)}</time>{message.importedOrigin && <span className="cc-message-tag">{message.importedOrigin.carrier==='claude-cli'?'Claude Code':'Codex'} 历史</span>}{source?.kind === 'a2a' && <span className="cc-message-tag">{source.projectRepair ? '退回修订' : source.projectReview?.retestOfRepairInvocationId ? '发起复验' : source.projectReview ? '发起项目评审' : '协作请求'}</span>}</div>{message.replyTo && <a className="cc-reply-reference" href={`#message-${message.replyTo}`} onClick={e=>{e.preventDefault();revealMessage(message.replyTo!);}}>引用：{detail.messages.find(m => m.id === message.replyTo)?.content.slice(0, 100) || '查看原消息'}</a>}{processFor(run)}<div className="cc-prose">{(source?.kind==='a2a' && prose ? <CollaborationRequest body={message.content} recipients={source.requestedTargets.map(id=>members.find(m=>m.id===id)?.name ?? '成员').join('、')}>{prose}</CollaborationRequest> : prose) || (message.attachmentIds?.length ? '已发送附件' : run && pendingApproval?.invocationId === run.id ? '等待你确认以下操作。' : run && pendingExports.has(run.id) ? '等待你确认文件导出。' : run && active(run) ? '正在执行，等待输出…' : '暂无正文')}</div>{message.attachmentIds?.map(id => { const a = detail.attachments?.find(a => a.id === id); if (a?.mediaType.startsWith('image/')) return <SentImage key={id} attachment={a} />; return <button className="cc-attachment" key={id} onClick={() => { void read<{ content: string; attachment: ConversationAttachment }>(`/api/conversations/${detail.conversation.id}/attachments/${id}`).then(({ content, attachment }) => { const blob = new Blob([content], { type: 'text/plain;charset=utf-8' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = attachment.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }).catch(e => setError(e.message)); }}>{a?.name ?? id} · {a?.bytes} B</button>; })}{run && <NativeProjectActivity showOperations={false} command={command} refresh={refresh} detail={detail} run={run} cancelling={cancelling === run.id} stop={cancel} />}{run && <ReplyRecordButton detail={detail} run={run} onOpen={() => setRecord({room:detail.conversation.id, runId:run.id, messageId:message.id})} />}{source?.taskRef && <button className="cc-reply-button" onClick={() => openObject({ kind: 'task', conversationId: detail.conversation.id, taskId: source.taskRef!.taskId }, { kind: 'message', messageId: message.id })}>打开相关任务</button>}{run && (detail.artifactVersions ?? []).filter(v => v.origin.actor.kind === 'agent' && v.origin.actor.invocationId === run.id).map(v => <button className="cc-reply-button" key={v.id} onClick={() => openObject({ kind: 'artifact', conversationId: detail.conversation.id, artifactId: v.artifactId, versionId: v.id }, { kind: 'message', messageId: message.id })}>{detail.artifacts?.find(a => a.id === v.artifactId)?.name ?? '产物'} · v{v.number}</button>)}<button className="cc-reply-button" disabled={sending || (!!detail.conversation.archivedAt || !!detail.conversation.deletedAt)} onClick={() => quoteMessage(message)}>引用回复</button><MessageActions raw={sourceMessage === message.id} toggleRaw={message.author === 'member' && message.content ? () => setSourceMessage(id => id === message.id ? undefined : message.id) : undefined} key={message.id} conversations={data?.conversations} message={message} detail={detail} members={members} command={command} refresh={refresh} choose={choose} />{message.author==='user'&&source&&<GuardPendingReceipt source={source} detail={detail} members={members} onQueue={()=>openObject({kind:'tool',tool:'cooperation',conversationId:detail.conversation.id},{kind:'message',messageId:message.id})}/>}
        {message.author==='user' && source && <ResponsibilityActionList actions={(detail.responsibilityActions??[]).filter(action=>action.policy==='exact-action-v1' && !action.rootId && action.sourceId===source.id && action.conversationId===detail.conversation.id)} detail={detail} members={members} onMessage={revealMessage}/>}{message.author==='user' && source && detail.obligations?.filter(o=>!o.parentId && o.originSourceId===source.id).map(o=><ObligationReceipt progress={byRun} drafts={obligationDrafts.current} onMessage={revealMessage} onSupplement={beginSupplement} supplementDisabled={sending} key={o.id} item={o} rows={detail.obligations??[]} members={members} detail={detail} command={command} refresh={refresh} />)}{guidance ? <ProjectGuidanceReceipt detail={detail} delivery={guidance} command={command} refresh={refresh} /> : source?.requestedTargets.length ? <div className="cc-message-route"><Icon name="arrow" size={12} />{source.requestedTargets.map(id => members.find(m => m.id === id)?.name ?? id).join('、')}</div> : null}</div></article>;
        }}</MessageWindow>}{missingMessages.map(response => { const member = members.find(m => m.id === response.memberId); const run = detail?.invocations.find(i => i.id === response.invocationId); const body = response.content || (run && byRun.get(run.id)?.preview); return <article className="cc-message cc-message-member" key={response.id}><Avatar member={member} /><div className="cc-message-content"><div className="cc-message-meta"><strong>{member?.name ?? '成员'}</strong><time>{date(response.createdAt)}</time>{!run && <Status status={response.status} />}</div>{processFor(run)}<div className={`cc-prose ${!body ? 'cc-prose-pending' : ''}`}>{body ? <AgentMarkdown body={body} events={run && evidenceByRun.get(run.id)} invocationId={run?.id} /> : run?.error || (response.status === 'prepared' ? '已分配输入，准备启动。' : pendingApproval?.invocationId === response.invocationId ? '等待你确认以下操作。' : pendingExports.has(response.invocationId) ? '等待你确认文件导出。' : (run && active(run)) ? '正在执行，等待输出…' : '本次执行没有输出正文。')}</div>{detail && run && <NativeProjectActivity showOperations={false} command={command} refresh={refresh} detail={detail} run={run} cancelling={cancelling === run.id} stop={cancel} />}{detail && run && <ReplyRecordButton detail={detail} run={run} onOpen={() => setRecord({room:detail.conversation.id, runId:run.id})} />}</div></article>; })}
          {detail && data && detail.projectIntents?.map(intent => <WorkbenchPanel key={intent.id} detail={detail} data={data} intent={intent} command={command} refresh={refresh} visible={!library && !settings && !importing && !sidebar} onResolved={() => { if (selectedRef.current === detail.conversation.id) textarea.current?.focus({preventScroll:true}); }} />)}
        </div>}
      </div><div className="cc-composer-wrap">{(running.length > 0 || waiting.length > 0) && <div className="cc-live-summary"><span className={running.length ? 'cc-pulse' : ''} /><strong>{pendingApproval ? '成员等待你确认项目操作' : pendingDownload ? '测试依赖等待下载授权' : waitingForExport ? '有文件等待导出授权' : running.length ? runningLabel : '消息等待投递'}</strong>{waiting.length > 0 && <small>{waiting.length} 项待投递</small>}<button onClick={pendingInteraction ? showPendingInteraction : () => openWorkspace('activity')}>{pendingInteraction ? '查看请求' : '查看动态'} <Icon name="chevron" size={12} /></button></div>}<ComposerDirectory data={data} detail={detail} selected={selected} buttonRef={folderButton} disabled={sending || (selected ? !detail || !!detail.conversation.archivedAt || !!detail.conversation.deletedAt : !eligibleMembers.length)} command={command} refresh={refresh} onActivity={() => openWorkspace('activity')} onService={() => openWorkspace('preview')} onChoose={choice => void configureFolder(choice)} onMembers={openRoster} memberCount={selected ? availableMembers.length : draftIds.length}><PrivateComposer key={selected ?? 'new-room'} members={availableMembers} selected={privateTo} set={setPrivateTo} disabled={sending || !!detail?.conversation.archivedAt || !!detail?.conversation.deletedAt} /></ComposerDirectory>{sendNotice&&<div className="cc-send-notice" role="status" data-guard-send-state={sendNotice.kind}><span>{sendNotice.message}{sendNotice.kind==='send_failed'?' 原草稿已保留，可再次发送。':''}</span>{sendNotice.kind!=='send_failed'&&selected&&<button type="button" data-guard-send-refresh disabled={confirmingSend===selected} onClick={()=>void confirmSend(selected,sendNotice)}>刷新确认状态</button>}</div>}<form className="cc-composer" onSubmit={event => { event.preventDefault(); void send(); }}>{supplement && <div className="cc-composer-reference cc-supplement-reference" data-supplement-root={supplement.rootId}><span><strong>补充给 {supplement.ownerName}</strong><small>补充事实或资料，由负责人判断下一步。</small></span><button type="button" disabled={sending} onClick={cancelSupplement}>取消补充</button></div>}{!supplement && replyTo && <div className="cc-composer-reference">引用：{detail?.messages.find(m => m.id === replyTo)?.content.slice(0, 100) || '原消息附件'}<button type="button" disabled={sending} onClick={() => setReplyTo(undefined)}>取消引用</button></div>}{attachments.map(a => <DraftFile key={a.id} attachment={a} disabled={sending} remove={() => { setAttachments(old => old.filter(x => x.id !== a.id)); textarea.current?.focus(); }} />)}<label htmlFor="cc-message-input" className="cc-visually-hidden">发送消息</label><textarea id="cc-message-input" ref={textarea} rows={1} maxLength={20000} value={draft} disabled={!!detail?.conversation.archivedAt || !!detail?.conversation.deletedAt} aria-autocomplete="list" aria-controls={picker.range ? 'cc-mention-list' : undefined}
        aria-activedescendant={picker.range && picker.options.length ? 'cc-mention-option-'+picker.current : undefined}
        onClick={e=>picker.scan(e.currentTarget)} onBlur={()=>picker.close()}
        onCompositionStart={()=>{picker.composing.current=true;picker.close();}}
        onCompositionEnd={e=>{picker.composing.current=false;picker.scan(e.currentTarget);}}
        onKeyUp={e=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key))picker.scan(e.currentTarget);}}
        onChange={e => {setDraft(e.target.value);picker.scan(e.currentTarget);}} onPaste={e => {
        const files = Array.from(e.clipboardData.files);
        if (files.length) { e.preventDefault(); void upload(files); }
      }} placeholder={supplement ? '补充事实、资料或要求…' : selected ? '继续讨论，或 @成员邀请协作…' : '描述你想完成的事…'} onKeyDown={event => {
        if (picker.handleKey(event))return;
        if(event.key==='Escape' && supplement && !sending){event.preventDefault();cancelSupplement();return;}
        if (event.key==='Enter' && !event.shiftKey) {event.preventDefault();void send();}
      }} />
      {picker.range && <div className="cc-mention-menu cc-inline-mentions">
        <small>房间成员 · {picker.options.length}</small>
        <div id="cc-mention-list" role="listbox" aria-label="选择要提及的成员">{picker.options.map((m,index)=>
          <button key={m.id} id={'cc-mention-option-'+index} role="option" aria-selected={index===picker.current} tabIndex={-1}
            type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>picker.select(m)}>
            <Avatar member={m} small /><strong>{m.name}</strong><small>{carrierNames[m.carrier]}</small>
          </button>)}</div>
        {!picker.options.length && <p role="status">没有匹配的成员</p>}
        <small className="cc-mention-keys">↑ ↓ 选择　Enter 确认　Esc 收起</small>
      </div>}
      <div className="cc-composer-bottom"><div className="cc-mention-wrap"><button type="button" className="cc-mention-button"
        onMouseDown={e=>e.preventDefault()} onClick={picker.toolbar} aria-label="提及成员" aria-expanded={!!picker.range}
        disabled={sending || !!detail?.conversation.archivedAt || !!detail?.conversation.deletedAt}>@</button></div><label className="cc-upload-button">＋ 附件<input aria-label="添加图片或文本附件" type="file" multiple accept={attachmentAccept} disabled={sending || (!!detail?.conversation.archivedAt || !!detail?.conversation.deletedAt)} onChange={e => { void upload(Array.from(e.target.files ?? [])); e.target.value = ''; }} /></label><ResponsibilityGuard checked={responsibilityGuard} onChange={setResponsibilityGuard} unavailable={supplement?'补充信息沿原任务发送，不登记新的责任。':guardReason} disabled={!!supplement||!!detail?.conversation.archivedAt||!!detail?.conversation.deletedAt}/><span className="cc-composer-hint">Enter 发送 · Shift + Enter 换行</span><button className="cc-send-button" type="submit" disabled={guardAwaitingConfirmation || (responsibilityGuard&&(!draft.trim()||!!guardReason)) || (!draft.trim() && !attachments.length) || (!!detail?.conversation.archivedAt || !!detail?.conversation.deletedAt) || sending || !data || (!selected && !availableMembers.length)} aria-label={sending ? '正在发送' : supplement ? '发送补充信息' : '发送消息'}>{sending ? <span className="cc-send-loading" /> : <Icon name="send" size={19} />}</button></div></form>
      <div className="cc-route-preview" aria-live="polite" aria-atomic="true"
        aria-busy={Boolean(selected && draft.trim() && !privateTo.length && !sending && !currentPreview)} tabIndex={0}>
        {responsibilityGuard?<span className={guardReason?'cc-guard-route-warning':''}>{guardReason??'下一轮发送 · 责任保障已选择'}</span>:privateTo.length ? <span>仅发送给 {privateTo.map(id => members.find(m => m.id === id)?.name ?? id).join('、')}</span>
          : currentPreview?.routing ? <><Icon name="arrow" size={12} /><span>预计交给 {currentPreview.routing.targets.map(id => members.find(m => m.id === id)?.name ?? id).join('、') || '暂无可用成员'}
            <small>{routingNames[currentPreview.routing.reason] ?? currentPreview.routing.reason} · 发送时再次核验</small></span></>
          : currentPreview?.error ? <span className="cc-preview-note">{currentPreview.error}</span>
          : <span>{selected ? '@ 可指定接收成员' : defaultMember ? `新会话默认由 ${defaultMember.name} 接收，@ 可指定成员` : '先在设置中启用协作成员'}</span>}
      </div><div className="cc-composer-footnote cc-visually-hidden"><span>{detail?.conversation.importedFor && detail.conversation.memberIds.length===1 ? '本会话的历史和本次回复仅你与导入成员可见' : '直接输入即可，无需选择消息类型'}</span><span>可粘贴图片 · 图片 ≤5 MiB · 文本 ≤32 KiB</span></div></div></div>
        {workspaceOpen && auditError && <p role="alert">{auditError} <button type="button" onClick={()=>void refresh().catch(e=>setError(e.message))}>重新加载工作台</button></p>}
        <WorkspaceCollection detail={workspaceOpen && audit?.conversation.id === selected && audit ? audit : detail} selected={selected} open={workspaceOpen} library={library} conversations={data?.conversations ?? []} members={members} request={workspaceRequest} onClose={closeWorkspace} onMessage={revealMessage} renderView={({ detail, target, active: viewActive, memoryFocus, openTarget, revealMessage: locateMessage }) => {
          const page = targetPage(target), common = { detail, members, command, refresh };
          if (target.kind === 'memory') return <MemorySection scope="conversation" memories={(detail.memories ?? []).filter(e => e.id === target.entryId)} versions={(detail.memoryVersions ?? []).filter(v => v.id === target.versionId && v.entryId === target.entryId)} conversations={[detail.conversation]} members={members} command={command} refresh={refresh} initialConversationId={detail.conversation.id} targetVersion={target.versionId} visible={viewActive} compact />;
          if (target.kind === 'message') { const message = detail.messages.find(m => m.id === target.messageId); return message && <section className="cc-workspace-document"><small>{message.memberId ? members.find(m => m.id === message.memberId)?.name ?? message.memberId : message.author === 'user' ? '你' : '协作记录'} · {date(message.createdAt)}</small><pre>{message.content}</pre><button onClick={() => locateMessage(message.id)}>定位原消息</button></section>; }
          return <>
            {page === 'project' && data && <><WorkbenchPanel permissionsOnly onActivity={() => openTarget({kind:'tool',conversationId:detail.conversation.id,tool:'activity'})} onService={() => openTarget({kind:'tool',conversationId:detail.conversation.id,tool:'preview'})} visible={viewActive} detail={detail} data={data} command={command} refresh={refresh} /><section className="cc-workspace-members"><div className="cc-section-title"><h3>本会话成员</h3><button onClick={e=>openRoster(e.currentTarget)} aria-label="设置会话成员与默认成员">配置成员</button></div>{members.filter(m => detail.conversation.memberIds.includes(m.id)).map(m => <div className="cc-workspace-member" key={m.id}><Avatar member={m} small /><span><strong>{m.name}</strong><small>{data && memberRuntimeDescription(data,m)}{!m.enabled ? ' · 已停用' : ''}</small></span>{m.id === detail.conversation.defaultMemberId && <small>默认成员</small>}</div>)}<p className="cc-note">成员身份、账户与模型在左侧“成员与运行时”中维护。</p></section></>}
            {page === 'preview' && <ProjectPreviewPanel key={detail.conversation.id} conversation={detail.conversation} visible={viewActive} command={command} selectProject={() => openTarget({kind:'tool',conversationId:detail.conversation.id,tool:'project'})} />}
            {page === 'knowledge' && <KnowledgePanel {...common} choose={choose} onClose={closeWorkspace} openLibrary={openLibrary} memoryFocus={memoryFocus} visible={viewActive} onOpenTarget={openTarget} />}
            {page === 'actions' && <ActionPanel {...common} conversations={data?.conversations ?? []} choose={choose} targetId={target.kind === 'action' ? target.actionId : undefined} />}
            {page === 'cooperation' && <CooperationPanel {...common} onMessage={locateMessage} />}
            {page === 'artifacts' && <ArtifactPanel {...common} target={target.kind === 'artifact' ? target : undefined} interactionId={target.kind === 'interaction' ? target.interactionId : undefined} visible={viewActive} onOpenTarget={openTarget} />}
            {page === 'tasks' && <TaskPanel {...common} targetId={target.kind === 'task' ? target.taskId : undefined} visible={viewActive} onOpenTarget={openTarget} />}
            {page === 'activity' && <ExecutionPanel command={command} refresh={refresh} detail={detail} members={members} visible={viewActive} focusInvocationId={target.kind === 'invocation' ? target.invocationId : undefined} cancelling={cancelling} operating={operating} notices={notices} onCancel={id => { void cancel(id); }} onReconcile={run => { void reconcile(run); }} onRecheck={delivery => { void recheck(delivery); }} />}
          </>;
        }} />
      </div>{library && <MemoryLibrary members={members} command={command} refresh={refresh} initialConversationId={selected} eventCursor={data?.eventCursor ?? 0} targetVersion={libraryTarget} choose={choose} onBack={() => setLibrary(false)} />}</main>{folderDialog && detail && data && folderDialog.conversationId === detail.conversation.id && <Modal title="确认工作目录" onClose={closeFolder}><p className="cc-note">仅对当前会话生效。草稿与附件保留，确认后用于后续执行。</p><WorkbenchPanel key={folderDialog.choice.id} choice={folderDialog.choice} detail={detail} data={data} command={command} refresh={refresh} visible onApplied={() => { setFolderApplying(false); setFolderDialog(undefined); requestAnimationFrame(() => folderButton.current?.focus({preventScroll:true})); }} onBusy={setFolderApplying} /></Modal>}{conversationSettings && roster && <ConversationSettings conversation={roster} members={members} onSave={saveConversation} onClose={closeRoster} />}{settings && data && <Settings data={data} runtimeCheck={runtimeCheck} onRecheck={() => sync.current?.recheck()} command={command} saving={saving} onSaveMember={saveMember} onSaveAccount={saveAccount} onRefresh={refresh} onClose={() => setSettings(false)} />}
  </div>;
}
