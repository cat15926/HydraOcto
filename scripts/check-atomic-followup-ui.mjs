// Development-side §25-C browser checks. Independent Terra acceptance remains separate.
// node scripts/check-atomic-followup-ui.mjs --manifest=<fresh fixture manifest> --width=1390|390
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import puppeteer from 'puppeteer-core';

const arg=name=>process.argv.find(s=>s.startsWith('--'+name+'='))?.slice(name.length+3);
assert(arg('manifest'),'--manifest is required');
const manifest=JSON.parse(await readFile(resolve(arg('manifest')),'utf8'));
assert.equal(manifest.stage,'25-C');assert.equal(manifest.runtime,'synthetic');assert.equal(manifest.modelCalls,0);
const width=Number(arg('width')??1390);assert([1390,390].includes(width));
for(const item of manifest.scenarios){const url=new URL(item.url);assert.equal(url.hostname,'127.0.0.1');assert.notEqual(url.port,'4310');}
const output=join(dirname(resolve(arg('manifest'))),'browser-'+width+'-'+Date.now());await mkdir(output,{mode:0o700});
const browser=await puppeteer.launch({headless:true,executablePath:process.env.CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args:['--disable-background-networking','--no-first-run','--no-default-browser-check']});
const results=[],input='#cc-message-input',log='.cc-chat-scroll';
const wait=async(page,fn,...args)=>page.waitForFunction(fn,{timeout:12000},...args);
const key=async(page,selector,stroke='Enter')=>{await page.focus(selector);await page.keyboard.press(stroke);};
async function text(page,selector){return page.$eval(selector,node=>node.innerText);}
async function clickLabel(page,scope,label){
  const h=await wait(page,(scope,label)=>[...document.querySelectorAll(scope+' button')].find(b=>b.textContent.trim()===label&&!b.disabled&&b.getClientRects().length),scope,label);
  try{await h.asElement().click();}finally{await h.dispose();}
}
async function control(item,action,extra={}){
  const response=await fetch(item.url+'/__fixture/action',{method:'POST',headers:{'Content-Type':'application/json','x-fixture-token':item.controlToken},body:JSON.stringify({action,...extra})});
  const value=await response.json();assert(response.ok,JSON.stringify(value));assert.equal(value.runtimeAttempts,0);return value;
}
async function getFixture(item,path){const res=await fetch(item.url+'/__fixture/'+path,{headers:{'x-fixture-token':item.controlToken}});assert(res.ok);return res.json();}
async function metricsReset(item){await control(item,'reset-metrics');}
const cardFor=id=>'#message-'+id+' .cc-obligation';
const containerFor=id=>'#message-'+id+' .cc-obligation-container';
async function openCard(page,selector){await wait(page,s=>!!document.querySelector(s),selector);
  if(!(await page.$eval(selector,e=>e.open)))await key(page,selector+' > summary');
  await wait(page,s=>document.querySelector(s)?.open,selector);}
async function focusIs(page,selector){await wait(page,s=>document.activeElement===document.querySelector(s),selector);}
async function geometry(page){return page.evaluate(({input,log})=>({
  inputTop:document.querySelector(input).getBoundingClientRect().top,
  scrollTop:document.querySelector(log).scrollTop,
  draft:document.querySelector(input).value,
  active:document.activeElement?.id||document.activeElement?.getAttribute('data-record-run')||document.activeElement?.tagName,
  open:[...document.querySelectorAll('.cc-obligation')].map(e=>({id:e.closest('article').id,open:e.open})),
  documentWidth:document.documentElement.scrollWidth,viewport:innerWidth,
}),{input,log});}
function stable(before,after,{scroll=true}={}){
  assert(Math.abs(before.inputTop-after.inputTop)<=1,'Composer top moved: '+JSON.stringify({before,after}));
  if(scroll)assert(Math.abs(before.scrollTop-after.scrollTop)<=1,'History scroll moved: '+JSON.stringify({before,after}));
  assert.equal(after.draft,before.draft);assert.equal(after.active,before.active);assert.deepEqual(after.open,before.open);
}
const expectations={
  delegated:/已安排 Claude Code 协作 · 等待接单/,dispatched:/已安排 Claude Code 协作 · 等待接单/,
  'report-saved':/报告已保存 · 等待 Codex 接回/,'return-queued':/报告已保存 · 等待 Codex 接回/,
  'return-dispatched':/报告已保存 · 已安排 Codex 接回 · 等待确认接单/,
  'return-accepted':/报告已提交 · 等待 Codex 验收/,'legacy-receipt':/接回记录待核实/,
  'accepted-root-open':/报告已验收 · Codex 继续处理原目标/,delivered:/已交付/,waiting:/等待 synthetic-ci:orders-17/,
  timeout:/等待已超时/,cancelled:/已取消/,blocked:/需要处理/,versions:/报告已提交 · 等待 Codex 验收/,
  'package-wait':/等待.*资料/,'ci-wait':/等待.*CI/,'expired-wait':/等待 synthetic-ci:orders-17/,'timer-wait':/等待约定时间/,
};
const signalReasons={'package-wait':'等待平台确认资料版本。','ci-wait':'等待平台核对 CI 运行结果。',
  'expired-wait':'已到截止时间，等待平台处理。','timer-wait':'等待约定时间，由平台接回。'};

