// §26-B development browser checks; not independent Terra or real model acceptance.
// Each width must receive a fresh fixture manifest. User actions use the actual UI.
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import puppeteer from 'puppeteer-core';

const arg=name=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3);
assert(arg('manifest'),'Required --manifest=<fresh fixture manifest>');
const manifestFile=resolve(arg('manifest')),manifest=JSON.parse(await readFile(manifestFile,'utf8'));
assert.equal(manifest.stage,'26-B');assert.equal(manifest.runtime,'synthetic');assert.equal(manifest.modelCalls,0);assert.equal(manifest.workerStarted,false);
const width=Number(arg('width')??1390);assert([1390,390].includes(width));
for(const s of manifest.scenarios){const url=new URL(s.url);assert.equal(url.hostname,'127.0.0.1');assert.notEqual(url.port,'4310');}
const output=join(dirname(manifestFile),'browser-'+width+'-'+Date.now());await mkdir(output,{mode:0o700});
const browser=await puppeteer.launch({headless:true,executablePath:process.env.CHROME_PATH??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args:['--disable-background-networking','--no-first-run','--no-default-browser-check']});
const results=[],input='#cc-message-input',guard='input[name="responsibilityGuard"]',send='.cc-send-button';
const task='@Codex 请核对合成订单材料是否齐全；如暂未齐全，保持跟进并在取得结果后向我交付。';
const wait=(page,fn,...args)=>page.waitForFunction(fn,{timeout:15000},...args);
const state=async item=>{const r=await fetch(item.url+'/__fixture/state',{headers:{'x-fixture-token':item.controlToken}});assert(r.ok);const b=await r.json();assert.equal(b.runtimeAttempts,0);return b;};
const metrics=async item=>{const r=await fetch(item.url+'/__fixture/metrics',{headers:{'x-fixture-token':item.controlToken}});assert(r.ok);return r.json();};
async function control(item,action,extra={}){const r=await fetch(item.url+'/__fixture/action',{method:'POST',headers:{'Content-Type':'application/json','x-fixture-token':item.controlToken},body:JSON.stringify({action,...extra})});const b=await r.json();assert(r.ok,JSON.stringify(b));assert.equal(b.runtimeAttempts,0);return b;}
async function untilState(item,predicate){let last;for(let n=0;n<100;n++){last=await state(item);if(predicate(last))return last;await delay(60);}assert.fail('Fixture state timed out: '+JSON.stringify(last));}
async function label(page,scope,value){const h=await wait(page,(s,t)=>[...document.querySelectorAll(s+' button')].find(b=>b.textContent.trim()===t&&!b.disabled&&b.getClientRects().length),scope,value);try{await h.asElement().click();}finally{await h.dispose();}}
async function clickLabelFor(page,selector){const h=await page.$(selector);assert(h);const l=await h.evaluateHandle(n=>n.closest('label'));try{assert(l.asElement(),'Checkbox needs a clickable label');await l.asElement().click();}finally{await l.dispose();await h.dispose();}}
async function choose(page,id){
  const row='[data-thread-id="'+id+'"] .cc-thread-main';await page.waitForSelector(row);
  const visible=()=>page.$eval('#cc-sessions',n=>{const s=getComputedStyle(n),r=n.getBoundingClientRect();return !n.hidden&&!n.inert&&s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.left>=-1&&r.right>0;});
  if(!await visible()){await page.waitForSelector('button[aria-label="打开会话列表"]',{visible:true});await page.click('button[aria-label="打开会话列表"]');}
  await wait(page,()=>{const n=document.querySelector('#cc-sessions'),r=n?.getBoundingClientRect();return n&&!n.hidden&&!n.inert&&r.width>0&&r.left>=-1&&n.querySelector('[aria-controls="cc-sessions"]')?.getAttribute('aria-expanded')==='true';});
  await page.waitForSelector(row,{visible:true});await page.click(row);
  await wait(page,s=>document.querySelector(s)?.getAttribute('aria-current')==='page',row);
  await page.waitForSelector(input,{visible:true});
}
async function setText(page,text){await page.waitForSelector(input,{visible:true});await wait(page,s=>!document.querySelector(s).disabled,input);await page.focus(input);await page.keyboard.down('Meta');await page.keyboard.press('KeyA');await page.keyboard.up('Meta');await page.keyboard.type(text);assert.equal(await page.$eval(input,n=>n.value),text);}
async function setGuard(page,value){await page.waitForSelector(guard);await wait(page,s=>!document.querySelector(s).disabled,guard);if(await page.$eval(guard,n=>n.checked)!==value){await page.focus(guard);await page.keyboard.press('Space');}assert.equal(await page.$eval(guard,n=>n.checked),value);}
async function clickSend(page,keyboard=false){await wait(page,s=>!document.querySelector(s).disabled,send);if(keyboard){await page.focus(send);await page.keyboard.press('Enter');}else await page.click(send);}
async function draft(page){return page.evaluate(({input,guard})=>{const n=document.querySelector(input),g=document.querySelector(guard);return{text:n.value,guard:!!g?.checked,active:document.activeElement===n,start:n.selectionStart,end:n.selectionEnd};},{input,guard});}
const rootCard=id=>'[data-obligation-id="'+id+'"] > .cc-obligation';
async function card(page,id){const s=rootCard(id);await page.waitForSelector(s);if(!await page.$eval(s,n=>n.open)){await page.focus(s+' > summary');await page.keyboard.press('Enter');}await wait(page,s=>document.querySelector(s)?.open,s);return page.$eval(s,n=>n.innerText);}
async function posted(item){return(await metrics(item)).requests.filter(r=>r.method==='POST'&&r.path==='/api/conversations/'+item.conversationId+'/messages');}
async function sendTask(page,item,{guarded=true,text=task}={}){await setText(page,text);await setGuard(page,guarded);await clickSend(page);return untilState(item,s=>s.sources.some(x=>x.kind==='user'));}
function invariant(s){assert.equal(s.runtimeAttempts,0);assert.equal(s.modelCalls,0);assert.equal(s.workerStarted,false);}
function noRoot(s){assert.equal(s.obligations.length,0);assert.equal(s.tasks.length,0);}
function queued(s,content=task){invariant(s);assert.equal(s.sources.filter(x=>x.kind==='user').length,1);const source=s.sources.find(x=>x.kind==='user');assert.equal(source.responsibilityGuard,'required-v1');assert.equal(source.routingContent,content);noRoot(s);assert.equal(s.invocations.length,0);}
function oneRoot(s){invariant(s);assert.equal(s.obligations.length,1);assert.equal(s.tasks.length,1);const o=s.obligations[0];assert.equal(o.originSourceId,s.ids.sourceId);assert.equal(o.guardOrigin.messageId,s.ids.messageId);assert.equal(o.taskId,s.tasks[0].id);assert.equal(o.owner.memberId,'codex');assert.equal(o.goal,task);assert.equal(s.sources.filter(x=>x.kind==='task').length,0);return o;}
async function pending(page,s){const sel='.cc-guard-pending[data-source-id="'+s.ids.sourceId+'"]';await page.waitForSelector(sel);assert.match(await page.$eval(sel,n=>n.innerText),/责任保障.*待接单/);assert.equal(await page.$('.cc-obligation'),null);}
async function guardReset(page){await wait(page,({input,guard})=>document.querySelector(input)?.value===''&&!document.querySelector(guard)?.checked,{input,guard});}

