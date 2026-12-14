import type { AcceptanceEvidence, RuntimeEvent } from '../../shared/collaboration.js';
import { isStopReason, stopReasons } from '../../shared/execution-diagnostics.js';
import { gatewayReasons, readProjectGatewayDiagnostic } from '../../shared/project-gateway-diagnostics.js';
import { AppError } from '../store.js';
import { safeToolDiagnosticText } from './tool-diagnostics.js';

type Stage = 'preflight'|'request'|'stream'|'tool'|'exit'|'stop'|'execution';
type Source = 'platform'|'provider'|'cli'|'command'|'mcp'|'network'|'gateway';
export interface ExecutionFailure {
  source: Source;
  stage: Stage;
  code: string;
  message: string;
  recovery: string;
  committed: false|'unknown';
  operation?: string;
  callId?: string;
  httpStatus?: number;
  providerCode?: string|number;
  exitCode?: number;
  retryAfterSeconds?: number;
}
const inspect = '先核对执行结果和原回执，结果未知时不要重放。';
const fix = '按提示修正后沿原委托提交，核对新回执。';
const statusOf = (value:unknown) => typeof value==='number' && Number.isInteger(value) && value>=100 && value<=599 ? value : undefined;
const record = (v:unknown):Record<string,unknown> => v && typeof v==='object' && !Array.isArray(v) ? v as Record<string,unknown> : {};
const providerKinds=new Set(['overloaded_error','api_error','invalid_request_error','not_found_error','request_too_large',
  'rate_limit_error','rate_limit_exceeded','permission_error','authentication_error','insufficient_quota',
  'model_not_found','service_unavailable','server_error','context_length_exceeded','invalid_api_key',
  'billing_error','timeout_error','max_output_tokens','invalid_params','internal_error']);
const stableCode = (raw:unknown) => {
  if (typeof raw==='number' && Number.isSafeInteger(raw)) return raw;
  // Accept short structured identifiers, never arbitrary provider text, paths or request IDs.
  if (typeof raw==='string' && providerKinds.has(raw)) return raw;
  if (typeof raw==='string' && raw.length<=48 && /^(?:[A-Z]{1,10}[_-]?\d{2,8}|\d{2,8})$/.test(raw) &&
      !/(?:secret|password|private|auth|token|key|credential|cookie|bearer|^sk_)/i.test(raw)) return raw;
};

const trustedFailures=new WeakSet<RuntimeEvent>();
export const isFailureEvent=(event:RuntimeEvent)=>trustedFailures.has(event);
export function failureEvent(failure: ExecutionFailure): RuntimeEvent {
  const event:RuntimeEvent={kind:'diagnostic',detail:{observation:'execution_failure',failure}};
  trustedFailures.add(event);
  return event;
}

// Only the transport can attest to a status/code. No exception text is copied into an agent prompt.
export function remoteFailure(source:'provider'|'mcp', stage:'request'|'stream'|'tool', status?:number, code?:unknown, retry?:string|null): ExecutionFailure {
  const httpStatus=statusOf(status);
  const providerCode=stableCode(code);
  const retryAfterSeconds=retry && /^\d{1,7}$/.test(retry) ? Number(retry) : undefined;
  const label=source==='mcp'?'资料服务': '模型服务';
  const message=label+(stage==='stream'?'响应流中断':source==='mcp'?'请求未完成':'请求失败')+
    (httpStatus ? '（HTTP '+httpStatus+'）':'')+(providerCode!==undefined ? '，服务错误码 '+providerCode:'')+
    (retryAfterSeconds!==undefined?'，服务建议 '+retryAfterSeconds+' 秒后再试':'')+'。';
  const recovery=httpStatus===429?'核对限流窗口和额度，先确认原请求状态。'
    : httpStatus===401 || httpStatus===403?'核对当前账户或资料源的授权范围。'
    : httpStatus===413?'缩小请求内容，保留完整原稿。':inspect;
  return {source,stage,code:httpStatus?'http_error':stage==='stream'?'stream_error':'remote_error',message,recovery,
    committed:'unknown',httpStatus,providerCode,retryAfterSeconds};
}

// Distinct class prevents arbitrary AppError metadata from impersonating an external receipt.
export class McpFailure extends AppError {
  readonly failure: ExecutionFailure;
  constructor(status?:number,code?:unknown) {
    const failure=remoteFailure('mcp','tool',status,code);
    super(409,failure.message,'mcp_failure');
    this.failure=failure;
  }
}

