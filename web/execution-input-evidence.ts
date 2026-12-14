import type {AcceptanceEvidence,CollaborationInvocation} from '../shared/collaboration';

/** Input assembly, the carrier send boundary and acceptance are separate facts.
 * An exposed event precedes stdin/RPC/fetch in current adapters; it does not by
 * itself prove delivery or provider acceptance. Historical unknowns stay unknown. */
export function executionInputEvidenceLabel(event:AcceptanceEvidence,run:CollaborationInvocation):string|undefined {
  if(event.invocationId!==run.id)return undefined;
  const detail=event.detail;
  if(event.kind==='prepared')return detail.processStarted===true ? '运行进程已启动（不代表输入已接受）' : '平台已准备输入';
  if(event.kind==='exposed') {
    if(detail.source==='platform_prompt')return '平台输入已就绪（不代表已发送）';
    const carrierBoundary=detail.transport==='http'||detail.transport==='stdio'||
      typeof detail.nativeSessionId==='string'&&detail.nativeSessionId.length>0||detail.evidence==='stdin prepared';
    return carrierBoundary ? '已进入输入发送阶段（不代表已接受）' : '输入发送情况待核实';
  }
  if(event.kind==='accepted')return '运行时已确认接受输入';
  if(event.kind==='not_accepted')return '运行时明确未接受输入';
  const identity=run.executionClose?.identity;
  if(event.kind==='diagnostic'&&detail.observation==='execution_not_started'&&detail.scope==='runtime'&&identity&&
    identity.invocationId===run.id&&run.contractId===identity.contractId&&
    detail.lifecycleId===identity.lifecycleId&&detail.contractId===identity.contractId&&run.acceptance!=='accepted')
    return '本轮承载未启动，输入未发送';
  return undefined;
}
