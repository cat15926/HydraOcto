// Run with Node 24 after an isolated build. Real HTTP, storage, scheduler, tool dispatcher
// and React workbench. Only the member runtime is synthetic. No supplier or production service.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import puppeteer from 'puppeteer-core';
import {createApplication} from '../dist/server/index.js';
import {executeTool,runtimeToolErrorText} from '../dist/server/collaboration/runtime-common.js';

const parent=resolve('.local-data/validation/chapter28');
await mkdir(parent,{recursive:true});
const output=await mkdtemp(join(parent,'ui-'));
console.log('Evidence:',output);
const manuscript='方案第一版。按每小时一万笔估算。'+'核对日均口径和峰值口径，确认是否需要调整。'.repeat(20)+'原稿终点。';
const full='评审原文开头'+ '核'.repeat(5994)+'评审原文末尾';
assert.equal(full.length,6006);
const findings=['必改 · 补充峰值口径','建议 · 附复算步骤'];
const result='已按评审意见修订，峰值按每小时两万笔预留。';
const draft='先保留尚未发送的补充意见';
const browser=await puppeteer.launch({
  executablePath:process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless:true,args:['--disable-background-networking','--disable-component-update','--no-first-run']
});
async function scenario(width) {
  const path=join(output,String(width));
  await mkdir(path);
  const checks=[],calls=[],errors=[];
  const check=(name,pass)=>{assert.ok(pass,name);checks.push(name);};
  const gates=Array.from({length:4},()=>Promise.withResolvers());
  let root,child,version,waitRoot,runtimeError,step='start';
  const runtime={probe:async()=>[],invoke:async req=>{
    const emit=(kind,detail)=>req.onEvent({kind,detail});
    const call=(name,args={})=>executeTool(req,name,args,randomUUID());
    const phase=calls.push(req.member.id);
    const finish=text=>{emit('process_exit',{confirmed:true,code:0});return {text,continuity:'fresh'};};
    try {
      assert.equal(req.progressPolicy,'adaptive-v1');
      assert.equal(req.followupPolicy,'atomic-followup-v1');
      emit('session',{nativeSessionId:'fixture-'+req.invocationId});
      emit('accepted',{source:'synthetic_ui_fixture'});
      if(phase===1){
        assert.equal(req.member.id,'claude');
        emit('text',{text:'初稿已经成形，准备独立复核。'});
        emit('diagnostic',{itemType:'reasoning',notification:'item/started'});
        emit('diagnostic',{observation:'reasoning_summary',summary:'根据业务量核对峰值。'});
        await call('work_progress',{message:'初稿完成，准备请同伴复核。'});
        await gates[0].promise;
        const assigned=await call('collaboration_request',{targets:['codex'],content:manuscript,
          delivery:{goal:'交付修订后的方案',acceptance:'核对方案是否满足峰值口径，并指出必要修订。'}});
        root=assigned.obligationId;child=assigned.childId;assert.ok(root&&child);
        return finish('已请同伴独立评审。');
      }
      if(phase===2){
        assert.equal(req.member.id,'codex');
        const assignment=(await call('obligation_list')).obligations.find(o=>o.id===child);
        assert.equal(assignment.parentId,root);version=assignment.version;assert.ok(version);
        await call('work_progress',{message:'正在复核容量估算。'});
        await gates[1].promise;
        const args={obligationId:child,version,outcome:'failed'};
        await assert.rejects(call('obligation_report',{...args,summary:full}),error=>{
          const text=runtimeToolErrorText(req,'obligation_report',error,'fallback');
          return /6006.*2000/.test(text)&&!text.includes('评审原文');
        });
        const saved=(await call('obligation_list')).obligations.find(o=>o.id===child).reportDraft;
        assert.equal(saved.summary,full);assert.equal(saved.version,version);assert.ok(saved.operationId);
        await gates[2].promise;
        await call('obligation_report',{...args,summary:'峰值预留不足。',findings,draftOperationId:saved.operationId});
        return finish('已提交峰值核对报告。');
      }
      if(phase===3){
        assert.equal(req.member.id,'claude');
        const list=await call('obligation_list');
        assert.equal(list.actions.find(a=>a.childId===child)?.originalRequest ?? list.actions[0].originalRequest,manuscript);
        const receipt=list.receipts.find(r=>r.childId===child);
        assert.equal(receipt.report.content,full);assert.deepEqual(receipt.report.findings,findings);
        assert.equal(receipt.version,version);assert.equal(receipt.reportRevision,1);
        await gates[3].promise;
        await call('obligation_review_report',{obligationId:root,childId:child,reportRevision:1,
          decision:'accept',reviewedOutcome:'failed',reason:'确认峰值口径不符，采纳修订意见。'});
        await call('obligation_deliver',{obligationId:root,summary:result});
        return finish(result);
      }
      assert.equal(phase,4);assert.equal(req.member.id,'claude');
      const pending=await call('obligation_wait',{goal:'后续核对新资料',kind:'event',condition:'收到后续资料',
        deadline:new Date(Date.now()+120000).toISOString(),plan:{currentStatus:'正在等待新资料',resumeAction:'核对更新并汇报',
          deadlineBasis:'member_checkpoint',deadlineReason:'两分钟后再核查一次'}});
      waitRoot=pending.obligationId;
      return finish('已登记等待。');
    } catch(error) {runtimeError=error;throw error;}
  }};
  const app=await createApplication({port:0,dataDir:join(path,'db'),workspace:join(path,'workspace'),
    staticDir:resolve('dist/web'),atomicFollowup:true,collaborationRuntime:runtime,modelBaseUrl:'',modelApiKey:'',modelName:''});
  const context=await browser.createBrowserContext();
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  const save=async name=>page.screenshot({path:join(path,name+'.png')});
  const wait=async (selector,content='')=>{
    step=selector+' '+content;
    await page.waitForFunction((s,body)=>Array.from(document.querySelectorAll(s)).some(el=>
      el.getClientRects().length>0 && el.textContent.includes(body)),{},selector,content);
  };
  const focus=async selector=>{
    await wait(selector);await page.focus(selector);
    assert.ok(await page.evaluate(s=>document.activeElement.matches(s),selector));
  };
  const key=async (selector,name='Enter')=>{await focus(selector);await page.keyboard.press(name);};
  const disclosure=async (selector,close=true)=>{
    const summary=selector+' > summary';
    await key(summary);await wait(selector+'[open]');
    if(close){
      await page.keyboard.press('Escape');
      await page.waitForFunction(s=>document.activeElement===document.querySelector(s+' > summary')&&!document.querySelector(s).open,{},selector);
      checks.push('Keyboard expansion, Escape and focus '+selector);
    }
  };
  const layout=async name=>{
    const widths=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.cc-main,.cc-chat-scroll,.cc-message-content')].filter(el=>el.clientWidth>0)
      .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>[el.className,el.scrollWidth,el.clientWidth]));
    assert.deepEqual(widths,[],name+' no horizontal overflow '+JSON.stringify(widths));
    checks.push(name+' fits viewport');await save(name);
  };
  const composer='#cc-message-input';
  const send=async message=>{
    await focus(composer);await page.$eval(composer,el=>el.select());
    await page.keyboard.sendCharacter(message);
    assert.equal(await page.$eval(composer,el=>el.value),message);
    await page.waitForSelector('.cc-send-button:not([disabled])');await page.click('.cc-send-button');
    await page.waitForFunction(s=>document.querySelector(s)?.value==='',{},composer);
  };
  try{
    const {url}=await app.start();
    assert.equal(new URL(url).hostname,'127.0.0.1');assert.notEqual(new URL(url).port,'4310');
    const {csrfToken}=await(await fetch(url+'/api/collaboration/bootstrap')).json();
    const create=await fetch(url+'/api/conversations',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfToken},
      body:JSON.stringify({requestId:randomUUID(),title:'隔离方案评审',memberIds:['claude','codex'],defaultMemberId:'claude'})});
    assert.equal(create.status,201);const {conversation}=await create.json();
    const room=url+'/api/conversations/'+conversation.id;
    const read=async(suffix='')=>{const res=await fetch(room+suffix);assert.equal(res.status,200);return res.json();};
    await page.setViewport({width,height:width===390?844:940});
    await page.goto(url);await wait('.cc-conversation-heading','隔离方案评审');
    await send('@Claude 请按业务量起草方案，交给 Codex 评审后修订交付。');
    await wait('.cc-run-activity','初稿完成');await wait('.cc-live-summary','初稿完成');
    await wait('.cc-reply-process[open]','汇报进展');
    await disclosure('[data-step="text"] > details');await disclosure('[data-step="summary"] > details');
    await focus(composer);await page.keyboard.sendCharacter(draft);
    await layout('01-progress');
    gates[0].resolve();
    await wait('.cc-task-activity','正在复核容量估算');await wait('.cc-task-activity','下一步');
    check('Long assignments start folded',!await page.$eval('.cc-request-content',el=>el.open));
    await disclosure('.cc-request-content',false);await wait('.cc-request-content p','原稿终点');
    await layout('02-assignment');await page.keyboard.press('Escape');
    check('Assignment returns focus',await page.evaluate(()=>document.activeElement.matches('.cc-request-content > summary')&&!document.querySelector('.cc-request-content').open));
    gates[1].resolve();
    await wait('.cc-task-problem','6006');await wait('.cc-reply-process [data-step="failure"]','2000');
    await disclosure('.cc-obligation',false);
    await wait('.cc-report-draft > summary','未提交草稿');await disclosure('.cc-report-draft',false);
    assert.equal(await page.$eval('.cc-report-draft p',el=>el.textContent),full);
    await layout('03-rejected');await page.keyboard.press('Escape');
    const refused=await read(), before=refused.obligations.find(o=>o.id===child);
    check('Rejected submission is not delivered',!before.report&&!before.reportReceipts?.length&&before.reportDraft.summary===full);
    for(const suffix of ['?viewer=claude','/observer'])check('Draft hidden '+suffix,!JSON.stringify(await read(suffix)).includes('评审原文开头'));
    gates[2].resolve();
    await wait('.cc-obligation-report','等待');await wait('.cc-report-content > summary','报告正文');
    check('Submitted revision replaces draft',!(await page.$('.cc-report-draft')));
    await disclosure('.cc-report-content',false);
    assert.equal(await page.$eval('.cc-report-content p',el=>el.textContent),full);
    assert.deepEqual(await page.$$eval('.cc-report-content li',els=>els.map(el=>el.textContent)),findings);
    await layout('04-corrected');await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');await page.waitForFunction(()=>!document.querySelector('.cc-obligation').open);
    gates[3].resolve();
    await wait('.cc-obligation > summary','已交付');await wait('.cc-message-member .cc-prose',result);
    check('User draft survives updates',await page.$eval(composer,el=>el.value)===draft);
    const done=await read(), accepted=done.obligations.find(o=>o.id===child), delivered=done.obligations.find(o=>o.id===root);
    check('One delegation and one report submitted',done.sources.filter(x=>x.kind==='a2a').length===1&&done.obligations.length===2&&accepted.reportReceipts.length===1);
    const receipt=accepted.reportReceipts[0];
    check('Same-version negative report accepted before final delivery',receipt.report.version===version&&receipt.report.outcome==='failed'&&receipt.decision?.kind==='accept'&&delivered.state==='delivered'&&done.messages.some(m=>m.id===delivered.delivery.messageId&&m.content===result));
    const reports=done.responsibilityActions.filter(a=>a.name==='obligation_report');
    check('Explicit rejection matched to corrected receipt',reports.length===2&&reports[0].state==='rejected'&&reports[0].disposition?.replacementOperationId===reports[1].id&&reports[1].state==='committed');
    await layout('05-delivered');
    await send('@Claude 等我补充新资料，再帮我核对。');
    await wait('.cc-wait-actions button','取消跟进');
    const second='[data-obligation-id="'+waitRoot+'"]';
    const cancel=second+' .cc-wait-actions button:last-child';
    await key(cancel);await wait(second+' textarea');await page.keyboard.press('Escape');
    await page.waitForFunction(s=>document.activeElement===document.querySelector(s),{},cancel);
    check('Cancel dialog Escape keeps task waiting',(await read()).obligations.find(o=>o.id===waitRoot).state==='waiting');
    await key(cancel);await wait(second+' textarea');
    await key(second+' form button:not([type="button"])');
    await wait(second+' .cc-obligation > summary','已取消');
    check('Confirmed cancellation is durable',(await read()).obligations.find(o=>o.id===waitRoot).state==='cancelled');
    await layout('06-cancelled');
    assert.deepEqual(calls,['claude','codex','claude','claude']);assert.deepEqual(errors,[]);
    assert.equal(runtimeError,undefined);
    await writeFile(join(path,'result.json'),JSON.stringify({width,checks,errors,calls,modelCalls:0,port:new URL(url).port},null,2));
    console.log(width,checks.length,'checks passed, no model calls');
  } catch(error) {
    await save('failure').catch(()=>{});
    const evidence={width,step,checks,errors,calls,error:String(error),runtimeError:runtimeError?.stack,
      visible:await page.evaluate(()=>document.body.innerText.slice(0,3000)).catch(()=>'')};
    await writeFile(join(path,'failure.json'),JSON.stringify(evidence,null,2));
    console.error(evidence);throw runtimeError??error;
  } finally {for(const gate of gates)gate.resolve();await context.close();await app.close();}
}
try{for(const width of [1390,390])await scenario(width);}finally{await browser.close();}