async function check(page,item,result){
  assert.equal((await state(item)).sources.length,0,'Fresh fixture required for each width');
  if(item.name==='capability-missing'){
    assert.equal(await page.$eval('body',(_,s)=>{const n=document.querySelector(s);return !!n&&!n.disabled;},guard),false);
    await setText(page,'@Codex 合成普通查询：当前订单数量是多少？');await clickSend(page);
    const s=await untilState(item,s=>s.sources.length===1);noRoot(s);assert.equal(s.sources[0].responsibilityGuard,undefined);result.state=s;return;
  }
  await page.waitForSelector(guard);assert.equal(await page.$eval(guard,n=>n.checked),false,'New draft must default off');
  if(item.name==='navigation-drafts'){
    await setText(page,'房间 A 的未发送草稿');await setGuard(page,true);await choose(page,item.otherConversationId);
    assert.equal(await page.$eval(guard,n=>n.checked),false);await setText(page,'房间 B 的未发送草稿');await choose(page,item.conversationId);
    assert.equal((await draft(page)).text,'房间 A 的未发送草稿');assert.equal((await draft(page)).guard,true);
    await choose(page,item.otherConversationId);assert.equal((await draft(page)).text,'房间 B 的未发送草稿');assert.equal((await draft(page)).guard,false);
    result.state=await state(item);assert.equal(result.state.sources.length,0);assert.equal(result.state.other.sources.length,0);return;
  }
  if(item.name==='guard-pending'){
    const before=await page.$eval(input,n=>n.getBoundingClientRect().top);
    // Test the label hit area and keyboard sequence separately from programmatic checkbox state.
    await clickLabelFor(page,guard);assert.equal(await page.$eval(guard,n=>n.checked),true);
    await page.focus(guard);await page.keyboard.press('Space');assert.equal(await page.$eval(guard,n=>n.checked),false);
    await page.keyboard.press('Space');await page.keyboard.press('Tab');
    await wait(page,()=>document.activeElement?.getAttribute('aria-label')==='责任保障说明');await page.keyboard.press('Enter');
    await page.waitForSelector('.cc-guard-help',{visible:true});assert.match(await page.$eval('.cc-guard-help',n=>n.innerText),/平台先登记任务责任.*自动提醒一次/);
    await page.keyboard.press('Escape');await wait(page,()=>document.activeElement?.getAttribute('aria-label')==='责任保障说明');
    const after=await page.$eval(input,n=>n.getBoundingClientRect().top);result.toggleHeightDelta=after-before;assert(Math.abs(after-before)<=1,'Toggling guard moved composer');
    const s=await sendTask(page,item);queued(s);await pending(page,s);await guardReset(page);result.state=s;return;
  }
  if(item.name==='default-off'){
    const s=await sendTask(page,item,{guarded:false,text:'@Codex 合成普通查询：当前订单数量是多少？'});noRoot(s);assert.equal(s.sources[0].responsibilityGuard,undefined);
    const finished=await control(item,'finish-ordinary');noRoot(finished);assert.equal(finished.sources.length,1);assert.equal(finished.invocations.length,1);
    await wait(page,id=>!!document.querySelector('[data-record-run="'+id+'"]'),finished.ids.author);assert.equal(await page.$('.cc-obligation'),null);result.state=finished;return;
  }
  if(item.name==='accepted-unconfirmed'){
    await control(item,'arm',{mode:'accepted-unconfirmed'});await setText(page,task);await setGuard(page,true);await clickSend(page);
    await page.waitForSelector('[data-guard-send-state="unconfirmed"]',{visible:true});
    assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);assert.equal(await page.$eval(send,n=>n.disabled),true);
    const initial=await untilState(item,s=>s.sources.length===1&&s.blockReads);queued(initial);
    const first=await posted(item);assert.equal(first.length,1);assert.equal(first[0].status,200);assert.equal(first[0].responseMarkerRemoved,true);
    await page.focus('[data-guard-send-refresh]');await page.keyboard.press('Enter');
    await wait(page,()=>document.querySelector('[data-guard-send-state="unconfirmed"]')?.textContent.includes('合成读取故障'));
    await wait(page,()=>document.activeElement===document.querySelector('[data-guard-send-refresh]'));
    assert.equal((await posted(item)).length,1);assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);
    await control(item,'allow-reads');await page.keyboard.press('Enter');await guardReset(page);
    await wait(page,()=>!document.querySelector('[data-guard-send-state]'));
    assert.equal((await posted(item)).length,1,'Known accepted command must never be POSTed again');
    const s=await state(item);queued(s);await pending(page,s);result.state=s;result.postCount=1;return;
  }
  if(['send-failed','response-lost'].includes(item.name)){
    await control(item,'arm',{mode:item.name==='send-failed'?'before-fail':'lost-receipt'});
    await setText(page,task);await setGuard(page,true);await clickSend(page,true);
    const expectedError=item.name==='send-failed'?'合成发送故障：尚未受理，请保留草稿重试。':'合成回执丢失：原消息可能已受理，请核对同一次发送。';
    await wait(page,message=>document.querySelector('[data-guard-send-state="send_failed"]')?.textContent.includes(message),expectedError);
    assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);
    const first=await posted(item);assert.equal(first.length,1);assert.equal(first[0].body.responsibilityGuard,true);
    await clickSend(page,true);const s=await untilState(item,s=>s.sources.length===1);await guardReset(page);
    const posts=await posted(item);assert.equal(posts.length,2);assert.equal(posts[0].body.requestId,posts[1].body.requestId);assert.deepEqual(posts[0].body,posts[1].body);
    queued(s);await pending(page,s);result.retryPosts=posts;result.state=s;return;
  }
  if(['late-success','late-failure'].includes(item.name)){
    await control(item,'arm',{mode:item.name==='late-success'?'hold-success':'hold-fail'});
    await setText(page,task);await setGuard(page,true);await clickSend(page);await untilState(item,s=>s.held);
    await choose(page,item.otherConversationId);await setText(page,'另一房间正在编辑，迟回不能清掉这条草稿。');await setGuard(page,true);
    await page.focus(input);await page.keyboard.press('ArrowLeft');const before=await draft(page);
    await control(item,'release');await untilState(item,s=>!s.held);await delay(350);const after=await draft(page);
    assert.deepEqual(after,before,'Late response touched new room draft/focus/selection');result.lateDraft={before,after};
    await choose(page,item.conversationId);
    if(item.name==='late-success'){await guardReset(page);queued(await state(item));}
    else{assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);assert.equal((await state(item)).sources.length,0);}
    result.state=await state(item);return;
  }
  if(item.name==='capability-lost'){
    await setText(page,task);await setGuard(page,true);await control(item,'disable-capability');await clickSend(page);
    await wait(page,()=>/当前服务未启用责任保障|无法按原要求发送|暂不支持责任保障/.test(document.body.innerText));
    assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);const s=await state(item);assert.equal(s.sources.length,0);noRoot(s);result.state=s;return;
  }
  if(item.name==='private-rejected'){
    await setText(page,task);await setGuard(page,true);await page.click('.cc-audience-trigger');await page.waitForSelector('.cc-audience-menu',{visible:true});
    await page.click('.cc-audience-menu label');await wait(page,()=>document.querySelector('.cc-audience-menu input[type="checkbox"]')?.checked===true);
    await label(page,'.cc-audience-menu','应用');await wait(page,()=>!document.querySelector('.cc-audience-menu'));
    await wait(page,()=>document.activeElement===document.querySelector('.cc-audience-trigger'));
    await page.click('.cc-audience-trigger');await page.waitForSelector('.cc-audience-menu',{visible:true});await page.keyboard.press('Escape');
    await wait(page,()=>!document.querySelector('.cc-audience-menu')&&document.activeElement===document.querySelector('.cc-audience-trigger'));
    await page.click('.cc-audience-trigger');await page.waitForSelector('.cc-audience-menu',{visible:true});await page.click(input);
    await wait(page,s=>!document.querySelector('.cc-audience-menu')&&document.activeElement===document.querySelector(s),input);
    await page.click('.cc-audience-trigger');await page.waitForSelector('.cc-audience-menu',{visible:true});
    await page.keyboard.down('Shift');await page.keyboard.press('Tab');await page.keyboard.press('Tab');await page.keyboard.up('Shift');
    await wait(page,()=>!document.querySelector('.cc-audience-menu'));result.privateMenu={labelChecked:true,applied:true,escapeClosed:true,outsideClosed:true,tabExitClosed:true};
    // A disabled send or an explicit HTTP rejection is acceptable; neither may silently send.
    if(!await page.$eval(send,n=>n.disabled))await clickSend(page);
    await wait(page,()=>/责任保障[^。\n]*(?:公开|私聊|不支持)|(?:私聊|当前发送范围)[^。\n]*(?:不支持|责任保障)/.test(document.body.innerText));
    assert.equal((await draft(page)).text,task);assert.equal((await draft(page)).guard,true);
    assert.equal(await page.$eval('.cc-audience-trigger',n=>n.dataset.private),'true');const s=await state(item);assert.equal(s.sources.length,0);noRoot(s);result.state=s;return;
  }
  if(['project-consult','project-cancel'].includes(item.name)){
    const content='@Codex 请修改 main.ts 中的订单排序代码，并运行原有测试。';await setText(page,content);await setGuard(page,true);await clickSend(page);
    let s=await untilState(item,s=>s.projectIntents.length===1);assert.equal(s.sources.length,0);assert.equal(s.invocations.length,0);noRoot(s);
    assert.equal(s.projectIntents[0].input.responsibilityGuard,true);await page.waitForSelector('.cc-project-intent',{visible:true});
    assert.match(await page.$eval('.cc-project-guard-note',n=>n.innerText),/责任保障/);
    await label(page,'.cc-project-intent',item.name==='project-consult'?'按只读咨询发送':'放弃委托');
    s=await untilState(item,s=>s.projectIntents[0]?.state=== (item.name==='project-consult'?'sent':'cancelled'));
    assert.equal(s.projectIntents[0].input.responsibilityGuard,true);
    if(item.name==='project-consult'){queued(s,content);assert.equal(s.sources[0].projectConsultation,true);await pending(page,s);}
    else{assert.equal(s.sources.length,0);assert.equal(s.invocations.length,0);noRoot(s);}
    result.state=s;return;
  }
  let s=await sendTask(page,item);queued(s);await pending(page,s);
  s=await control(item,'prepare');let o=oneRoot(s);assert.equal(s.invocations.length,1);assert.equal(s.invocations[0].status,'prepared');assert.equal(s.invocations[0].acceptance,'unknown');
  assert.equal(s.invocations[0].contract.responsibilityGuard,'required-v1');
  await page.waitForSelector(rootCard(o.id));await wait(page,id=>!document.querySelector('.cc-guard-pending[data-source-id="'+id+'"]'),s.ids.sourceId);
  assert.equal(await page.$$('.cc-obligation').then(x=>x.length),1);result.prepared=s;
  if(item.name==='prepared'){result.card=await card(page,o.id);assert.doesNotMatch(result.card,/已交付|真实承载已确认接单/);result.state=s;return;}
  if(item.name==='delivered'){
    s=await control(item,'deliver');o=oneRoot(s);assert.equal(o.state,'delivered');assert.equal(s.sources.length,1);assert.equal(s.invocations.length,1);
    await wait(page,id=>/已交付/.test(document.querySelector('[data-obligation-id="'+id+'"]')?.innerText??''),o.id);result.card=await card(page,o.id);result.state=s;return;
  }
  if(item.name==='reminder-blocked'){
    s=await control(item,'omit');o=oneRoot(s);assert.equal(o.reminderCount,1);assert.equal(s.sources.filter(x=>x.kind==='job_result').length,1);assert.notEqual(o.state,'delivered');
    s=await control(item,'omit');o=oneRoot(s);assert.equal(o.state,'blocked');assert.equal(o.reminderCount,1);assert.equal(s.invocations.length,2);assert.equal(s.sources.filter(x=>x.kind==='job_result').length,1);
    await control(item,'assert-no-next');await wait(page,id=>/需要处理|受阻|阻塞/.test(document.querySelector('[data-obligation-id="'+id+'"]')?.innerText??''),o.id);
    result.card=await card(page,o.id);assert.doesNotMatch(result.card,/已交付/);result.state=s;return;
  }
  assert.equal(item.name,'wait-cancel');s=await control(item,'wait');o=oneRoot(s);assert.equal(o.state,'waiting');
  const container='[data-obligation-id="'+o.id+'"]';await wait(page,s=>document.querySelector(s)?.innerText.includes('取消跟进'),container);
  await label(page,container,'取消跟进…');await page.keyboard.press('Escape');assert.equal((await state(item)).obligations[0].state,'waiting');
  await label(page,container,'取消跟进…');await page.waitForSelector(container+' form textarea',{visible:true});await page.type(container+' form textarea','合成取消：不再继续这次等待。');
  await label(page,container,'确认取消');s=await untilState(item,s=>s.obligations[0].state==='cancelled');
  s=await control(item,'late-signal');assert.equal(s.sources.length,1);await wait(page,s=>document.querySelector(s)?.innerText.includes('已取消'),container);result.card=await card(page,o.id);assert.match(result.card,/已取消/);result.state=s;
}