const transports = new Map([
  ['ECONNREFUSED','连接被拒绝'], ['ECONNRESET','连接被重置'], ['ENOTFOUND','地址解析失败'],
  ['EAI_AGAIN','地址解析暂时失败'], ['ETIMEDOUT','连接超时'], ['UND_ERR_CONNECT_TIMEOUT','连接超时'],
  ['UND_ERR_SOCKET','连接中断'], ['UND_ERR_HEADERS_TIMEOUT','等待响应头超时'], ['UND_ERR_BODY_TIMEOUT','读取响应超时'],
  ['CERT_HAS_EXPIRED','服务证书已过期'], ['ENOENT','找不到文件或可执行程序'], ['EACCES','没有访问权限'],
  ['ENOSPC','存储空间不足'], ['EPIPE','通信管道已关闭'],
]);
export function exceptionFailure(error:unknown, stage:Stage, operation?:string, callId?:string):ExecutionFailure {
  const association={operation,callId};
  if(error instanceof McpFailure) return {...error.failure,...association};
  const safe=safeToolDiagnosticText(error);
  if (safe && error instanceof AppError) {
    const invalid=error.code==='report_length_exceeded' || error.code==='report_invalid_text' || error.code==='report_binding_mismatch';
    return {source:'platform',stage,code:error.code,message:safe,committed:invalid?false:'unknown',recovery:invalid?fix:inspect,...association};
  }
  const raw=record(error);
  const code=[raw.code,record(raw.cause).code].find((key):key is string=>typeof key==='string'&&transports.has(key));
  if (code) return {source:['EACCES','ENOENT','ENOSPC'].includes(code)?'platform':'network',stage,code,
    message:transports.get(code)!+'（'+code+'）。',committed:'unknown',recovery:inspect,...association};
  if(error instanceof AppError && [400,403,404,409].includes(error.status)) {
    const invalid=error.status===400;
    return {source:'platform',stage,code:invalid?'invalid_request':'request_rejected',committed:'unknown',
      message:invalid?'平台未接受本次参数，请核对工具定义和输入范围。':'当前请求无法受理，请核对授权、对象及最新状态。',recovery:inspect,...association};
  }
  return {source:operation==='project_mcp_search'?'mcp':'platform',stage,code:'unknown',committed:'unknown',recovery:inspect,
    message:stage==='tool'?'工具未返回可确认的结果，具体原因未知。':stage==='preflight'?'执行准备未完成，尚未进入模型调用。':'本轮未取得成功结果，具体原因未知。',...association};
}

export function observedFailure(event:RuntimeEvent):ExecutionFailure|undefined {
  const d=event.detail;
  if (event.kind==='diagnostic') {
    if(d.observation==='runtime_stop_requested' && isStopReason(d.reason))
      return {source:'platform',stage:'stop',code:d.reason,message:stopReasons[d.reason]+'。',recovery:inspect,committed:'unknown'};
    if(d.notification==='error' && d.willRetry!==true) {
      const status=statusOf(d.httpStatusCode);
      if(status) return remoteFailure('provider','request',status,d.code);
      const categories:Record<string,string>={network_or_stream:'网络或响应流异常',authentication_or_permission:'认证或权限异常',timeout:'请求超时',limit:'已达到服务限制',model:'模型请求异常'};
      const reason=typeof d.category==='string' && Object.hasOwn(categories,d.category)?categories[d.category]:'未提供可确认的具体原因';
      return {source:'cli',stage:'execution',code:'native_error',message:'命令行工具报告错误，'+reason+'。',committed:'unknown',recovery:inspect,providerCode:stableCode(d.code)};
    }
    const gateway=readProjectGatewayDiagnostic(d);
    if(gateway?.reason && ['gateway_fenced','upstream_failed'].includes(gateway.event))
      return {source:'gateway',stage:'request',code:gateway.reason,message:gatewayReasons[gateway.reason]+
        (gateway.httpStatus?'（HTTP '+gateway.httpStatus+'）':'')+'。',httpStatus:gateway.httpStatus,committed:'unknown',recovery:inspect};
    if(d.observation==='native_terminal' && d.status==='failed')
      return {source:'cli',stage:'execution',code:'native_failed',message:'原生执行返回失败终态。',committed:'unknown',recovery:inspect};
  }
  if(event.kind==='process_exit' && typeof d.signal==='string' &&
      ['SIGTERM','SIGKILL','SIGSEGV','SIGINT','SIGHUP','SIGABRT','SIGPIPE'].includes(d.signal))
    return {source:'cli',stage:'exit',code:d.signal,message:'进程收到 '+d.signal+' 信号后退出。',committed:'unknown',recovery:inspect};
  const exitCode=event.kind==='process_exit'?d.code:d.exitCode;
  if((event.kind==='tool'||event.kind==='process_exit') && typeof exitCode==='number' && Number.isSafeInteger(exitCode) && exitCode!==0) {
    const command=event.kind==='tool';
    return {source:command?'command':'cli',stage:command?'tool':'exit',code:'nonzero_exit',exitCode,committed:'unknown',
      message:(command?'命令':'进程')+'退出码为 '+exitCode+'，终止原因需核查。',recovery:inspect,
      ...(command && typeof d.callId==='string' && {callId:d.callId})};
  }
}

export function latestFailureMessage(events:AcceptanceEvidence[]):string|undefined {
  // Return only safe summaries from this execution. Keep an independent stop reason alongside a failed submission.
  const failures=events.filter(e=>e.kind==='diagnostic' && e.detail.observation==='execution_failure')
    .map(e=>e.detail.failure as ExecutionFailure).filter(f=>f && typeof f.message==='string' && typeof f.recovery==='string');
  const stop=failures.findLast(f=>f.stage==='stop');
  const reason=failures.findLast(f=>f.stage!=='stop' && !['unknown','native_failed','nonzero_exit'].includes(f.code)) ??
    failures.findLast(f=>f.stage!=='stop');
  if(!reason && !stop)return;
  return [reason?.stage==='tool'?'本轮曾记录工具异常，需核对后续回执。':undefined,reason?.message,stop?.message,(reason??stop)?.recovery].filter(Boolean).join(' ').slice(0,900);
}
