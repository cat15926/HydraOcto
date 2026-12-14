import { useEffect, useId, useRef, useState } from 'react';
import type { CollaborationBootstrap, ConfigurationPreview, ConversationDetail, NativeProjectMode } from '../shared/collaboration';
import type { WorkbenchCommand } from './WorkbenchPanel';
import { WorkspaceIcon } from './WorkspaceIcon';
import { projectPermissionBlock, projectPermissionLabel } from './project-permissions-state';
import './project-permissions.css';

/** One permission surface shared by the composer and workbench. No authority is inferred from account auth. */
export function ProjectPermissions({ detail, data, command, refresh, onClose, onActivity, onService, onAdvanced, popover = false }: {
  detail: ConversationDetail; data: CollaborationBootstrap; command: WorkbenchCommand; refresh: () => Promise<void>;
  onClose?: () => void; onActivity?: () => void; onService?: () => void; onAdvanced?: () => void; popover?: boolean;
}) {
  const c = detail.conversation, grant = c.workspaceGrant, titleId = useId();
  const [mode, setMode] = useState<NativeProjectMode | undefined>(grant?.mode === 'project-work' || grant?.mode === 'project-read-only' ? grant.mode : undefined);
  const [preview, setPreview] = useState<ConfigurationPreview>();
  const [directoryPreview, setDirectoryPreview] = useState<ConfigurationPreview>();
  const [busy, setBusy] = useState<'pick' | 'preview' | 'apply'>();
  const [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [stale, setStale] = useState(false), [retryApply, setRetryApply] = useState(false);
  const panel = useRef<HTMLElement>(null), heading = useRef<HTMLHeadingElement>(null), confirm = useRef<HTMLButtonElement>(null), choose = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | undefined>(undefined), generation = useRef(0), alive = useRef(true);
  const applied = useRef(false), applying = useRef(false), applyBody = useRef<{previewId: string; requestId: string} | undefined>(undefined);
  const block = projectPermissionBlock(detail);
  const picked = directoryPreview && 'path' in directoryPreview.value ? directoryPreview.value : undefined;
  const path = picked?.path ?? grant?.path;
  const selected = preview && 'path' in preview.value ? preview.value : undefined;
  const targetChanged = !!mode && (!!picked || mode !== grant?.mode);
  const base = '/api/conversations/' + encodeURIComponent(c.id);
  useEffect(() => { alive.current = true; if (popover) heading.current?.focus({ preventScroll: true }); return () => { alive.current = false; generation.current++; request.current?.abort(); }; }, []);
  useEffect(() => {
    if (!preview || applied.current || retryApply || applying.current) return;
    const expire = () => { setStale(true); setNotice('目录或授权预览已变化，请重新检查后确认。'); };
    if (preview.conversationRevision !== (c.revision ?? 1)) { expire(); return; }
    const timer = setTimeout(expire, Math.max(0, Date.parse(preview.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, c.revision, retryApply]);

  function resetSelection(restoreFocus = false) {
    if (applying.current) return;
    const trigger = document.activeElement;
    generation.current++; request.current?.abort(); request.current = undefined;
    setBusy(undefined); setDirectoryPreview(undefined); setPreview(undefined); setError(''); setNotice(''); setStale(false); setRetryApply(false); applyBody.current = undefined;
    setMode(grant?.mode === 'project-work' || grant?.mode === 'project-read-only' ? grant.mode : undefined);
    if (restoreFocus) requestAnimationFrame(() => { if (alive.current && (document.activeElement === trigger || document.activeElement === document.body)) choose.current?.focus({preventScroll:true}); });
  }
  async function pickDirectory() {
    if (applying.current || retryApply || block) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const current = ++generation.current; setBusy('pick'); setError(''); setNotice('');
    try {
      const result = await command<{preview: ConfigurationPreview | null}>(base + '/workspace-pick', {mode:'read-only',expectedRevision:c.revision ?? 1}, controller.signal);
      if (!alive.current || current !== generation.current) return;
      const value = result.preview;
      if (!value) { setNotice('已取消选择，项目权限未改变。'); return; }
      if (value.conversationId !== c.id || !('path' in value.value) || value.value.mode !== 'read-only') throw Error('目录核对结果与当前会话不符，请重新选择。');
      setDirectoryPreview(value); setPreview(undefined); setMode(undefined); setStale(false); setRetryApply(false); applyBody.current = undefined;
      setNotice('目录尚未授权。选择权限并确认后生效。');
    } catch(cause) {
      if (alive.current && current === generation.current && !controller.signal.aborted) setError((cause as Error).message);
    } finally { if (alive.current && current === generation.current) {setBusy(undefined); request.current=undefined;} }
  }
  async function check(next: NativeProjectMode) {
    if (applying.current || busy === 'pick' || block || (!grant && !directoryPreview)) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const current = ++generation.current;
    setMode(next); setBusy('preview'); setPreview(undefined); setError(''); setNotice(''); setStale(false); setRetryApply(false); applyBody.current = undefined; applied.current = false;
    try {
      // Preserve advanced RW choices only when checking this same existing grant. RO must not inherit them.
      const advanced = !directoryPreview && next === 'project-work' && grant?.mode === 'project-work' ? {
        ...(grant.reviewMode ? {reviewMode: grant.reviewMode} : {}), ...(grant.nativeFileApprovals ? {nativeFileApprovals: true} : {}),
        ...(grant.mcpReader ? {mcpReaderId: grant.mcpReader.id} : {}),
      } : {};
      const value = await command<ConfigurationPreview>(base + '/workspace-preview', { ...(directoryPreview ? {fromPreviewId:directoryPreview.id} : {useCurrent:true}), mode: next, expectedRevision: c.revision ?? 1, ...advanced }, controller.signal);
      if (!alive.current || current !== generation.current) return;
      if (!('path' in value.value) || value.value.mode !== next || value.conversationId !== c.id) throw Error('权限核对结果与当前会话不符，请重新检查。');
      setPreview(value);
    } catch (cause) {
      if (alive.current && current === generation.current && !controller.signal.aborted) setError((cause as Error).message);
    } finally { if (alive.current && current === generation.current) { setBusy(undefined); request.current = undefined; } }
  }
  async function apply() {
    if (applying.current || busy || block || !preview || (stale && !retryApply) || (!targetChanged && !retryApply)) return;
    // A lost response retries this exact command, even if the server already committed the grant.
    const body = applyBody.current ?? {previewId: preview.id, requestId: preview.id}; applyBody.current = body;
    applying.current = true; setBusy('apply'); setError(''); setNotice('');
    try {
      await command(base + '/workspace-apply', body);
      applied.current = true;
      if (alive.current) { setRetryApply(false); setNotice('权限已保存，仅影响本会话后续委托。'); }
      await refresh();
      if (alive.current) { applied.current = false; setPreview(undefined); setDirectoryPreview(undefined); onClose?.(); }
    } catch (cause) {
      if (!alive.current) return;
      const status = (cause as {status?: number}).status;
      if (applied.current) { setNotice('权限已保存，页面状态刷新失败。请刷新确认。'); setError((cause as Error).message); }
      else if (status && status >= 400 && status < 500) { setStale(true); setRetryApply(false); setError((cause as Error).message); }
      else { setRetryApply(true); setError('尚未收到保存结果。重试会核对同一次请求，不会重复授权。' + ((cause as Error).message ? ' ' + (cause as Error).message : '')); }
    } finally { applying.current = false; if (alive.current) { setBusy(undefined); requestAnimationFrame(() => { if (alive.current) confirm.current?.focus({preventScroll: true}); }); } }
  }
  function close() { if (!applying.current) { resetSelection(); onClose?.(); } }
  const choices: {mode: NativeProjectMode; label: string; description: string}[] = [
    {mode: 'project-read-only', label: '仅查看', description: '原生 CLI 可读取项目、使用终端查询；禁止写入原文件。'},
    {mode: 'project-work', label: '允许修改', description: '原生 CLI 可修改项目原文件、运行项目命令。'},
  ];
  const showConfirm = !!preview && selected?.mode === mode && targetChanged && !stale;
  return <section ref={panel} className={'cc-project-permissions' + (popover ? ' cc-project-permission-popover' : '')} role={popover ? 'dialog' : undefined} aria-labelledby={titleId} data-project-permissions onKeyDown={event => {
    if (event.key === 'Escape' && onClose) { event.preventDefault(); event.stopPropagation(); close(); }
    if (popover && event.key === 'Tab') {
      const nodes = [...(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),[tabindex="0"]') ?? [])].filter(node => node.getClientRects().length);
      const first = nodes[0], last = nodes.at(-1);
      if (event.shiftKey && (!nodes.includes(document.activeElement as HTMLElement) || document.activeElement === first)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (!nodes.includes(document.activeElement as HTMLElement) || document.activeElement === last)) { event.preventDefault(); first?.focus(); }
    }
  }}>
    <header><h3 ref={heading} tabIndex={-1} id={titleId}>项目权限</h3>{onClose && <button type="button" className="cc-icon-button" aria-label="关闭项目权限" disabled={busy === 'apply'} onClick={close}>×</button>}</header>
    <div className="cc-project-permissions-body">
      <div className="cc-permission-directory"><WorkspaceIcon name="folder" /><strong>{path ? path.split(/[\\/]/).filter(Boolean).at(-1) : '尚未选择项目目录'}</strong><span data-current-permission>{picked ? '待授权' : grant ? projectPermissionLabel(grant.mode) : '未授权'}</span></div>
      <details className="cc-permission-path"><summary>查看目录与会话</summary>{path && <code>{path}</code>}<p>会话：{c.title}</p></details>
      {!grant && !picked && <p className="cc-permission-note">先选择项目目录，再选择成员可以使用的权限。</p>}
      {grant?.mode === 'read-only' && !picked && <p className="cc-permission-note">当前为平台资料查看，尚未启用原生 CLI。选择下方权限后需核对并确认。</p>}
      {(!grant || picked) && <button ref={choose} type="button" className="cc-text-button" aria-disabled={!!busy || !!block || retryApply} onClick={() => { if (!busy && !block && !retryApply) void pickDirectory(); }}>{busy === 'pick' ? '正在选择目录…' : picked ? '重新选择目录…' : '选择项目目录…'}</button>}
      {busy === 'pick' && <button type="button" className="cc-text-button" onClick={() => resetSelection(true)}>取消选择</button>}
      {block && <div className="cc-permission-block" role="status"><strong>{block}</strong>{!c.archivedAt && !c.deletedAt && !c.importedFor && (detail.workspaceChangeBlock && onService ? <button type="button" className="cc-text-button" onClick={onService}>查看项目服务</button> : onActivity && <button type="button" className="cc-text-button" onClick={onActivity}>查看执行</button>)}</div>}
      {(grant || picked) && <fieldset disabled={!!block || busy === 'pick' || busy === 'apply' || retryApply || applied.current}><legend className="cc-visually-hidden">选择项目权限</legend>{choices.map(choice => <label className="cc-permission-option" key={choice.mode}>
        <input type="radio" name={titleId} value={choice.mode} checked={mode === choice.mode} onChange={() => void check(choice.mode)} />
        <span><strong>{choice.label}<small>原生 CLI</small></strong><span>{choice.description}</span></span>
      </label>)}</fieldset>}
      {busy === 'preview' && <p role="status" className="cc-permission-note">正在核对目录和成员能力…</p>}
      {preview?.projectCapabilities && <div className="cc-permission-members"><strong>本次授权成员</strong><ul>{preview.projectCapabilities.map(row => <li key={row.memberId}><span>{data.members.find(member => member.id === row.memberId)?.name ?? '会话成员'}</span><small>{selected?.memberIds?.includes(row.memberId) && row.available ? mode === 'project-read-only' ? '可原生只读' : '可修改项目' : row.reason || '暂不支持此项目模式'}</small></li>)}</ul></div>}
      {showConfirm && <p className="cc-permission-confirm" data-permission-confirm>{picked ? <>将所选目录用于本会话，权限为<strong>{projectPermissionLabel(mode)}</strong>。</> : <>将此会话从<strong>{projectPermissionLabel(grant?.mode)}</strong>切换为<strong>{projectPermissionLabel(mode)}</strong>。</>}</p>}
      <p className="cc-permission-note">仅影响本会话后续委托。切换后使用新的执行会话，已有聊天记录保留。</p>
      {mode === 'project-read-only' && <p className="cc-permission-note">需要写入的测试可在本次执行的临时副本中进行，项目原文件保持只读。</p>}
      {error && <p className="cc-form-error" role="alert">{error}</p>}{notice && <p role="status" className="cc-permission-note">{notice}</p>}
      {onAdvanced && grant?.mode === 'project-work' && !targetChanged && !busy && !retryApply && !block && <button type="button" className="cc-text-button" onClick={onAdvanced}>更多项目授权…</button>}
    </div>
    <footer>{(onClose || picked || busy === 'pick') && <button type="button" disabled={busy === 'apply'} onClick={onClose ? close : () => resetSelection(true)}>取消</button>}
      {applied.current && error ? <button type="button" onClick={() => void refresh().then(() => { if (alive.current) { applied.current = false; setPreview(undefined); setError(''); setNotice('权限已保存，仅影响本会话后续委托。'); onClose?.(); } }).catch(cause => setError((cause as Error).message))}>刷新确认状态</button> : retryApply ? <button ref={confirm} type="button" className="cc-project-primary" disabled={!!busy || !!block} onClick={() => void apply()}>重试保存</button> : error || stale ? <button ref={confirm} type="button" className="cc-project-primary" disabled={!mode || !!busy || !!block} onClick={() => mode && void check(mode)}>重新检查</button> : <button ref={confirm} type="button" className="cc-project-primary" disabled={!showConfirm || !!busy || !!block} onClick={() => void apply()}>{busy === 'apply' ? '正在保存…' : picked ? '确认授权' : '确认切换'}</button>}
    </footer>
  </section>;
}
