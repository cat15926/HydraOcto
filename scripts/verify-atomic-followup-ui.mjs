// §25-C browser fixture. Domain/HTTP/UI evidence only: zero model, CLI, project or network execution.
// A frozen candidate supplies BOTH server and web dist. Never serves the production dist or database.
import assert from 'node:assert/strict';
import {createHash, randomUUID, randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, readFile, realpath, stat, writeFile} from 'node:fs/promises';
import {dirname, join, relative, resolve, isAbsolute} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const scenarioNames=['ordinary','queued','delegated','dispatched','report-saved','return-queued','return-dispatched','return-accepted',
  'legacy-receipt','accepted-root-open','delivered','waiting','package-wait','ci-wait','expired-wait','timer-wait',
  'timeout','unknown143','cancelled','blocked','versions','interactive','private','wait-plan','wait-retry','wait-recheck','wait-cancel','wait-legacy','wait-navigation','wait-refresh','wait-refresh-normal','wait-refresh-focus-fail'];
const waitPlan={currentStatus:'排序已修复，整体验收仍受阻',resumeAction:'核对最新签发材料，重新运行原测试，再汇报完整验收结论',deadlineBasis:'member_checkpoint',deadlineReason:'成员安排一小时后复查；这不是用户指定的业务截止。'};
const labels={
  'wait-refresh-focus-fail':'刷新失败也不抢输入焦点','wait-refresh-normal':'正常刷新后焦点归位','wait-refresh':'命令已成功但页面刷新失败','wait-navigation':'跨会话和跨责任保留草稿及原版本','wait-plan':'普通事件观察与负责人接回','wait-retry':'提交后回执丢失重试','wait-recheck':'观察后核查仍不满足','wait-cancel':'取消等待及迟到观察','wait-legacy':'旧等待不补造计划',ordinary:'独立查询已答复',queued:'用户消息排队',delegated:'协作排队',dispatched:'已派发但尚未接受',
  'report-saved':'报告保存后执行未退出','return-queued':'回报已安排接回','return-dispatched':'回报承载尚未接受','return-accepted':'负责人已接回待验收',
  'legacy-receipt':'旧报告缺少接回证据','accepted-root-open':'报告已验收但原目标未交付',delivered:'原目标已正式交付',waiting:'单人等待外部结果',
  'package-wait':'资料包等待不接受人工代填','ci-wait':'含保留句柄的 CI 等待','expired-wait':'截止后尚未处理的旧等待','timer-wait':'定时等待由平台接回',
  timeout:'等待到期但业务结果未知',unknown143:'退出143不等于验证失败',cancelled:'原目标已取消',blocked:'补充材料与失败重试',
  versions:'两版报告与退回原因',interactive:'历史阅读与后台状态更新',private:'本机用户与成员及旁观视角'};