async function ordinary(page,item,result){
  assert.equal(await page.$('.cc-obligation'),null,'Ordinary query must not create a responsibility card');
  const trigger='[data-record-run="'+item.ids.author+'"]';await key(page,trigger);
  await page.waitForSelector('.cc-record-dialog[open]');
  const contents=await text(page,'.cc-record-dialog');assert.match(contents,/执行完成/);assert.doesNotMatch(contents,/已交付/);
  await page.keyboard.press('Escape');await focusIs(page,trigger);
  await key(page,trigger);await clickLabel(page,'.cc-record-dialog','在工作台查看完整记录');
  await wait(page,id=>document.querySelector('.cc-execution[data-invocation-id="'+id+'"]')?.open,item.ids.author);
  const execution=await text(page,'.cc-execution[data-invocation-id="'+item.ids.author+'"]');
  assert.match(execution,/执行完成/);assert.doesNotMatch(execution,/已交付/);
  await page.click('button[aria-label="关闭工作台"]');
  result.executionLabels={dialog:contents,workbench:execution};result.ordinaryObligations=0;
}

async function receipt(page,item,result){
  const card=cardFor(item.ids.messageId),summary=card+' > summary';
  await wait(page,s=>!!document.querySelector(s),summary);
  const label=await text(page,summary);if(expectations[item.name])assert.match(label,expectations[item.name]);
  result.summary=label;
  // Verify natural keyboard tab order around the summary as well as Enter activation.
  await page.focus(summary);await page.keyboard.press('Tab');await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
  await focusIs(page,summary);await page.keyboard.press('Enter');await wait(page,s=>document.querySelector(s)?.open,card);
  result.expanded=await text(page,card);
  if(['delegated','dispatched'].includes(item.name))assert.match(result.expanded,item.name==='delegated'?/尚未派发/:/未确认接单/);
  if(item.name==='report-saved')assert.match(result.expanded,/ORD-2/);
  if(item.name==='return-queued')assert.match(result.expanded,/原回程已入队，尚未派发/);
  if(item.name==='return-dispatched')assert.match(result.expanded,/缺少原实例的承载接受证据/);
  if(item.name==='return-accepted')assert.match(result.expanded,/原实例承载已确认接单/);
  if(item.name==='legacy-receipt'){
    assert.match(result.expanded,/旧记录缺少|未找到对应/);assert.doesNotMatch(result.summary,/已接回|已验收|已交付/);
  }
  if(item.name==='accepted-root-open')assert.doesNotMatch(result.summary,/已交付/);
  if(item.name==='waiting'){
    assert.match(result.expanded,/synthetic-ci:orders-17/);assert.match(result.summary,/截至|复查|截止/);
    assert(await page.$$eval(containerFor(item.ids.messageId)+' button',buttons=>buttons.some(b=>b.textContent==='补充实际结果'&&!b.disabled)));
  }
  if(signalReasons[item.name]){
    assert(!(await page.$$eval(containerFor(item.ids.messageId)+' button',buttons=>buttons.some(b=>b.textContent==='补充实际结果'&&!b.disabled))));
    const reasons=await page.$$eval(card+' [role=status]',nodes=>nodes.map(n=>n.textContent));
    assert(reasons.some(reason=>reason.includes(signalReasons[item.name])),JSON.stringify(reasons));
    assert.equal(item.signalHttpCheck?.status,409);assert.equal(item.signalHttpCheck.sourceCountBefore,item.signalHttpCheck.sourceCountAfter);
    assert.equal(item.signalHttpCheck.wakesBefore,item.signalHttpCheck.wakesAfter);
    result.signalAvailability={clickable:false,reason:signalReasons[item.name],http:item.signalHttpCheck};
  }
  if(item.name==='timeout')assert.match(result.expanded,/尚未|未观察|未收到|超时/);
  if(item.name==='unknown143'){
    assert.doesNotMatch(result.expanded,/验证未通过|测试失败/);
    await key(page,'[data-record-run="'+item.ids.peer+'"]');await page.waitForSelector('.cc-record-dialog[open]');
    const contents=await text(page,'.cc-record-dialog');assert.match(contents,/143/);assert.match(contents,/未知/);result.exit143=contents;
    await page.keyboard.press('Escape');await focusIs(page,'[data-record-run="'+item.ids.peer+'"]');
  }
  if(item.name==='versions'){
    assert.match(result.expanded,/第 2 版报告/);assert.match(result.expanded,/空编号置后/);
    const historical=card+' .cc-obligation-child details > summary';
    await key(page,historical);const all=await text(page,card);
    assert.match(all,/第 1 版报告/);assert.match(all,/第一版缺少空编号边界/);assert.match(all,/要求补充/);
    assert(!(await page.$$eval(card+' button',buttons=>buttons.some(b=>b.textContent.includes('确认验收')))));
  }
  // Deliberate screenshot positioning precedes, and is not part of, background stability measurements.
  await page.$eval(summary,e=>e.scrollIntoView({block:'start'}));
  await page.screenshot({path:join(output,item.name+'-expanded.png')});
  if(item.name==='versions'){
    const historical=card+' .cc-obligation-child details > summary';
    await page.$eval(historical,e=>e.scrollIntoView({block:'start'}));await page.screenshot({path:join(output,'versions-history-expanded.png')});
  }
  await page.focus(summary);await page.keyboard.press('Escape');await wait(page,s=>!document.querySelector(s)?.open,card);await focusIs(page,summary);
  await openCard(page,card);await clickLabel(page,card,'收起详情');await wait(page,s=>!document.querySelector(s)?.open,card);await focusIs(page,summary);
  result.keyboard={tabReachable:true,enterExpanded:true,escapeReturned:true,closeReturned:true};
}

