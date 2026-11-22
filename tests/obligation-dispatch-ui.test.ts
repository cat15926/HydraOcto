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
    const root = {id:'root',conversationId:'room',owner,goal:'修复排序',state:'delegated'};
    const child = {id:'child',parentId:root.id,conversationId:'room',owner:{...owner,memberId:'Codex',instanceId:'child-instance'},
      originInvocationId:'caller-run',originSourceId:'question',currentSourceId:'question',acceptBy:'report',state:'open'};
    const source = {id:'question',conversationId:'room',kind:'a2a',requestedTargets:['Codex'],parentInvocationId:'caller-run'};
    const delivery = {sourceId:'question',id:'delivery',memberId:'Codex',status:'consumed',responseId:'reply'};
    const run = {id:'run',responseId:'reply',memberId:'Codex',conversationId:'room',status:'running',acceptance:'unknown'};
    const consumption = {sourceId:'question',deliveryId:'delivery',memberId:'Codex',responseId:'reply'};
    const detail = {conversation:{},sources:[source],deliveries:[delivery],invocations:[run],consumptions:[consumption],evidence:[]};
    function view(changes:Record<string,unknown>, parentState='delegated', childState='open') {
      const item = {...root,state:parentState};
      return renderToStaticMarkup(createElement(ObligationReceipt,{item,rows:[item,{...child,state:childState}],
        detail:{...detail,...changes},members:[],refresh:async()=>{},command:async()=>{}}));
    }
    assert.match(view({deliveries:[]}),/验证投递待核实/);
    assert.match(view({sources:[{...source,parentInvocationId:'other-caller'}]}),/验证投递待核实/);
    assert.match(view({deliveries:[{...delivery,roomMember:{id:'retired',generation:1}}]}),/验证投递待核实/);
    assert.match(view({deliveries:[{...delivery,status:'pending'}]}),/已安排 Codex 验证 · 待派发/);
    assert.match(view({deliveries:[{...delivery,status:'withdrawn'}]}),/验证投递已撤回/);
    assert.match(view({deliveries:[{...delivery,status:'held'}]}),/暂缓派发/);
    assert.match(view({consumptions:[{...consumption,sourceId:'unrelated'}]}),/缺少对应执行的凭据/);
    const pending = view({});
    assert.match(pending,/等待 Codex 验证/); assert.match(pending,/已派发 · 未确认接单/);
    assert.match(view({invocations:[{...run,acceptance:'accepted'}]}),/已派发 · 已确认接单/);
    assert.match(view({invocations:[{...run,acceptance:'not_accepted'}]}),/已确认未接单/);
    const exit = {invocationId:'run',kind:'process_exit',detail:{confirmed:true,code:143}};
    const failed = {invocations:[{...run,status:'failed'}],evidence:[exit]};
    const stopped = view(failed,'blocked','blocked');
    assert.match(stopped,/Codex 已退出，未确认接单/); assert.match(stopped,/退出码 143/);
    assert.doesNotMatch(stopped,/等待 Codex 验证|验证未通过|超时/);
    assert.doesNotMatch(view({...failed,evidence:[{...exit,invocationId:'other-run'}]}),/退出码 143|Codex 已退出/);
    assert.doesNotMatch(view(failed,'cancelled','cancelled').split('</summary>')[0],/等待 Codex 验证|Codex 已退出/);
  } finally { await vite.close(); }
});
