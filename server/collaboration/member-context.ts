import type { CollaborationStore } from './store.js';
import type { ExecutionContractSnapshot, MemberContextMode, MemberContextSnapshot, RuntimeMemberContextMode, RoomMemberInstance, SourceWork } from '../../shared/collaboration.js';
import { AppError, canonical } from '../store.js';

const text = {type:'string', minLength:1};
const read = {name:'member_context_read', description:'Read the work record frozen for this room member and this action.', inputSchema:{type:'object',properties:{},additionalProperties:false}};
const write = {name:'member_note_write', description:'Save a short personal working note in this private conversation. Supply source factor IDs from your current work record when referring to evidence.',inputSchema:{type:'object',properties:{content:{...text,maxLength:2000},parentIds:{type:'array',items:text,maxItems:16}},required:['content'],additionalProperties:false}};

const resume={name:'member_resume_original',description:'Continue the original public assignment in a fresh turn. Only the original public request and its existing permissions carry over. Accepts no text or parameters.',inputSchema:{type:'object',properties:{},additionalProperties:false}};

const select = {
  name: 'member_expression_select',
  description: 'Choose wording approved for the intended recipients that matches your independent assessment. Use the observation ID and a 1-based option number from your private record.',
  inputSchema: {type:'object', properties:{observationId:text, choice:{type:'integer',minimum:1,maximum:8}}, required:['observationId','choice'],additionalProperties:false},
};

export function runtimeMemberContextMode(state?: MemberContextSnapshot): RuntimeMemberContextMode|undefined {
  return state?.mode === 'public' && (state.publicStatement || state.factors.length > 0) ? 'writing' : state?.mode;
}

export function canRequestPublicStatement(source: SourceWork): boolean {
  return source.memberContextPolicy === 'member-context-v1' && !source.publicStatement && !source.visibility &&
    (!source.projectWork || source.expressionPolicy==='invitation-v1' && source.kind==='user') && !source.projectConsultation && !source.projectReview && !source.projectRepair &&
    !source.projectCiRepair && !source.crossRef && !source.actionRef && !source.excerptRefs?.length;
}

export function requiresFreshMemberContext(state?: MemberContextSnapshot) {
  const mode = runtimeMemberContextMode(state);
  return mode === 'private' || mode === 'writing';
}

export function memberContextTools(mode?: RuntimeMemberContextMode, statementReturn=false) {
  if(statementReturn && mode==='private')return [read,resume];
  return mode === 'private' ? [read, write, select] : mode ? [read] : [];
}

export function memberContextToolAllowed(mode: RuntimeMemberContextMode|undefined, name:string,statementReturn=false) {
  if (name===resume.name)return statementReturn && mode==='private';
  if (mode === 'private' || mode === 'writing' || name === read.name || name === write.name || name === select.name) {
    return memberContextTools(mode,statementReturn).some(t => t.name === name);
  }
  return true;
}

function materials(store:CollaborationStore, member:RoomMemberInstance, mode:MemberContextMode, cutoff:number, statementSourceId?:string, privateSourceId?:string) {
  return (statementSourceId ? store.factors.statementMaterials(statementSourceId,member,cutoff) : privateSourceId ? store.factors.privateRecord(privateSourceId,member,cutoff) : store.factors.snapshot(member.conversationId,member,mode,cutoff))
    .map(({id, version, kind, content, parentIds, sourceRef, issuer, expressionOptions}) => ({
      id, version, kind, content, parentIds, sourceRef, issuer, ...(expressionOptions && {expressionOptions}),
    }));
}