async function interactive(page,item,result){
  const oldCard=cardFor(item.history.messageId),current=cardFor(item.ids.messageId);
  await openCard(page,oldCard);await openCard(page,current);
  await page.type(input,'需要保留的二十字草稿，不因后台更新而丢失。');
  await page.$eval(log,e=>{e.scrollTop=150;e.dispatchEvent(new Event('scroll',{bubbles:true}));});
  const snapshots=[];result.background=snapshots;
  for(const action of ['pulse','advance','advance','advance','advance','advance','advance','advance']){
    await page.$eval(input,e=>e.focus({preventScroll:true}));const before=await geometry(page);
    const state=await control(item,action);await delay(650);const after=await geometry(page);
    snapshots.push({action,phase:state.phase,before,after});stable(before,after);
  }
  await metricsReset(item);
  await page.type(input,'连续键入二十字检验不会触发逐字责任检查接口');await delay(650);
  const typing=await getFixture(item,'metrics');
  const responsibilityPosts=rows=>rows.filter(r=>r.method==='POST'&&/\/(obligations|recovery|recheck)(\/|$)/.test(r.path));
  assert.equal(responsibilityPosts(typing.requests).length,0);
  await metricsReset(item);const before=await geometry(page);await control(item,'burst',{count:100});await delay(900);
  const streaming=await getFixture(item,'metrics'),after=await geometry(page);stable(before,after);
  assert.equal(responsibilityPosts(streaming.requests).length,0);
  result.network={typing:typing.requests,streaming:streaming.requests,responsibilityPosts:0};
  const finalBefore=await geometry(page);await control(item,'advance');await delay(650);const finalAfter=await geometry(page);
  snapshots.push({action:'advance',phase:'delivered',before:finalBefore,after:finalAfter});stable(finalBefore,finalAfter);
}

