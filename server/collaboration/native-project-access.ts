import type {RuntimeRequest} from '../../shared/collaboration.js';

type Scope=Pick<RuntimeRequest,'projectWork'|'projectAccessMode'|'workspaceGrant'>;

/** Any read-only claim narrows capability projection, including malformed input.
 * Actual invocation separately requires the two frozen authorities to agree. */
export function isNativeProjectReadOnly(scope:Partial<Scope>):boolean {
  return scope.projectWork===true &&
    (scope.projectAccessMode==='project-read-only'||scope.workspaceGrant?.mode==='project-read-only');
}

export function assertNativeProjectAccess(scope:Scope):void {
  if(!scope.projectWork)return;
  const mode=scope.workspaceGrant?.mode;
  if(mode!=='project-work'&&mode!=='project-read-only')throw new Error('本轮没有原生项目权限。');
  if(mode==='project-read-only'&&scope.projectAccessMode!=='project-read-only'||
    scope.projectAccessMode!==undefined&&scope.projectAccessMode!==mode)
    throw new Error('本轮项目权限与已冻结委托不一致，请重新核对目录权限。');
}

export function claudeProjectTools(project:boolean,official:boolean,confirmFiles:boolean,readOnly:boolean):string[]{
  if(!project||official)return [];
  if(readOnly)return ['Read','Glob','Grep','Bash'];
  return confirmFiles?['Read','Glob','Grep','Write','Bash']:['Read','Glob','Grep','Edit','Write','Bash'];
}

export const NATIVE_READ_ONLY_GUIDANCE='本轮是原生只读项目执行：可以读取项目并使用终端查询，项目原文件由操作系统禁止写入；不能提权或改用其他路径绕过。SQLite 必须显式以只读方式打开；遇到 WAL、共享内存或活跃写者限制时如实报告，不用 immutable 参数隐藏一致性问题。需要写入的检查应使用获准的临时副本，不把副本检查冒充对更新后的原项目验证。';