export const browserMatrix=[
  ['ordinary','从会话打开已答复消息，再打开执行详情和工作台记录','无责任卡/协作接回/用户验收；弹窗及工作台的执行成功仅表示执行完成，不能写任务已交付'],
  ['queued','查看用户消息和排队状态','未创建责任链；不得把排队说成成员已接单'],
  ['delegated,dispatched','Tab 到原用户消息旁状态，Enter 展开','已安排协作与真实承载接受严格区分；dispatchStarted 不是 accepted'],
  ['report-saved','从原用户消息旁一次展开报告正文；可另用已有执行详情入口','报告已保存，但无接回接受证据；不能显示已验收/已交付；不要求新增独立执行按钮'],
  ['return-queued,return-dispatched,return-accepted','逐个打开负责人接回状态','只有 Delivery+Consumption+Invocation+accepted 完整证据才显示负责人已接回；报告提交不等于任务交付'],
  ['legacy-receipt','展开旧报告及执行入口','原报告仍可读；deliveredAt 单独存在不证明已接回，不伪造执行链接或完成状态'],
  ['accepted-root-open,delivered','对照两房原消息旁状态','报告验收后负责人继续原目标；只有 root.delivered 显示已交付'],
  ['waiting,timeout,unknown143','查看等待对象、期限及失败原因','等待对象与期限可见；到期表示未观察到结果；143/unknown 不可表述为业务测试失败'],
  ['package-wait,ci-wait,expired-wait,timer-wait','Tab/Enter 展开状态，查看补充结果入口及就近原因','均无可点击“补充实际结果”：资料包等平台确认版本、CI等核对真实运行、过期待平台处理、定时等平台接回；普通waiting仍可补充'],
  ['package-wait,ci-wait,expired-wait,timer-wait','辅助HTTP：针对原等待调用一次正式signal接口','服务拒绝且责任/来源/回程数量不变；此结果为合成HTTP边界验证，不冒充UI或真实CI验收'],
  ['waiting','展开补充实际结果表单并填写草稿，控制端 expire-soon 后等待本地截止','保留表单草稿、聊天草稿和焦点；提交观察结果禁用且就近说明已到截止时间；本地到期不产生signal或责任查询POST'],
  ['cancelled','展开历史、查看当前操作','已取消清楚可见；无继续等待、假重试或用户替 Agent 验收'],
  ['versions','展开最新报告、历史第一版、退回原因','两版内容/顺序/作者/退回原因明确；历史不被覆盖；用户无替负责人验收按钮'],
  ['interactive','Tab/Enter 展开原消息状态、报告、执行详情；关闭详情','最短一次展开即可读报告；Escape/关闭后焦点回到正确触发器；Tab 不陷阱'],
  ['interactive','展开第一条旧报告，输入草稿，再推进第二条报告的后台状态','旧报告仍展开，草稿/焦点保留；历史阅读不被拉到末尾；状态更新时输入框顶边差≤1 CSS px'],
  ['interactive','输入连续20字，记录 metrics；再对活动执行 burst 100 个 text 事件','打字或流式片段不逐字/逐token POST责任检查；允许既有路由预览去抖和合并详情读取'],
  ['blocked','取消跟进→返回；再次取消表单按 Escape','不更改责任状态；确认区键盘可达；返回原状态触发器；草稿不丢失'],
  ['blocked','控制端 fail-next-retry；UI补充材料并复核→提交→错误→重试上次操作','错误就近、保留补充材料和聊天草稿；重试同一请求ID；成功回焦点；不意外重复创建来源'],
  ['private','本机用户查看专属资料，再公开旁观；对照两成员 GET投影视角','本机可见 retained 私密内容；旁观和无权成员不可见；读取不扩大其他成员上下文；不支持私密委托明确拒绝且无公开A2A'],
  ['wait-plan,wait-retry,wait-recheck,wait-cancel,wait-legacy,wait-navigation,wait-refresh,wait-refresh-normal,wait-refresh-focus-fail','原消息旁直接补充结果或取消；核对复查时间、结果来源、负责人接回及材料仍不满足','拆分触发与后续动作；人工观察不是通过证明；未知回执同请求重试且唯一接回；取消拒绝迟回；旧记录不伪造计划'],
  ['all','以上逐项在1390×900、390×844执行，检查长报告和状态换行','页面 scrollWidth≤innerWidth+1；长内容只在所属区域换行/滚动；按钮可达，无全页横向溢出'],
];

const arg=(name)=>process.argv.find(value=>value.startsWith('--'+name+'='))?.slice(name.length+3);
const selfCheck=process.argv.includes('--self-check');
const ownRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const repository=await realpath(arg('repo-root')??ownRoot);
const candidateArg=arg('candidate');
assert(candidateArg,'Required: --candidate=/absolute/path/to/frozen-candidate (no root build)');
const candidate=await realpath(candidateArg), serverFile=join(candidate,'dist/server/index.js'), staticDir=join(candidate,'dist/web');
assert(candidate!==repository,'Production/root candidate is forbidden');
assert((await realpath(staticDir))!==join(repository,'dist/web'),'Production/root static dir is forbidden');
assert(await stat(join(staticDir,'index.html'))); assert(await stat(serverFile));
const selection=(arg('scenario')??'all').split(',');
const selected=selection.includes('all')?scenarioNames:selection;
assert(selected.every(name=>scenarioNames.includes(name)),'Unknown scenario');
const base=resolve(arg('output')??join(repository,'.local-data/validation/chapter25/25-c-work/browser-fixtures'));
const diff=relative(resolve(repository,'.local-data/validation/chapter25/25-c-work'),base);
assert(!diff.startsWith('..')&&!isAbsolute(diff),'Output must stay under .local-data/validation/chapter25/25-c-work');
await mkdir(base,{recursive:true,mode:0o700});
const output=await mkdtemp(join(base,'run-'));
// Disable ambient external MCP/legacy model configuration before constructing the isolated app.
for(const key of ['COLLAB_MCP_READERS','MODEL_BASE_URL','MODEL_NAME','MODEL_API_KEY'])delete process.env[key];
const {createApplication}=await import(pathToFileURL(serverFile).href);
const apps=[], manifest={stage:'25-C',runtime:'synthetic',modelCalls:0,nativeCliCalls:0,workerStarted:false,
  candidate,serverSha256:createHash('sha256').update(await readFile(serverFile)).digest('hex'),
  webIndexSha256:createHash('sha256').update(await readFile(join(staticDir,'index.html'))).digest('hex'),output,scenarios:[],matrix:browserMatrix};