async function blocked(page,item,result){
  const card=cardFor(item.ids.messageId),summary=card+' > summary';await openCard(page,card);
  await page.type(input,'取消和重试都必须保留聊天草稿');
  await clickLabel(page,card,'取消跟进…');await clickLabel(page,card,'返回');await focusIs(page,summary);
  await clickLabel(page,card,'取消跟进…');await page.keyboard.press('Escape');await focusIs(page,summary);
  assert.equal((await getFixture(item,'state')).obligations.find(o=>o.id===item.ids.root).state,'blocked');
  await control(item,'fail-next-retry');const requests=[];
  page.on('request',req=>{if(req.method()==='POST'&&req.url().endsWith('/retry'))requests.push(JSON.parse(req.postData()));});
  await clickLabel(page,card,'补充材料并复核…');const note='请复核合成补充材料：空订单编号应置后。';await page.type(card+' form textarea',note);
  await clickLabel(page,card,'提交材料并复核');await wait(page,s=>document.querySelector(s+' [role=alert]')?.textContent.includes('合成网络故障'),card);
  assert.equal(await page.$eval(card+' form textarea',e=>e.value),note);
  await wait(page,()=>document.activeElement?.textContent==='重试上次操作');await page.keyboard.press('Enter');await focusIs(page,summary);
  assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);
  const detail=await(await fetch(item.localDetail)).json();assert.equal(detail.sources.filter(s=>s.content.includes(note)).length,1);
  assert.equal(await page.$eval(input,e=>e.value),'取消和重试都必须保留聊天草稿');
  await clickLabel(page,card,'取消跟进…');await page.type(card+' form textarea','合成验收已结束');await clickLabel(page,card,'确认取消');
  await focusIs(page,summary);await wait(page,s=>document.querySelector(s)?.textContent.includes('已取消'),summary);
  assert.equal((await getFixture(item,'state')).obligations.find(o=>o.id===item.ids.root).state,'cancelled');
  result.retry={requestId:requests[0].requestId,attempts:requests.length,sources:1,reason:note};result.cancel={returned:true,escaped:true,confirmed:true};
}