try{
  for(const item of manifest.scenarios){
    const result={name:item.name,status:'failed',screenshots:[],modelCalls:0},page=await browser.newPage(),errors=[];
    page.setDefaultTimeout(15000);await page.setViewport({width,height:width===390?844:900});page.on('pageerror',e=>errors.push(e.message));
    await page.setRequestInterception(true);page.on('request',req=>{const u=new URL(req.url());if(!['data:','blob:'].includes(u.protocol)&&u.origin!==new URL(item.url).origin)void req.abort();else void req.continue();});
    results.push(result);
    try{
      await page.goto(item.url,{waitUntil:'networkidle2'});await choose(page,item.conversationId);
      await check(page,item,result);
      result.geometry=await page.evaluate(()=>({scrollWidth:document.documentElement.scrollWidth,innerWidth}));
      assert(result.geometry.scrollWidth<=result.geometry.innerWidth+1,'Page horizontal overflow');assert.deepEqual(errors,[]);
      const file=join(output,item.name+'.png');await page.screenshot({path:file});result.screenshots.push(file);
      result.metrics=await metrics(item);result.finalState=await state(item);invariant(result.finalState);result.status='passed';
    }catch(e){result.error=e.message;result.stack=e.stack;const file=join(output,item.name+'-failed.png');await page.screenshot({path:file}).then(()=>result.screenshots.push(file)).catch(()=>{});
      result.finalState=await state(item).catch(e=>({readError:e.message}));result.metrics=await metrics(item).catch(e=>({readError:e.message}));}
    finally{result.pageErrors=errors;await page.close();await writeFile(join(output,'result.json'),JSON.stringify({stage:'26-B',side:'developer',runtime:'synthetic',candidate:manifest.candidate,modelCalls:0,nativeCliCalls:0,width,results},null,2));}
  }
}finally{await browser.close();}
const failures=results.filter(x=>x.status!=='passed');console.log(JSON.stringify({output,passed:results.length-failures.length,total:results.length,failures:failures.map(x=>({name:x.name,error:x.error}))},null,2));
process.exit(failures.length?1:0);