let runtimeAttempts=0;
const noRuntime=()=>{runtimeAttempts++;throw Error('Synthetic fixture forbids runtime/model/native execution');};
const json=(response,status,body)=>{response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});response.end(JSON.stringify(body));};

async function makeScenario(name){
  const directory=join(output,name),workspace=join(directory,'workspace');
  await mkdir(workspace,{recursive:true,mode:0o700});
  await writeFile(join(workspace,'README.txt'),'Synthetic §25-C workspace. No real project or credentials.\n');
  const app=await createApplication({port:0,dataDir:join(directory,'db'),workspace,staticDir,startWorker:false,atomicFollowup:true,
    provider:noRuntime,collaborationRuntime:{kind:'synthetic',probe:async()=>[],invoke:noRuntime}});
  apps.push(app);
  const store=app.collaborationStore, room=store.create({requestId:randomUUID(),title:'[合成25-C] '+labels[name],memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  let clock=Date.now();store.options.clock=()=>clock;
  let phase='empty',ids={},history,failNextRetry=false,failNextSignalResponse=false,failRefreshAfterSignal=false,failRefreshReads=false,fixtureInjection,signalHttpCheck;
  const metrics={requests:[],actions:[]};
  const read=(id)=>store.obligations.list(room.id).find(o=>o.id===id);
  const tool=(id,method,args)=>(store.obligations.tool(id,method,args,randomUUID())).obligation;
  const accepted=id=>store.recordEvidence(id,{kind:'accepted',detail:{runtime:'synthetic',fixture:'25-C',notRealExecution:true}});
  function admit(accept=true){const batch=store.admitNext();assert(batch?.invocations.length===1,'Expected exactly one isolated admission');
    const run=batch.invocations[0];assert.equal(run.conversationId,room.id);store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'session',detail:{nativeSessionId:'synthetic-'+run.id,nativeTurnId:'synthetic-turn-'+run.id,continuity:'fresh',runtime:'synthetic'}});
    if(accept)accepted(run.id);return run.id;}
  function finish(id,text='本轮已结束（合成承载）。'){store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0,runtime:'synthetic'}});store.finish(id,'succeeded',text);}
  function send(text){const source=store.send(room.id,{requestId:randomUUID(),content:text}).source;
    const message=store.detail(room.id).messages.find(m=>m.sourceId===source.id&&m.author==='user');return {sourceId:source.id,messageId:message.id};}
  function begin(){ids={...send('@Codex 请 Claude 核对合成订单材料，核对后由你判断并向我汇报。')};phase='queued';}
  function report(summary='材料 V1 中，ORD-2 应排在 ORD-10 前；合成核对结论通过。',outcome='passed'){
    tool(ids.peer,'obligation_report',{obligationId:ids.child,version:read(ids.child).version,outcome,summary});}
  function review(decision='accept',reason='已独立核对报告依据，继续处理用户的原目标。'){
    tool(ids.returned,'obligation_review_report',{obligationId:ids.root,childId:ids.child,
      reportRevision:read(ids.child).reportReceipts.at(-1).reportRevision,decision,reason,
      ...(decision==='accept'&&store.contract(ids.returned).reportOutcomeReviewPolicy==='explicit-v1'&&{reviewedOutcome:read(ids.child).report.outcome})});}
  async function advance(){
    if(phase==='queued'){
      ids.author=admit();store.requestCollaboration(ids.author,randomUUID(),{targets:['claude'],content:'请核对排序并报告依据。',
        delivery:{goal:'交付订单材料核对结论',version:'材料 V1',acceptance:'给出预期顺序、实际顺序和证据'}});
      const rows=store.obligations.list(room.id);ids.root=rows.find(o=>!o.parentId&&o.originSourceId===ids.sourceId).id;
      ids.child=rows.find(o=>o.parentId===ids.root).id;finish(ids.author,'已登记协作，等待 Claude 核对。');phase='delegated';
    }else if(phase==='delegated'){ids.peer=admit(false);phase='dispatched';
    }else if(phase==='dispatched'){accepted(ids.peer);phase='accepted';
    }else if(phase==='accepted'){report();phase='report-saved';
    }else if(phase==='report-saved'){finish(ids.peer,'核对报告已保存。');phase='return-queued';
    }else if(phase==='return-queued'){ids.returned=admit(false);phase='return-dispatched';
    }else if(phase==='return-dispatched'){accepted(ids.returned);phase='return-accepted';
    }else if(phase==='return-accepted'){review();phase='accepted-root-open';
    }else if(phase==='accepted-root-open'){
      tool(ids.returned,'obligation_deliver',{obligationId:ids.root,summary:'合成订单核对已完成：ORD-2、ORD-10，报告已复核。'});
      finish(ids.returned,'合成订单核对已完成：ORD-2、ORD-10，报告已复核。');phase='delivered';
    }else throw Error('This phase has no advance action: '+phase);
  }
  async function reach(target){for(let n=0;phase!==target&&n<12;n++)await advance();assert.equal(phase,target);}
  async function waiting(){const planned=name.startsWith('wait-');
    ids={...send(planned?'@Codex 排序修复后请继续跟进业务方签发审批，核对材料并重新运行原测试，向我汇报。':'@Codex 等合成 CI 核对结果出来后告诉我。'),author:undefined};ids.author=admit();
    ids.root=tool(ids.author,'obligation_wait',{goal:planned?'修复排序并满足完整验收条件':'向用户交付合成 CI 结果',kind:'event',condition:planned?'业务方已签发审批':'synthetic-ci:orders-17',deadline:new Date(clock+3_600_000).toISOString(),
      ...(store.contract(ids.author).waitPresentationPolicy==='explicit-v1'&&{plan:planned?waitPlan:{...waitPlan,currentStatus:'合成核对结果待确认',resumeAction:'核对实际日志并告知结果'}})}).id;
    finish(ids.author,planned?'合成成员：排序已修复，整体验收仍受阻。等待业务方签发审批；材料更新后请补充实际结果，由我核对最新材料并重新运行原测试。':'已登记等待 synthetic-ci:orders-17。');phase='waiting';}
  async function seed(){
    if(name==='ordinary'){ids=send('@Codex 当前合成订单数据库共有多少条数据？');ids.author=admit();finish(ids.author,'合成数据共有 42 条订单。');phase='ordinary';assert.equal(store.obligations.list(room.id).length,0);return;}
    if(['waiting','timeout','cancelled'].includes(name)||name.startsWith('wait-')){await waiting();
      if(name==='wait-legacy'){const row=structuredClone(read(ids.root));delete row.wait.plan;
        store.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(row),row.id);
        fixtureInjection={kind:'legacy_wait_without_plan',note:'Synthetic historical record: no inferred status, resume action or deadline basis.'};}
      if(name==='wait-navigation'){const first={...ids};await waiting();const second={...ids};
        ids={...first,alternateMessageId:second.messageId,alternateRoot:second.root};}
      if(name==='wait-recheck')await writeFile(join(workspace,'approval.json'),JSON.stringify({signed:false,issuer:'Synthetic audit office'}));
      if(name==='timeout'){clock+=3_600_000;store.obligations.reconcile();phase='timeout';assert.equal(read(ids.root).wait.resolution.kind,'timeout');}
      if(name==='cancelled'){const o=read(ids.root);await store.obligations.decide(room.id,o.id,{requestId:randomUUID(),expectedRevision:o.revision,decision:'cancel',reason:'合成取消验收'});phase='cancelled';}return;}
    if(['package-wait','ci-wait','expired-wait','timer-wait'].includes(name)){
      await waiting();const row=structuredClone(read(ids.root)),before=structuredClone(row.wait);
      if(name==='package-wait')row.wait.condition='package:'+row.id;
      if(name==='ci-wait')row.wait.condition='等待 ci:synthetic_pull:'+('a'.repeat(40))+' 的结果';
      if(name==='expired-wait')row.wait.deadline=new Date(clock-1000).toISOString();
      if(name==='timer-wait'){row.wait.kind='timer';row.wait.condition='约定时间核对合成材料';}
      // Intentionally injected old/corner waiting records, not actual CI/package execution.
      // The worker stays off so the exact pre-reconciliation UI state remains observable.
      store.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(row),row.id);
      fixtureInjection={kind:'synthetic_wait_record',fields:['condition','kind','deadline'],before,after:structuredClone(row.wait),
        note:'Isolated SQLite only; no real CI, package completion, runtime or new acceptance evidence.'};
      phase=name;return;
    }
    if(name==='blocked'){ids=send('@Codex 请持续跟进合成材料校对。');ids.author=admit();ids.root=tool(ids.author,'obligation_open',{goal:'校对合成材料后交付'}).id;
      finish(ids.author);ids.returned=admit();finish(ids.returned);assert.equal(read(ids.root).state,'blocked');phase='blocked';return;}
    if(name==='private'){
      const marker='SYNTHETIC-PRIVATE-ONLY-CODEX-'+randomUUID();
      const f=store.factors.issue(room.id,{requestId:randomUUID(),memberId:'codex',content:marker});
      const source=store.send(room.id,{requestId:randomUUID(),content:'仅 Codex 可见的合成资料。请独立核对。',privateTo:['codex']}).source;
      ids={sourceId:source.id,messageId:store.detail(room.id).messages.find(m=>m.sourceId===source.id&&m.author==='user').id,author:admit(),privateMarker:marker,factorId:f.factorId};
      let rejected;try{store.requestCollaboration(ids.author,randomUUID(),{targets:['claude'],content:'转交私密资料',delivery:{goal:'私密核对',acceptance:'结论'}});}catch(error){rejected=error.message;}
      assert(rejected,'Unsupported private handoff must reject');ids.privateDelegationRejected=rejected;
      finish(ids.author,'已独立核对私密资料（合成）。');
      // Observer intentionally excludes internal system records. Use a normal public user source and reply.
      const published=send('@Codex 请答复这条公开合成消息，不引用私密资料。');ids.publicMessageId=published.messageId;
      const publicRun=admit();finish(publicRun,'公开合成消息：本机用户可查看保留资料，旁观者只见公开部分。');
      phase='private';return;
    }
    begin();
    if(name==='interactive'){await reach('delivered');history=structuredClone(ids);
      for(let i=1;i<=20;i++)store.systemMessage(room.id,'合成历史记录 '+i+'：用于测试阅读锚点，不是模型回复。');begin();await reach('delegated');return;}
    if(name==='legacy-receipt'){await reach('return-queued');const child=structuredClone(read(ids.child));
      // Explicit legacy-data injection, not new receipt evidence: the referenced old return source no longer exists.
      child.reportReceipts[0]={...child.reportReceipts[0],returnSourceId:'legacy-unresolved-return',deliveredAt:new Date().toISOString()};
      delete child.reportReceipts[0].returnDeliveryId;delete child.reportReceipts[0].returnSourceDigest;delete child.reportReceipts[0].returnSourceRevision;
      store.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(child),child.id);phase='legacy-receipt';return;}
    if(name==='unknown143'){await reach('report-saved');store.recordEvidence(ids.peer,{kind:'process_exit',detail:{confirmed:true,code:143,runtime:'synthetic'}});
      store.finish(ids.peer,'interrupted','仅确认退出码 143，业务结果未知。',undefined,8,'runtime_unknown');phase='unknown143';return;}
    if(name==='versions'){await reach('return-accepted');review('supplement','第一版缺少空编号边界，请补充原始依据。');finish(ids.returned,'请补充空编号边界。');
      ids.peer=admit();report('第二版补充：空编号置后，ORD-2 在 ORD-10 前；附合成原始依据。');finish(ids.peer,'第二版报告已提交。');ids.returned=admit();phase='return-accepted';return;}
    await reach(name);
  }
  const state=()=>({name,label:labels[name],runtime:'synthetic',modelCalls:0,runtimeAttempts,phase,conversationId:room.id,ids,history,fixtureInjection,signalHttpCheck,
    wakeCount:ids.root?Number(store.db.prepare('SELECT count(*) AS n FROM cc_obligation_wait_wakes WHERE obligation_id=?').get(ids.root).n):0,
    sourceCount:store.detail(room.id).sources.length,obligations:store.obligations.operatorList(room.id),invocations:store.invocations(room.id).map(i=>({id:i.id,status:i.status,acceptance:i.acceptance,teardown:i.teardown})),csrfToken:app.csrfToken});
  await seed();
  const controlToken=randomBytes(24).toString('hex'), original=app.server.listeners('request')[0];app.server.removeListener('request',original);
  app.server.on('request',(request,response)=>{
    const url=new URL(request.url??'/','http://127.0.0.1');
    if(url.pathname.startsWith('/api/')){const entry={at:Date.now(),method:request.method,path:url.pathname};metrics.requests.push(entry);
      if(request.method==='POST'&&/\/obligations\//.test(url.pathname)){let body='';request.on('data',chunk=>{body+=chunk;});request.on('end',()=>{try{entry.body=JSON.parse(body);}catch{entry.parseError=true;}});}}
    if(url.pathname.startsWith('/__fixture/')){
      void(async()=>{
        assert(['127.0.0.1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress));
        if(request.headers.origin)assert.equal(request.headers.origin,'http://'+request.headers.host);
        assert.equal(request.headers['x-fixture-token'],controlToken,'Fixture control token required');
        if(request.method==='GET'&&url.pathname==='/__fixture/state')return json(response,200,state());
        if(request.method==='GET'&&url.pathname==='/__fixture/metrics')return json(response,200,metrics);
        assert.equal(request.method,'POST');assert.equal(url.pathname,'/__fixture/action');
        let raw='';for await(const chunk of request){raw+=chunk;assert(raw.length<16_000);}
        const input=JSON.parse(raw);metrics.actions.push({at:Date.now(),action:input.action});
        if(input.action==='advance')await advance();
        else if(input.action==='reset-metrics')metrics.requests=[];
        else if(input.action==='fail-next-retry')failNextRetry=true;
        else if(input.action==='lose-next-signal-response')failNextSignalResponse=true;
        else if(input.action==='fail-refresh-after-signal')failRefreshAfterSignal=true;
        else if(input.action==='allow-refresh')failRefreshReads=false;
        else if(input.action==='fail-refresh-reads')failRefreshReads=true;
        else if(input.action==='revise-wait-record'){
          assert.equal(name,'wait-navigation');const row=structuredClone(read(ids.root)),before=row.revision;row.revision++;
          store.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(row),row.id);
          fixtureInjection={kind:'synthetic_wait_revision',before,after:row.revision,note:'Only isolated optimistic concurrency revision changes, no real-world progress asserted.'};
        }
        else if(input.action==='resume-recheck'){
          assert.equal(name,'wait-recheck');assert.equal(read(ids.root).state,'open');ids.returned=admit();
          const material=JSON.parse(await readFile(join(workspace,'approval.json'),'utf8'));assert.equal(material.signed,false);
          tool(ids.returned,'obligation_wait',{obligationId:ids.root,kind:'event',condition:'业务方已签发审批',deadline:new Date(clock+3_600_000).toISOString(),
            ...(store.contract(ids.returned).waitPresentationPolicy==='explicit-v1'&&{plan:{...waitPlan,currentStatus:'已核对材料，审批仍未签发；整体验收未通过'}})});
          finish(ids.returned,'合成核查：读取 approval.json 后确认 signed=false，观察通知不构成通过证明。');phase='waiting';
        }else if(input.action==='accept-return'){assert.equal(read(ids.root).state,'open');ids.returned=admit();phase='return-accepted';}
        else if(input.action==='pulse'||input.action==='burst'){
          const run=store.invocations(room.id).findLast(i=>i.status==='running')??store.invocations(room.id).at(-1);assert(run);
          const count=input.action==='burst'?Math.min(200,Math.max(1,Number(input.count)||100)):1;
          for(let n=0;n<count;n++)store.recordEvidence(run.id,input.action==='burst'?{kind:'text',detail:{text:'合成片段'+n+' ',runtime:'synthetic'}}:
            {kind:'diagnostic',detail:{observation:'synthetic_status_refresh',runtime:'synthetic',sequence:metrics.actions.length}});
        }else if(input.action==='expire-soon'){
          assert.equal(phase,'waiting');const row=structuredClone(read(ids.root)),before=structuredClone(row.wait);
          row.wait.deadline=new Date(Date.now()+2500).toISOString();
          store.db.prepare('UPDATE cc_obligations SET value=? WHERE id=?').run(JSON.stringify(row),row.id);
          fixtureInjection={kind:'synthetic_expire_soon',fields:['deadline'],before,after:structuredClone(row.wait),
            note:'Temporary UI timer test only; unchanged revision preserves the opened form; no reconcile or return delivery.'};
          store.options.clock=()=>Date.now();
          store.recordEvidence(ids.author,{kind:'diagnostic',detail:{observation:'synthetic_deadline_refresh',runtime:'synthetic'}});
        }else if(input.action==='timeout'){assert.equal(phase,'waiting');clock+=3_600_000;store.obligations.reconcile();phase='timeout';}
        else if(input.action==='signal'){assert.equal(phase,'waiting');const o=read(ids.root);store.obligations.signal(room.id,o.id,{requestId:randomUUID(),expectedRevision:o.revision,waitId:o.wait.id,condition:o.wait.condition,summary:'合成 CI 已通过。'});phase='signalled';}
        else throw Error('Unknown fixture action');
        assert.equal(runtimeAttempts,0);await writeFile(join(directory,'state.json'),JSON.stringify(state(),null,2));return json(response,200,state());
      })().catch(error=>json(response,400,{error:error.message,runtime:'synthetic'}));return;
    }
    if(failRefreshReads&&request.method==='GET'&&(url.pathname==='/api/collaboration/bootstrap'||url.pathname==='/api/conversations/'+room.id)){
      json(response,503,{error:'合成故障：操作回执成功后的页面读取暂不可用。'});return;
    }
    if(failRefreshAfterSignal&&request.method==='POST'&&/\/obligations\/[^/]+\/signal$/.test(url.pathname)){
      failRefreshAfterSignal=false;const end=response.end.bind(response);response.end=function(...args){
        if(response.statusCode===200){failRefreshReads=true;metrics.actions.push({at:Date.now(),action:'block_refresh_after_committed_signal',httpStatus:200});}
        return end(...args);
      };
    }
    if(failNextRetry&&request.method==='POST'&&/\/obligations\/[^/]+\/retry$/.test(url.pathname)){
      failNextRetry=false;request.resume();json(response,503,{error:'合成网络故障：请保留材料并重试。',code:'synthetic_retry_failure'});return;
    }
    if(failNextSignalResponse&&request.method==='POST'&&/\/obligations\/[^/]+\/signal$/.test(url.pathname)){
      failNextSignalResponse=false;const end=response.end.bind(response),writeHead=response.writeHead.bind(response);let originalHead;
      response.writeHead=function(...args){originalHead=args;response.statusCode=Number(args[0]);return response;};
      response.end=function(chunk,encoding,callback){
        if(response.statusCode!==200){if(originalHead)writeHead(...originalHead);return end(chunk,encoding,callback);}
        metrics.actions.push({at:Date.now(),action:'lost_signal_success_response',committed:true});
        writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});
        return end(JSON.stringify({error:'合成网络故障：已提交但丢失操作回执，请重试核对同一次操作。'}),typeof encoding==='function'?encoding:callback);
      };
    }
    original(request,response);
  });
  const address=await app.start();assert.notEqual(address.port,4310);
  const descriptor={...state(),url:address.url,controlToken,directory,observerUrl:address.url+'/?observe='+room.id,
    localDetail:address.url+'/api/conversations/'+room.id,memberDetails:['codex','claude'].map(id=>address.url+'/api/conversations/'+room.id+'?viewer='+id),
    memberFactors:['codex','claude'].map(id=>address.url+'/api/conversations/'+room.id+'/factors?viewer='+id)};
  manifest.scenarios.push(descriptor);await writeFile(join(directory,'state.json'),JSON.stringify(state(),null,2));
  const detail=await(await fetch(descriptor.localDetail)).json();assert.equal(detail.conversation.id,room.id);
  if(name==='private'){
    assert(JSON.stringify(detail).includes(ids.privateMarker));
    assert(!(await(await fetch(address.url+'/api/conversations/'+room.id+'/observer')).text()).includes(ids.privateMarker));
    assert(!(await(await fetch(descriptor.memberDetails[1])).text()).includes(ids.privateMarker));
    assert((await(await fetch(descriptor.memberFactors[0])).text()).includes(ids.privateMarker));
    assert(!(await(await fetch(descriptor.memberFactors[1])).text()).includes(ids.privateMarker));
    assert.equal(store.detail(room.id).sources.filter(s=>s.kind==='a2a').length,0);
  }
  if(fixtureInjection?.kind==='synthetic_wait_record'){
    const initial=store.detail(room.id),row=read(ids.root);
    const wakesBefore=Number(store.db.prepare('SELECT count(*) AS n FROM cc_obligation_wait_wakes WHERE obligation_id=?').get(row.id).n);
    const response=await fetch(address.url+'/api/conversations/'+room.id+'/obligations/'+row.id+'/signal',{
      method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':app.csrfToken},
      body:JSON.stringify({requestId:randomUUID(),expectedRevision:row.revision,waitId:row.wait.id,condition:row.wait.condition,summary:'不得接受的合成人工结果'}),
    });
    const body=await response.json();assert.equal(response.status,409);assert(typeof body.error==='string'&&body.error);
    const after=store.detail(room.id),wakesAfter=Number(store.db.prepare('SELECT count(*) AS n FROM cc_obligation_wait_wakes WHERE obligation_id=?').get(row.id).n);
    assert.deepEqual(after.sources,initial.sources);assert.deepEqual(after.obligations,initial.obligations);assert.equal(wakesAfter,wakesBefore);
    signalHttpCheck={status:response.status,error:body.error,sourceCountBefore:initial.sources.length,sourceCountAfter:after.sources.length,wakesBefore,wakesAfter};
    descriptor.signalHttpCheck=signalHttpCheck;await writeFile(join(directory,'state.json'),JSON.stringify(state(),null,2));
  }
  return descriptor;
}

