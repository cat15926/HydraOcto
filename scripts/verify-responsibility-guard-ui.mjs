// §26 isolated browser fixture. All initial messages enter through the real UI/HTTP.
// Subsequent member events are explicitly synthetic. No model, CLI, project or external execution.
import assert from 'node:assert/strict';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,stat,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,relative,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

export const scenarioNames=['default-off','guard-pending','prepared','delivered','reminder-blocked','wait-cancel',
  'response-lost','send-failed','late-success','late-failure','navigation-drafts','capability-missing',
  'capability-lost','private-rejected','project-consult','project-cancel','accepted-unconfirmed'];
export const browserMatrix=[
  ['default-off','真实输入并发送普通查询','选择默认关闭；无责任根/任务；普通结束不增加补交。'],
  ['guard-pending','标签点击与 Space 切换，Enter 打开说明，然后发送','持久来源 required-v1；准入前无根/接受证据，原消息显示待接单。'],
  ['prepared','从 UI 保障消息经真实 admitNext 准入','prepared 时一根一任务，根引用原消息/来源；acceptance unknown；未调用承载。'],
  ['delivered','合成成员正式 deliver 后正常退出','原根已交付，原消息仅一张责任卡，无补交。'],
  ['reminder-blocked','合成成员两次只给正文承诺并成功退出','首次恰好一次补交，第二次阻塞；无第三次执行，无伪交付。'],
  ['wait-cancel','原根登记等待，用户在原卡取消，模拟迟到观察','返回/Escape 不取消，确认取消生效；迟到信号拒绝且无新来源。'],
  ['response-lost','真实提交成功后仅回包改为503，再次点击发送','冻结同 requestId 和选择，来源唯一；不得改为未保障消息。'],
  ['accepted-unconfirmed','真实提交成功，HTTP200回包缺保障标记；首次GET刷新失败，再仅GET核对','不再次POST；原稿暂保留、禁重发；GET核实来源标记后清除准确原草稿。'],
  ['send-failed','提交前503，键盘重试','原文、选择保留；成功只有一个来源，重试同 requestId。'],
  ['late-success,late-failure','发送响应延迟，切换到另一房间并填写新草稿，再放回包','新房间文本、选择及焦点不被覆盖；原对象成功/失败受理状态准确。'],
  ['navigation-drafts','两房间分别填写不同草稿及选择，往返切换','每房选择/文本隔离，未发送无来源/任务。'],
  ['capability-missing','服务 bootstrap 未声明能力','无可用保障入口；旧服务仍可普通发送。'],
  ['capability-lost','先选择，服务关闭能力，再真实发送','明确拒绝、保稿、保选择，无来源/自动降级。'],
  ['private-rejected','先选择保障再切私聊尝试发送','就近说明不支持；私聊选择与草稿保留，无公开来源。'],
  ['project-consult','保障项目请求进入授权确认，再按只读咨询发送','原 intent 保留保障要求；未批准不派发，咨询来源仍 required-v1。'],
  ['project-cancel','保障项目请求进入授权确认，再放弃委托','原 intent 取消且保留其保障要求，无来源/根/执行。'],
  ['all','1390×900 / 390×844 独立新夹具；Tab/Space/Enter及截图','无页面横向溢出；不以合成行为宣称模型正确或独立验收通过。'],
];
const arg=name=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3);
const repository=await realpath(arg('repo-root')??resolve(dirname(fileURLToPath(import.meta.url)),'..'));
assert(arg('candidate'),'Required --candidate=<frozen isolated copy>');
const candidate=await realpath(arg('candidate')),serverFile=join(candidate,'dist/server/index.js'),staticDir=join(candidate,'dist/web');
assert.notEqual(candidate,repository,'Never use production/root candidate');
assert.notEqual(await realpath(staticDir),join(repository,'dist/web'));
await stat(serverFile);await stat(join(staticDir,'index.html'));
const base=resolve(arg('output')??join(repository,'.local-data/validation/chapter26/browser-fixtures'));
const diff=relative(join(repository,'.local-data/validation/chapter26'),base);
assert(!diff.startsWith('..')&&!isAbsolute(diff),'Output must be below chapter26');
await mkdir(base,{recursive:true,mode:0o700});const output=await mkdtemp(join(base,'run-'));
const selected=(arg('scenario')??'all').split(',');const names=selected.includes('all')?scenarioNames:selected;
assert(names.every(n=>scenarioNames.includes(n)));
for(const key of ['COLLAB_MCP_READERS','MODEL_BASE_URL','MODEL_NAME','MODEL_API_KEY'])delete process.env[key];
const {createApplication}=await import(pathToFileURL(serverFile).href);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifest={stage:'26-B',runtime:'synthetic',modelCalls:0,nativeCliCalls:0,workerStarted:false,candidate,output,
  serverSha256:sha(await readFile(serverFile)),webIndexSha256:sha(await readFile(join(staticDir,'index.html'))),
  scenarios:[],matrix:browserMatrix};