async function expiringWait(page,item,result){
  const card=cardFor(item.ids.messageId),summary=card+' > summary';await openCard(page,card);
  await page.type(input,'等待到期也保留聊天草稿');await clickLabel(page,containerFor(item.ids.messageId),'补充实际结果');
  const note='已经看到部分日志，尚未确认最终结果。',formInput=card+' form textarea';await page.type(formInput,note);
  assert(await page.$$eval(card+' form button',buttons=>buttons.some(b=>b.textContent==='提交观察结果'&&!b.disabled)));
  const state=await control(item,'expire-soon');await delay(650);await metricsReset(item);
  await wait(page,s=>[...document.querySelectorAll(s+' form button')].some(b=>b.textContent==='提交观察结果'&&b.disabled)&&
    document.querySelector(s)?.innerText.includes('已到截止时间，等待平台处理。'),card);
  await focusIs(page,formInput);assert.equal(await page.$eval(formInput,e=>e.value),note);
  assert.equal(await page.$eval(input,e=>e.value),'等待到期也保留聊天草稿');
  const metrics=await getFixture(item,'metrics');
  assert.equal(metrics.requests.filter(r=>r.method==='POST'&&/\/obligations\//.test(r.path)).length,0);
  const after=await getFixture(item,'state');assert.equal(after.obligations.find(o=>o.id===item.ids.root).state,'waiting');
  result.deadlineForm={deadline:state.obligations.find(o=>o.id===item.ids.root).wait.deadline,notePreserved:true,focusPreserved:true,
    submitDisabled:true,requestsAfterInitialRefresh:metrics.requests};
  await page.screenshot({path:join(output,'waiting-expired-form.png')});await page.keyboard.press('Escape');await focusIs(page,summary);
}


async function postSignal(item,body){
  const response=await fetch(item.url+'/api/conversations/'+item.conversationId+'/obligations/'+item.ids.root+'/signal',{
    method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':item.csrfToken},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json()};
}
async function sidebar(page){
  if(await page.$eval('#cc-sessions',e=>e.hidden))await page.click('button[aria-label="打开会话列表"]');
  await page.waitForSelector('.cc-new-button',{visible:true});
}
async function roundTripDraft(page,item,{note,pending=false,whileAway}={}){
  const card=cardFor(item.ids.messageId),draft=await page.$eval(input,e=>e.value);
  await sidebar(page);await page.click('.cc-new-button');await wait(page,s=>!document.querySelector(s),card);
  await page.type(input,'新会话的另一份草稿');
  if(whileAway)await whileAway();
  await sidebar(page);await page.click('[data-thread-id="'+item.conversationId+'"] .cc-thread-main');
  await wait(page,s=>document.querySelector(s)?.open,card);
  assert.equal(await page.$eval(card+' form textarea',e=>e.value),note);
  assert.equal(await page.$eval(input,e=>e.value),draft);
  if(pending)await wait(page,s=>[...document.querySelectorAll(s+' button')].some(b=>b.textContent==='重试上次操作'&&!b.disabled),card);
  return {realNavigation:true,cardExpanded:true,observationDraftPreserved:true,chatDraftPreserved:true,pendingPreserved:pending};
}
async function waitExperience(page,item,result){
  const card=cardFor(item.ids.messageId),container=containerFor(item.ids.messageId),summary=card+' > summary';
  await wait(page,s=>!!document.querySelector(s),container);assert.equal(await page.$eval(card,e=>e.open),false);
  const initial=await getFixture(item,'state'),root=initial.obligations.find(o=>o.id===item.ids.root);
  const collapsed=await text(page,container);result.collapsed=collapsed;
  assert.match(collapsed,/Codex/);assert.match(collapsed,/业务方已签发审批/);
  assert.match(collapsed,/人工|通知|补充实际结果/);
  assert(await page.$$eval(container+' .cc-wait-actions button',buttons=>buttons.some(b=>b.textContent==='补充实际结果'&&b.getClientRects().length&&!b.disabled)), 'Direct action must be visible without expanding');
  if(item.name==='wait-legacy'){
    assert.doesNotMatch(collapsed,/成员安排复查|用户指定截止|排序已修复/);
    await openCard(page,card);const details=await text(page,card);assert.doesNotMatch(details,/核对最新签发材料|成员安排一小时后复查/);
    result.legacy={planAbsent:!root.wait.plan,noInventedPlan:true};return;
  }
  assert.match(collapsed,/排序已修复/);assert.match(collapsed,/整体验收仍受阻/);assert.match(collapsed,/成员安排复查/);
  await page.type(input,'其他对话操作期间也要保留这份草稿');
  if(item.name==='wait-cancel'){
    await clickLabel(page,container,'取消跟进…');await page.keyboard.press('Escape');
    assert.equal((await getFixture(item,'state')).obligations.find(o=>o.id===item.ids.root).state,'waiting');
    await clickLabel(page,container,'取消跟进…');await clickLabel(page,card,'返回');
    assert.equal((await getFixture(item,'state')).obligations.find(o=>o.id===item.ids.root).state,'waiting');
    await clickLabel(page,container,'取消跟进…');await page.type(card+' form textarea','不再等待此项外部材料');await clickLabel(page,card,'确认取消');
    await wait(page,s=>document.querySelector(s)?.innerText.includes('已取消'),summary);
    const before=await getFixture(item,'state');assert.equal(before.obligations.find(o=>o.id===item.ids.root).state,'cancelled');
    const late=await postSignal(item,{requestId:crypto.randomUUID(),expectedRevision:root.revision,waitId:root.wait.id,condition:root.wait.condition,summary:'取消后的迟到材料通知'});
    assert.equal(late.status,409);const after=await getFixture(item,'state');assert.equal(after.wakeCount,before.wakeCount);assert.equal(after.sourceCount,before.sourceCount);
    result.cancel={escapeSafe:true,returnSafe:true,confirmed:true,lateRejected:late,unchangedWakes:after.wakeCount};
  }else{
    const requests=[];page.on('request',req=>{if(req.method()==='POST'&&req.url().endsWith('/signal'))requests.push(JSON.parse(req.postData()));});
    if(item.name==='wait-retry')await control(item,'lose-next-signal-response');
    const signalResponses=[];page.on('response',r=>{if(r.request().method()==='POST'&&r.url().endsWith('/signal'))signalResponses.push(r.status());});
    if(item.name.startsWith('wait-refresh'))await control(item,'fail-refresh-after-signal');
    await clickLabel(page,container,'补充实际结果');await focusIs(page,card+' form textarea');
    const expanded=await text(page,card);assert.match(expanded,/核对最新签发材料/);assert.match(expanded,/一小时后复查/);assert.match(expanded,/核查/);
    const note='业务方告知审批材料已更新，请读取当前文件核实签发状态。';await page.type(card+' form textarea',note);
    if(item.name==='wait-plan')result.navigation=await roundTripDraft(page,item,{note});
    if(item.name==='wait-navigation'){
      const other=containerFor(item.ids.alternateMessageId),otherCard=cardFor(item.ids.alternateMessageId);
      await clickLabel(page,other,'补充实际结果');await page.type(otherCard+' form textarea','另一份责任的观察草稿');
      assert.equal(await page.$eval(card+' form textarea',e=>e.value),note);
      result.navigation=await roundTripDraft(page,item,{note,whileAway:()=>control(item,'revise-wait-record')});
      assert(await page.$eval(otherCard,e=>e.open));assert.equal(await page.$eval(otherCard+' form textarea',e=>e.value),'另一份责任的观察草稿');
      await wait(page,s=>document.querySelector(s)?.innerText.includes('委托已更新'),card);
      assert(await page.$$eval(card+' form button',bs=>bs.some(b=>b.textContent==='提交观察结果'&&b.disabled)));
      const newer=await getFixture(item,'state');assert.equal(newer.obligations.find(o=>o.id===item.ids.root).revision,root.revision+1);assert.equal(newer.wakeCount,0);assert.equal(requests.length,0);
      result.navigation.originalRevision=root.revision;result.navigation.currentRevision=root.revision+1;result.navigation.staleSubmitBlocked=true;result.navigation.otherObligationDraftPreserved=true;
      await page.$eval(summary,e=>e.scrollIntoView({block:'start'}));await page.screenshot({path:join(output,item.name+'-stale-draft.png')});return;
    }
    await clickLabel(page,card,'提交观察结果');
    if(item.name.startsWith('wait-refresh')){
      await wait(page,s=>document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败'),container);
      assert.deepEqual(signalResponses,[200]);assert.equal(requests.length,1);assert.equal(await page.$(card+' form'),null);
      const failedText=await text(page,container);assert(!failedText.includes('尚未收到操作回执'));assert(!failedText.includes('重试上次操作'));
      const committed=await getFixture(item,'state');assert.equal(committed.obligations.find(o=>o.id===item.ids.root).state,'open');assert.equal(committed.wakeCount,1);
      await page.screenshot({path:join(output,item.name+'-read-failed.png')});
      await sidebar(page);await page.click('.cc-new-button');await wait(page,s=>!document.querySelector(s),card);await page.type(input,'已提交后的新会话草稿');
      await control(item,'allow-refresh');await sidebar(page);await page.click('[data-thread-id="'+item.conversationId+'"] .cc-thread-main');
      await wait(page,s=>document.querySelector(s)?.open,card);assert.equal(await page.$(card+' form'),null);
      assert.equal(await page.$eval(input,e=>e.value),'其他对话操作期间也要保留这份草稿');
      let focusRace;
      if(item.name==='wait-refresh'||item.name==='wait-refresh-focus-fail'){
        const held=[];let gate=true,releaseReady;const ready=new Promise(resolve=>{releaseReady=resolve;});
        await page.setRequestInterception(true);
        const intercept=req=>{if(gate&&req.method()==='GET'&&req.url()===item.url+'/api/collaboration/bootstrap'){held.push(req);releaseReady();}else void req.continue();};
        page.on('request',intercept);
        try{
          await clickLabel(page,container,'刷新进度');
          let timer;try{await Promise.race([ready,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Manual refresh GET was not intercepted')),12000);})]);}finally{clearTimeout(timer);}
          await page.focus(input);await page.type(input,'，刷新期间继续输入');
          const before=await page.$eval(input,e=>({draft:e.value,start:e.selectionStart,end:e.selectionEnd,focused:document.activeElement===e}));
          const fail=item.name==='wait-refresh-focus-fail';if(fail)await control(item,'fail-refresh-reads');
          gate=false;await Promise.all(held.map(req=>req.continue()));
          if(fail)await wait(page,s=>document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败')&&!document.querySelector(s+' .cc-wait-refresh button')?.disabled,container);
          else await wait(page,s=>!document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败'),container);
          await delay(100);
          const after=await page.$eval(input,e=>({draft:e.value,start:e.selectionStart,end:e.selectionEnd,focused:document.activeElement===e}));
          assert.deepEqual(after,before,'Delayed refresh completion must not steal focus or change composer draft/selection');focusRace={before,after,getFailed:fail,passed:true};
          if(fail)await page.screenshot({path:join(output,item.name+'-failed-focus-retained.png')});
        }finally{page.off('request',intercept);await page.setRequestInterception(false);}
        if(item.name==='wait-refresh-focus-fail'){
          await control(item,'allow-refresh');await clickLabel(page,container,'刷新进度');
          await wait(page,s=>!document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败'),container);await focusIs(page,summary);
        }
      }else{
        await control(item,'fail-refresh-reads');
        const refreshButton=container+' .cc-wait-refresh button';await page.focus(refreshButton);
        const failedRead=page.waitForResponse(r=>r.request().method()==='GET'&&r.url()===item.url+'/api/collaboration/bootstrap'&&r.status()===503,{timeout:12000});
        await page.keyboard.press('Enter');await failedRead;
        await wait(page,s=>document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败')&&!document.querySelector(s+' .cc-wait-refresh button')?.disabled,container);
        await page.screenshot({path:join(output,item.name+'-second-read-failed.png')});
        await focusIs(page,refreshButton);
        await control(item,'allow-refresh');await page.keyboard.press('Enter');
        await wait(page,s=>!document.querySelector(s)?.innerText.includes('操作已记录，页面刷新失败'),container);await focusIs(page,summary);
      }
      assert.equal(requests.length,1);const metrics=await getFixture(item,'metrics');
      assert.equal(metrics.requests.filter(r=>r.method==='POST'&&/\/obligations\//.test(r.path)).length,1);
      assert(metrics.requests.some(r=>r.method==='GET'&&r.path==='/api/collaboration/bootstrap'));
      const final=await getFixture(item,'state');assert.equal(final.wakeCount,1);assert.equal(final.sourceCount,committed.sourceCount);
      result.refreshFailure={http200:true,notUnknownReceipt:true,formCleared:true,realNavigation:true,onlyGetRefresh:true,signalPosts:1,uniqueWakes:1,...(focusRace?{focusRace}:{repeatedGetFailureFocusRetained:true,keyboardEnterRetry:true,focusReturnedToSummary:true})};
      await page.$eval(summary,e=>e.scrollIntoView({block:'start'}));await page.screenshot({path:join(output,item.name+'-refreshed.png')});return;
    }
    if(item.name==='wait-retry'){
      await wait(page,s=>document.querySelector(s+' [role=alert]')?.textContent.includes('合成网络故障'),card);
      assert.equal(await page.$eval(card+' form textarea',e=>e.value),note);
      const committed=await getFixture(item,'state');assert.equal(committed.obligations.find(o=>o.id===item.ids.root).state,'open');assert.equal(committed.wakeCount,1);
      result.navigation=await roundTripDraft(page,item,{note,pending:true});
      await control(item,'lose-next-signal-response');const retryButton=card+' .cc-obligation-actions > button';
      await page.focus(retryButton);
      const failedRetry=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/signal')&&r.status()===503,{timeout:12000});
      await page.keyboard.press('Enter');await failedRetry;
      await wait(page,s=>!document.querySelector(s+' .cc-obligation-actions > button')?.disabled&&document.querySelector(s+' [role=alert]')?.textContent.includes('合成网络故障'),card);
      await page.screenshot({path:join(output,item.name+'-second-post-failed.png')});await focusIs(page,retryButton);
      await page.keyboard.press('Enter');await wait(page,s=>!document.querySelector(s+' form'),card);
      assert.equal(requests.length,3);assert.deepEqual(requests[0],requests[1]);assert.deepEqual(requests[0],requests[2]);
      result.lostReceipt={commitBeforeRetry:true,requestId:requests[0].requestId,attempts:3,repeatedPostFailureFocusRetained:true,keyboardEnterRetry:true};
    }else await wait(page,s=>!document.querySelector(s+' form'),card);
    assert.equal(requests[0].expectedRevision,root.revision,'Navigation must preserve the original form revision');
    await openCard(page,card);const afterSignal=await getFixture(item,'state');const resumed=afterSignal.obligations.find(o=>o.id===item.ids.root);
    assert.equal(resumed.state,'open');assert.equal(resumed.wait.signal.summary,note);assert.equal(afterSignal.wakeCount,1);assert(!resumed.delivery);
    const rendered=await text(page,card);assert(rendered.includes(note));assert.match(rendered,/用户|人工/);
    const duplicate=await postSignal(item,requests[0]);assert.equal(duplicate.status,200);
    const afterDuplicate=await getFixture(item,'state');assert.equal(afterDuplicate.wakeCount,afterSignal.wakeCount);assert.equal(afterDuplicate.sourceCount,afterSignal.sourceCount);
    result.signal={summary:note,source:resumed.wait.signal.origin,uniqueWakes:1,duplicateStatus:duplicate.status,notDelivered:true};
    if(item.name==='wait-recheck'){
      await control(item,'resume-recheck');await wait(page,s=>document.querySelector(s)?.innerText.includes('审批仍未签发'),summary);
      const state=await getFixture(item,'state'),o=state.obligations.find(o=>o.id===item.ids.root);
      assert.equal(o.state,'waiting');assert(!o.delivery);assert.notEqual(o.wait.id,root.wait.id);
      result.recheck={synthetic:true,materialSigned:false,stillIncomplete:true,sameRoot:o.id,newWait:o.wait.id};
    }else{
      await control(item,'accept-return');await wait(page,s=>document.querySelector(s)?.innerText.includes('Codex 已接回'),summary);
      const state=await getFixture(item,'state');assert.equal(state.invocations.filter(i=>i.status==='running').length,1);assert.equal(state.wakeCount,1);
      result.returned={synthetic:true,ownerAccepted:true,uniqueWakes:state.wakeCount};
    }
  }
  assert.equal(await page.$eval(input,e=>e.value),'其他对话操作期间也要保留这份草稿');
  await page.$eval(summary,e=>e.scrollIntoView({block:'start'}));await page.screenshot({path:join(output,item.name+'-flow.png')});
}

try{
  for(const item of manifest.scenarios){
    const page=await browser.newPage(),errors=[],result={name:item.name,width,status:'failed'};results.push(result);
    page.on('pageerror',e=>errors.push(e.message));
    try{
      await page.setViewport({width,height:width===390?844:900});
      await page.goto(item.url,{waitUntil:'networkidle2'});await page.waitForSelector(input,{visible:true});
      await page.waitForSelector('#message-'+item.ids.messageId);
      if(item.name.startsWith('wait-'))await waitExperience(page,item,result);
      else if(item.name==='ordinary')await ordinary(page,item,result);
      else if(item.name==='queued')assert.equal(await page.$('.cc-obligation'),null);
      else if(item.name==='private'){
        const local=await(await fetch(item.localDetail)).text();assert(local.includes(item.ids.privateMarker));
        await page.goto(item.observerUrl,{waitUntil:'networkidle2'});await wait(page,()=>document.body.innerText.includes('公开合成消息'));
        assert(!(await page.evaluate(marker=>document.body.innerText.includes(marker),item.ids.privateMarker)));
        result.privateProjection={localRetained:true,observerExcluded:true,unsupportedPrivateDelegation:item.ids.privateDelegationRejected};
      }else{
        await receipt(page,item,result);
        if(item.name==='interactive')await interactive(page,item,result);
        if(item.name==='blocked')await blocked(page,item,result);
        if(item.name==='waiting')await expiringWait(page,item,result);
      }
      const overflow=await page.evaluate(()=>({page:document.documentElement.scrollWidth,viewport:innerWidth}));
      assert(overflow.page<=overflow.viewport+1,JSON.stringify(overflow));assert.deepEqual(errors,[]);
      result.overflow=overflow;result.status='passed';await page.screenshot({path:join(output,item.name+'.png')});
    }catch(error){result.error=error.message;result.stack=error.stack;await page.screenshot({path:join(output,item.name+'-failed.png')}).catch(()=>{});}
    finally{result.pageErrors=errors;await page.close();await writeFile(join(output,'result.json'),JSON.stringify({stage:'25-C',side:'developer',runtime:'synthetic',modelCalls:0,candidate:manifest.candidate,width,results},null,2));}
  }
}finally{await browser.close();}
const failed=results.filter(r=>r.status!=='passed');console.log(JSON.stringify({output,passed:results.length-failed.length,failed:failed.map(r=>({name:r.name,error:r.error}))},null,2));
// All evidence writes and browser.close() have settled. End only this acceptance driver;
// idle HTTP client connections must not leave a finished check process hanging.
process.exit(failed.length?1:0);