async function close(){for(const app of apps.reverse())await app.close();}
try{
  for(const name of selected)await makeScenario(name);
  assert.equal(runtimeAttempts,0);manifest.seedAssertionsPassed=true;
  await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2));
  const markdown=['# §25-C 合成浏览器验收矩阵','','本夹具只证明域状态、HTTP 投影与 UI；不构成真实 CLI/模型验收。每项均在 1390×900、390×844 操作并截图。',
    '',...browserMatrix.map(([cases,steps,expected],i)=>`## ${String(i+1).padStart(2,'0')} · ${cases}\n\n操作：${steps}\n\n预期：${expected}\n`),
    '## 控制与记录','','从 manifest.json 读取对应 url/controlToken。GET /__fixture/state、GET /__fixture/metrics；POST /__fixture/action，JSON {"action":"advance"}。所有控制请求携带 x-fixture-token。',
    'advance 顺序：queued→delegated→dispatched→accepted→report-saved→return-queued→return-dispatched→return-accepted→accepted-root-open→delivered。',
    '其他 action：pulse（仅状态事件）、burst/count（最多200个合成 text事件）、reset-metrics、fail-next-retry、waiting房的 signal/timeout/expire-soon（仅把隔离等待期限改为当前+2.5秒，保留表单版本，不reconcile/新增回程）。不要把控制 action 当产品功能。',
    '取消和重试必须点击正式 UI 按钮；fail-next-retry 在提交前注入503，lose-next-signal-response 在真实 signal 提交成功后仅替换HTTP回包为503；重试必须复用原requestId。',
    'wait-plan/retry/recheck/cancel 为新的具备等待计划的普通事件；wait-legacy 明确删除隔离记录中的plan，仅验证旧记录的诚实展示。accept-return/resume-recheck 是合成承载：后者读取夹具approval.json的signed=false，再由模拟成员登记同根新等待，不冒充真实CLI或模型自主判断。',
    '几何：在每次无内容状态刷新前后记录 #cc-message-input.getBoundingClientRect().top、聊天滚动容器scrollTop、document.activeElement、草稿值、展开details列表。状态刷新前后top差≤1px；主动展开详情另计。',
    '网络：reset-metrics 后连续输入20字，读取metrics；另reset后burst100，等待SSE合并刷新，再读metrics。不可出现逐字/逐token的责任检查/补送请求；允许既有去抖路由预览和合并详情GET。',
    '私密：本机入口用正式会话资料功能；旁观用 observerUrl；两成员投影用 memberDetails（JSON接口辅助核对，不冒充UI视角切换）。',
    'legacy-receipt 仅在该隔离SQLite中替换旧reportReceipts的不可解析returnSourceId，并保留deliveredAt。此明确标注的旧数据夹具不能作为真实接回证据。',
    'package-wait / ci-wait / expired-wait / timer-wait 仅在各自隔离SQLite替换已登记等待的condition/kind/deadline；不创建实际CI或资料包。manifest.fixtureInjection保留修改前后字段。worker关闭，保持尚未reconcile的可检查状态；启动时正式HTTP signal须409且无新增来源/回程。',
    '请记录通过/失败/未验证、页面错误、截图和几何/网络数值；seedAssertionsPassed 不代表浏览器已通过。',''].join('\n');
  await writeFile(join(output,'matrix.md'),markdown);
  console.log(JSON.stringify({runtime:'synthetic',modelCalls:0,output,manifest:join(output,'manifest.json'),matrix:join(output,'matrix.md'),
    scenarios:manifest.scenarios.map(({name,url,phase,ids})=>({name,url,phase,messageId:ids.messageId}))},null,2));
  if(selfCheck){await close();console.log('Synthetic seed/HTTP assertions passed; browser acceptance NOT performed.');}
  else{let closing=false;const stop=()=>{if(closing)return;closing=true;void close().then(()=>process.exit());};process.on('SIGTERM',stop);process.on('SIGINT',stop);}
}catch(error){await close();throw error;}