let runtimeAttempts=0;const apps=[],closers=[];
const noRuntime=()=>{runtimeAttempts++;throw Error('§26 synthetic fixture forbids all runtime/model/CLI execution');};
const json=(response,status,body)=>{response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});response.end(JSON.stringify(body));};

async function scenario(name){
  const directory=join(output,name),workspace=join(directory,'workspace');await mkdir(workspace,{recursive:true,mode:0o700});
  await writeFile(join(workspace,'README.txt'),'Synthetic responsibility-guard fixture. No real project or credentials.\n');
  const app=await createApplication({port:0,dataDir:join(directory,'db'),workspace,staticDir,startWorker:false,atomicFollowup:true,
    provider:noRuntime,collaborationRuntime:{kind:'synthetic',probe:async()=>[],invoke:noRuntime}});apps.push(app);
  const store=app.collaborationStore;
  const room=store.create({requestId:randomUUID(),title:'[合成26] '+name,memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const other=store.create({requestId:randomUUID(),title:'[合成26] 另一房间 · '+name,memberIds:['codex','claude'],defaultMemberId:'codex'}).conversation;
  const controlToken=randomBytes(24).toString('hex'),metrics={requests:[],actions:[]};
  const ids={};let phase='empty',fault,held,blockReads=false,omitCapability=name==='capability-missing';
  const detail=()=>store.detail(room.id);
  const roots=()=>store.obligations.list(room.id).filter(o=>!o.parentId);
  const run=id=>store.invocation(id);
  function syncIds(){
    const first=detail().sources.find(s=>s.kind==='user');
    if(first){ids.sourceId=first.id;ids.messageId=detail().messages.find(m=>m.sourceId===first.id&&m.author==='user')?.id;}
    const root=roots().find(o=>o.originSourceId===ids.sourceId);if(root)ids.root=root.id;
  }
  function state(){syncIds();const d=detail();return{runtime:'synthetic',modelCalls:0,nativeCliCalls:0,runtimeAttempts,workerStarted:false,name,phase,ids:{...ids},conversationId:room.id,otherConversationId:other.id,
    sources:d.sources,messages:d.messages.map(m=>({id:m.id,author:m.author,sourceId:m.sourceId,content:m.content})),
    obligations:store.obligations.operatorList(room.id),tasks:store.tasks.list(room.id),projectIntents:store.db.prepare('SELECT state,value FROM cc_project_intents WHERE conversation_id=? ORDER BY rowid').all(room.id).map(r=>({...JSON.parse(r.value),state:r.state})),
    other:{sources:store.detail(other.id).sources,obligations:store.obligations.list(other.id)},
    invocations:store.invocations(room.id).map(i=>({id:i.id,status:i.status,acceptance:i.acceptance,teardown:i.teardown,memberId:i.memberId,contract:store.contract(i.id)})),
    held:!!held,blockReads,capability:store.options.atomicFollowup===true};}
  async function save(){assert.equal(runtimeAttempts,0);await writeFile(join(directory,'state.json'),JSON.stringify(state(),null,2));await writeFile(join(directory,'metrics.json'),JSON.stringify(metrics,null,2));}
  function prepare(){
    syncIds();assert(ids.sourceId,'First message must be sent by real UI/HTTP');const b=store.admitNext();assert.equal(b?.invocations.length,1);
    const i=b.invocations[0];assert.equal(i.conversationId,room.id);ids.current=i.id;ids.author??=i.id;phase='prepared';syncIds();return i.id;
  }
  function accept(id){assert.equal(run(id).status,'prepared');store.startInvocation(id);
    store.recordEvidence(id,{kind:'session',detail:{nativeSessionId:'synthetic-'+id,nativeTurnId:'synthetic-turn-'+id,continuity:'fresh',runtime:'synthetic'}});
    store.recordEvidence(id,{kind:'accepted',detail:{runtime:'synthetic',fixture:'26-B',notRealExecution:true}});phase='running';}
  function finish(id,text){store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0,runtime:'synthetic'}});store.finish(id,'succeeded',text);}
  function tool(method,args){return store.obligations.tool(ids.current,method,args,randomUUID());}
  async function action(input){
    metrics.actions.push({at:Date.now(),...input});
    if(input.action==='arm'){assert(!held);assert(['before-fail','lost-receipt','hold-success','hold-fail','accepted-unconfirmed'].includes(input.mode));fault=input.mode;}
    else if(input.action==='release'){assert(held,'No held response');const release=held;held=undefined;release();}
    else if(input.action==='disable-capability'){store.options.atomicFollowup=false;}
    else if(input.action==='allow-reads'){blockReads=false;}
    else if(input.action==='prepare'){prepare();}
    else if(input.action==='accept'){accept(ids.current);}
    else if(input.action==='finish-ordinary'){if(!ids.current)prepare();if(run(ids.current).status==='prepared')accept(ids.current);finish(ids.current,'合成查询已经答复，当前订单数为 12。');phase='ordinary-finished';}
    else if(input.action==='deliver'){if(!ids.current)prepare();if(run(ids.current).status==='prepared')accept(ids.current);
      const summary='合成材料已核对，订单数量为 12；本次检查已完成并正式交付。';tool('obligation_deliver',{obligationId:ids.root,summary});finish(ids.current,summary);phase='delivered';}
    else if(input.action==='omit'){if(!ids.current||['succeeded','failed','cancelled','interrupted'].includes(run(ids.current).status))prepare();if(run(ids.current).status==='prepared')accept(ids.current);
      finish(ids.current,'我已看过材料，稍后继续为你跟进。此句只是合成正文，没有调用后续工具。');phase='omitted';}
    else if(input.action==='wait'){if(!ids.current)prepare();if(run(ids.current).status==='prepared')accept(ids.current);
      tool('obligation_wait',{obligationId:ids.root,kind:'event',condition:'合成审批材料已经更新',deadline:new Date(Date.now()+3_600_000).toISOString(),
        plan:{currentStatus:'已核对合成 V1，审批材料尚未齐全',resumeAction:'重新读取 V2 并核对，再向你汇报实际结论',deadlineBasis:'member_checkpoint',deadlineReason:'成员安排一小时后复查材料；并非用户指定交付截止'}});
      finish(ids.current,'当前审批材料尚未齐全；已登记等待材料更新后接回。');phase='waiting';}
    else if(input.action==='late-signal'){
      const o=store.obligations.list(room.id).find(o=>o.id===ids.root);assert(o?.wait);const before=detail().sources.length;
      try{store.obligations.signal(room.id,o.id,{requestId:randomUUID(),expectedRevision:o.revision,waitId:o.wait.id,condition:o.wait.condition,summary:'取消之后的合成迟到观察'});throw Error('Late observation was incorrectly accepted');}
      catch(e){assert.equal(e.status??e.statusCode,409,e.message);metrics.actions.push({action:'late-signal-rejected',error:e.message,status:409});}
      assert.equal(detail().sources.length,before);phase='cancelled-late-rejected';
    }else if(input.action==='assert-no-next'){assert(!store.admitNext(),'No third automatic admission allowed');}
    else if(input.action==='reset-metrics'){metrics.requests.length=0;}
    else throw Error('Unknown fixture action');
    await save();return state();
  }
  const original=app.server.listeners('request')[0];app.server.removeListener('request',original);
  app.server.on('request',(request,response)=>{
    const url=new URL(request.url,'http://127.0.0.1');
    if(url.pathname.startsWith('/__fixture/')){
      if(request.headers['x-fixture-token']!==controlToken){json(response,403,{error:'Fixture token required'});return;}
      void(async()=>{
        if(request.method==='GET'&&url.pathname==='/__fixture/state'){await save();return json(response,200,state());}
        if(request.method==='GET'&&url.pathname==='/__fixture/metrics')return json(response,200,metrics);
        assert.equal(request.method,'POST');assert.equal(url.pathname,'/__fixture/action');let raw='';for await(const c of request)raw+=c;
        return json(response,200,await action(JSON.parse(raw)));
      })().catch(e=>json(response,400,{error:e.message,stack:e.stack,runtimeAttempts}));return;
    }
    const record={at:Date.now(),method:request.method,path:url.pathname};metrics.requests.push(record);
    if(request.method==='POST'){let body='';request.on('data',c=>body+=c);request.on('end',()=>{try{record.body=JSON.parse(body);}catch{record.raw=body;}});}
    response.on('finish',()=>{record.status=response.statusCode;});
    if(blockReads&&request.method==='GET'&&(url.pathname==='/api/collaboration/bootstrap'||url.pathname==='/api/conversations/'+room.id)){
      json(response,503,{error:'合成读取故障：消息已受理，但此次核对暂不可用。'});return;
    }
    if(omitCapability&&request.method==='GET'&&url.pathname==='/api/collaboration/bootstrap'){
      const end=response.end.bind(response);response.end=(chunk,encoding,callback)=>{let body=JSON.parse(String(chunk));delete body.responsibilityGuard;
        return end(JSON.stringify(body),typeof encoding==='function'?encoding:callback);};
    }
    if(request.method==='POST'&&url.pathname==='/api/conversations/'+room.id+'/messages'&&fault){
      const mode=fault;fault=undefined;record.fault=mode;
      if(mode==='before-fail'||mode==='hold-fail'){
        request.resume();const fail=()=>json(response,503,{error:'合成发送故障：尚未受理，请保留草稿重试。'});
        if(mode==='hold-fail')held=fail;else fail();return;
      }
      const end=response.end.bind(response),writeHead=response.writeHead.bind(response);let head;
      response.writeHead=(...args)=>{head=args;response.statusCode=Number(args[0]);return response;};
      response.end=(chunk,encoding,callback)=>{
        const status=response.statusCode;record.committedStatus=status;
        const send=()=>{if(head)writeHead(...head);return end(chunk,encoding,callback);};
        if(status<200||status>=300)return send();
        record.committed=true;
        if(mode==='accepted-unconfirmed'){
          const result=JSON.parse(String(chunk));assert.equal(result.source?.responsibilityGuard,'required-v1');delete result.source.responsibilityGuard;
          blockReads=true;record.responseMarkerRemoved=true;
          writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
          return end(JSON.stringify(result),typeof encoding==='function'?encoding:callback);
        }
        if(mode==='lost-receipt'){writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});return end(JSON.stringify({error:'合成回执丢失：原消息可能已受理，请核对同一次发送。'}),typeof encoding==='function'?encoding:callback);}
        held=send;return response;
      };
    }
    original(request,response);
  });
  const address=await app.start();assert.notEqual(address.port,4310);assert.equal(new URL(address.url).hostname,'127.0.0.1');
  manifest.scenarios.push({name,url:address.url,conversationId:room.id,otherConversationId:other.id,controlToken,directory});
  await save();closers.push(async()=>{if(held){held();held=undefined;}await save();await app.close();});
}
async function close(){for(const close of closers.reverse())await close();await writeFile(join(output,'final.json'),JSON.stringify({runtimeAttempts,modelCalls:0,nativeCliCalls:0,workerStarted:false},null,2));}
try{
  for(const name of names)await scenario(name);assert.equal(runtimeAttempts,0);
  await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2));
  await writeFile(join(output,'matrix.md'),['# §26 合成浏览器矩阵','','所有用户初始消息均须从真实 UI 发送；合成成员工具仅验证状态与投影，不冒充模型验收。','',...browserMatrix.map(([n,s,e])=>`- ${n}：${s}；${e}`),''].join('\n'));
  console.log(JSON.stringify({output,manifest:join(output,'manifest.json'),scenarios:manifest.scenarios.map(({name,url})=>({name,url})),runtimeAttempts},null,2));
  if(process.argv.includes('--self-check'))await close();
  else{let closing=false;const stop=()=>{if(closing)return;closing=true;void close().then(()=>process.exit()).catch(e=>{console.error(e);process.exitCode=1;});};process.on('SIGTERM',stop);process.on('SIGINT',stop);}
}catch(e){await close();throw e;}