export function freezeMemberContext(store:CollaborationStore, member:RoomMemberInstance|undefined, source:SourceWork, cutoff?:number): MemberContextSnapshot|undefined {
  if (!member || !member.active || member.conversationId!==source.conversationId || !Number.isSafeInteger(cutoff) ||
      source.memberContextPolicy!=='member-context-v1' || source.projectWork || source.projectReview || source.projectRepair ||
      source.projectCiRepair || source.crossRef || source.actionRef || source.excerptRefs?.length) return;
  const scope = source.visibility;
  if(scope?.kind==='private' && scope.memberIds.length===1 && scope.memberIds[0]===member.memberId && store.factors.statementReturn(source.id))
    return {mode:'private',statementReturn:true,instanceId:member.id,generation:member.generation,cutoff:cutoff!,factors:[],obligations:[]};
  const scopedStatement=source.publicStatement && source.expressionPolicy==='invitation-v1';
  const mode = scope?.kind==='private' && !scope.revealedAt && !scopedStatement ? 'private' : 'public';
  if (mode==='private' && (scope!.memberIds.length!==1 || scope!.memberIds[0]!==member.memberId)) return;
  const statement = mode === 'public' && source.publicStatement === true && (!scope || scopedStatement && scope.memberIds.includes(member.memberId)) &&
    source.requestedTargets.length === 1 && source.requestedTargets[0] === member.memberId;
  const statementSourceId=statement && source.expressionPolicy ? source.id : undefined;
  const factors = mode === 'private' || statement ? materials(store,member,mode,cutoff!,statementSourceId,mode==='private' ? source.id : undefined) : [];
  const preparation=mode==='private' && store.factors.isPreparation(source.id);
  if (mode==='private' && !preparation && factors.length===0) return;
  const obligations = statementSourceId ? [] : store.obligations.list(member.conversationId)
    .filter(o => o.owner.instanceId===member.id && o.owner.generation===member.generation && o.state!=='cancelled' && o.state!=='delivered')
    .map(o => ({id:o.id,revision:o.revision,goal:o.goal,state:o.state,
      ...(mode==='public' && !scope && !statement && source.progressPolicy==='adaptive-v1' &&
        o.currentSourceId===source.id && o.parentId && o.reviewOrigin && o.version &&
        {reportBinding:{obligationId:o.id,version:o.version}}),
      ...(o.wait && o.state==='waiting' && {wait:o.wait.condition})}));
  if (!statement && !preparation && factors.length === 0 && obligations.length === 0) return;
  return {mode,...(statementSourceId && {statementSourceId}),...(statement && {publicStatement:true as const}),instanceId:member.id,generation:member.generation,cutoff:cutoff!,factors,obligations};
}

/** The public speaker receives approved wording with no handles into the personal record. */
export function visibleMemberRecord(snapshot: MemberContextSnapshot) {
  const factors = snapshot.mode === 'private' ? snapshot.factors : snapshot.factors.map(({kind, content}) => ({kind, content}));
  return {factors, obligations: snapshot.obligations};
}

export function validateMemberContext(store:CollaborationStore, contract:ExecutionContractSnapshot) {
  const snap=contract.memberContext;
  if (!snap) return;
  const member=contract.roomMember;
  if (!member || member.id!==snap.instanceId || member.generation!==snap.generation || !store.roomMembers.isCurrent(member) ||
      !snap.statementReturn && requiresFreshMemberContext(snap) && canonical(materials(store,member,snap.mode,snap.cutoff,snap.statementSourceId,snap.mode==='private'?contract.primarySourceId:undefined)) !== canonical(snap.factors)) {
    throw new AppError(409,'成员资料的授权已变化，请从当前会话重新开始。','member_context_changed');
  }
}

export function memberContextTool(store:CollaborationStore, invocationId:string, name:string, args:Record<string,unknown>, callId:string) {
  const contract = store.contract(invocationId);
  const state = contract.memberContext;
  const run = store.invocation(invocationId);
  if (!state || !memberContextToolAllowed(runtimeMemberContextMode(state),name,state.statementReturn) || run.status!=='running' || run.acceptance!=='accepted' || (run.cancelRevision??0)!==0) {
    throw new AppError(403,'当前执行不能读写这份工作记录。');
  }
  store.visibility.validateInvocation(invocationId);
  validateMemberContext(store,contract);
  if(name===resume.name && Object.keys(args).length===0 && state.statementReturn){
    store.db.prepare('UPDATE cc_statement_returns SET requested=1 WHERE callback=?').run(contract.primarySourceId!);
    return {accepted:true};
  }
  if (name===read.name && Object.keys(args).length===0) return visibleMemberRecord(state);
  if (name === select.name) {
    const {observationId,choice} = args;
    const observation = state.factors.find(f => f.id === observationId && f.kind === 'observation');
    if (Object.keys(args).length !== 2 || !observation?.expressionOptions || typeof choice !== 'number' ||
        !Number.isSafeInteger(choice) || choice < 1 || choice > observation.expressionOptions.length) {
      throw new AppError(400,'只能从本轮私密材料所列的观点中选择。');
    }
    return store.factors.select(invocationId,{requestId:callId, observationId:observation.id, choice});
  }
  if (name!==write.name || Object.keys(args).some(k=>!['content','parentIds'].includes(k)) || typeof args.content!=='string' ||
      !args.content.trim() || args.content.length>2000 || !callId || callId.length>160) throw new AppError(400,'工作笔记参数无效。');
  const parents=args.parentIds;
  if (parents!==undefined && (!Array.isArray(parents) || parents.length>16 || parents.some(id=>typeof id!=='string' || !state.factors.some(f=>f.id===id)))) {
    throw new AppError(400,'工作笔记只能引用本轮有权使用的材料。');
  }
  return store.factors.note(invocationId,{requestId:callId,content:args.content,...(parents && {parentIds:parents as string[]})});
}
