import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';

test('原委托只依据对应来源、成员、消费及执行的事实展示验证派发和接单',async () => {
  const vite = await createServer({server:{middlewareMode:true,hmr:false,watch:null},
    appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ObligationReceipt} = await vite.ssrLoadModule('/ObligationReceipt.tsx');
    const owner = {memberId:'Claude',instanceId:'owner',generation:1};
    const peerInstance={id:'child-instance',memberId:'Codex',conversationId:'room',generation:1,active:true};
    const root = {id:'root',conversationId:'room',owner,goal:'修复排序',state:'delegated'};
    const child = {id:'child',parentId:root.id,conversationId:'room',owner:{...owner,memberId:'Codex',instanceId:'child-instance'},
      originInvocationId:'caller-run',originSourceId:'question',currentSourceId:'question',acceptBy:'report',state:'open'};
    const source = {id:'question',conversationId:'room',kind:'a2a',requestedTargets:['Codex'],parentInvocationId:'caller-run',revision:1};
    const delivery = {sourceId:'question',id:'delivery',memberId:'Codex',status:'consumed',responseId:'reply',roomMember:peerInstance};
    const run = {id:'run',responseId:'reply',memberId:'Codex',conversationId:'room',status:'running',acceptance:'unknown',roomMember:peerInstance,contractId:'contract'};
    const consumption = {sourceId:'question',deliveryId:'delivery',memberId:'Codex',responseId:'reply',kind:'prompt',sourceRevision:1,sourceDigest:'source-digest'};
    const contract={id:'contract',invocationId:'run',primarySourceId:'question',sourceRevision:1,sourceDigest:'source-digest',roomMember:peerInstance,snapshotOrigin:'admission'};
    const accepted={invocationId:'run',kind:'accepted',detail:{evidence:'turn/started'}};
    const detail = {conversation:{},sources:[source],deliveries:[delivery],invocations:[run],consumptions:[consumption],contracts:[contract],evidence:[],responses:[],messages:[]};
    function view(changes:Record<string,unknown>, parentState='delegated', childState='open', parentFields:Record<string,unknown>={},childFields:Record<string,unknown>={}) {
      const item = {...root,state:parentState,...parentFields};
      return renderToStaticMarkup(createElement(ObligationReceipt,{item,rows:[item,{...child,state:childState,...childFields}],
        detail:{...detail,...changes},members:[],refresh:async()=>{},command:async()=>{}}));
    }
    assert.match(view({deliveries:[]}),/验证投递待核实/);
    assert.match(view({sources:[{...source,parentInvocationId:'other-caller'}]}),/验证投递待核实/);
    assert.match(view({deliveries:[{...delivery,roomMember:{id:'retired',generation:1}}]}),/验证投递待核实/);
    assert.match(view({deliveries:[{...delivery,status:'pending'}]}),/已安排 Codex 验证 · 等待接单/);
    assert.match(view({deliveries:[{...delivery,status:'pending'}]},'delegated','open',{}, {followupPolicy:'atomic-followup-v1'}),/已安排 Codex 协作 · 等待接单/);
    assert.match(view({deliveries:[{...delivery,status:'withdrawn'}]}),/验证投递已撤回/);
    assert.match(view({deliveries:[{...delivery,status:'held'}]}),/暂缓派发/);
    assert.match(view({consumptions:[{...consumption,sourceId:'unrelated'}]}),/缺少对应执行的凭据/);
    const pending = view({});
    assert.match(pending,/已安排 Codex 验证 · 等待接单/); assert.match(pending,/已派发 · 未确认接单/);
    assert.match(view({invocations:[{...run,acceptance:'accepted'}],evidence:[accepted]}),/已派发 · 已确认接单/);
    for (const changes of [{evidence:[]},{evidence:[{...accepted,invocationId:'other-run'}]},{contracts:[]},
      {contracts:[{...contract,primarySourceId:'old-source'}]},{consumptions:[{...consumption,kind:'append'}]}]) {
      assert.doesNotMatch(view({invocations:[{...run,acceptance:'accepted'}],evidence:[accepted],...changes}),/已确认接单/);
    }
    assert.match(view({invocations:[{...run,acceptance:'not_accepted'}]}),/已确认未接单/);
    const exit = {invocationId:'run',kind:'process_exit',detail:{confirmed:true,code:143}};
    const failed = {invocations:[{...run,status:'failed'}],evidence:[exit]};
    const stopped = view(failed,'blocked','blocked');
    assert.match(stopped,/Codex 已退出，未确认接单/); assert.match(stopped,/退出码 143/);
    assert.match(stopped,/验证未完成 · 待 Claude 处理/);
    assert.match(stopped,/退出码 143 · 终止原因未知/);
    assert.doesNotMatch(stopped,/等待 Codex 验证|验证未通过|超时|已安排 Claude 接回/);
    const stop = {invocationId:'run',kind:'diagnostic',detail:{observation:'runtime_stop_requested',reason:'tool_scope'}};
    const observed = view({...failed,evidence:[stop,exit]},'blocked','blocked');
    assert.match(observed,/原生工具范围未通过核对/);
    assert.doesNotMatch(observed,/终止原因未知/);
    assert.match(view({...failed,evidence:[{...stop,invocationId:'unrelated'},exit]},'blocked','blocked'),/终止原因未知/);
    assert.match(view({...failed,evidence:[{...stop,detail:{...stop.detail,reason:'unrecognized'}},exit]},'blocked','blocked'),/终止原因未知/);
    const wake = {id:'wake',kind:'job_result',conversationId:'room',requestedTargets:['Claude'],revision:1};
    const ownerInstance={id:'owner',memberId:'Claude',conversationId:'room',generation:1,active:true};
    const returned = {...failed,sources:[source,wake],deliveries:[delivery,{id:'return',sourceId:'wake',memberId:'Claude',status:'pending',responseId:'answer',roomMember:ownerInstance}]};
    const fields = {blockedReturnSourceId:'wake',currentSourceId:'wake'};
    assert.match(view(returned,'blocked','blocked',fields),/已安排 Claude 接回/);
    assert.doesNotMatch(view(returned,'blocked','blocked',fields),/Claude 已回复/);
    const reply = {responseId:'answer',author:'member',memberId:'Claude'};
    assert.doesNotMatch(view({...returned,responses:[{id:'answer',memberId:'Claude',status:'succeeded'}],messages:[reply]},'blocked','blocked',fields),/Claude 已回复/);
    const confirmed={...returned,deliveries:[delivery,{...returned.deliveries[1],status:'consumed'}],
      consumptions:[consumption,{sourceId:'wake',deliveryId:'return',memberId:'Claude',responseId:'answer',kind:'prompt',sourceRevision:1,sourceDigest:'wake-digest'}],
      invocations:[run,{...run,id:'wake-run',responseId:'answer',memberId:'Claude',roomMember:ownerInstance,contractId:'wake-contract',acceptance:'accepted'}],
      contracts:[contract,{...contract,id:'wake-contract',invocationId:'wake-run',primarySourceId:'wake',sourceDigest:'wake-digest',roomMember:ownerInstance}],
      evidence:[...failed.evidence,{...accepted,invocationId:'wake-run'}],messages:[reply]};
    assert.match(view(confirmed,'blocked','blocked',fields),/Claude 已回复/);
    assert.doesNotMatch(view({...failed,evidence:[{...exit,invocationId:'other-run'}]}),/退出码 143|Codex 已退出/);
    assert.doesNotMatch(view(failed,'cancelled','cancelled').split('</summary>')[0],/等待 Codex 验证|Codex 已退出/);
  } finally { await vite.close(); }
});
