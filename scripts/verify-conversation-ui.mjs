// Local browser regression. --extended adds 60s idle and 100 list/switch measurements.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import {createApplication} from '../dist/server/index.js';

const root=mkdtempDisposableSync(join(tmpdir(),'chat-window-'));
const extended=process.argv.includes('--extended');
let app,browser,calls=0,probeCount=0;
const workspace=join(root.path,'workspace');
mkdirSync(workspace);
const gate=Promise.withResolvers();
try {
  app=await createApplication({port:0,dataDir:join(root.path,'private'),workspace,startWorker:false,
    collaborationRuntime:{probe:async()=>{probeCount++;await gate.promise;return [];},
      invoke:async()=>{calls++;throw Error('disabled');}}});
  const s=app.collaborationStore, db=app.store.db;
  const room=title=>s.create({title,requestId:randomUUID(),memberIds:['codex'],defaultMemberId:'codex'}).conversation.id;
  const small=room('Short'), long=room('Long');
  const insert=db.prepare('INSERT INTO cc_messages VALUES(?,?,NULL,?)');
  const add=(cid,content,replyTo)=>{
    const id=randomUUID(),m={id,author:'user',conversationId:cid,content,replyTo,createdAt:new Date().toISOString()};
    const r=insert.run(id,cid,JSON.stringify(m));
    db.prepare('UPDATE cc_messages SET value=? WHERE id=?').run(JSON.stringify({...m,sequence:Number(r.lastInsertRowid)}),id);
    return id;
  };
  const other=add(small,'short room'),first=add(long,'quoted original');
  for(let i=0;i<119;i++) add(long,'history '+i);
  const last=add(long,'last reply',first);
  const event=db.prepare("INSERT INTO cc_events(conversation_id,type,data,created_at) VALUES(?,'invocation.evidence','{}',?)");
  const now=new Date().toISOString();
  db.exec('BEGIN');
  for(let n=s.cursor();n<9106;n++)event.run(n%2?long:small,now);
  db.exec('COMMIT');
  const cursor=s.cursor();
  const {url}=await app.start();
  assert.notEqual(new URL(url).port,'4310');
  browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir:join(root.path,'chrome'),headless:true,args:['--no-first-run','--disable-background-networking']});
  for(const width of [1390,390]) {
    const page=await browser.newPage();
    await page.setViewport({width,height:860});
    const errors=[],reads=[];
    let failEarlier=false;
    page.on('pageerror',e=>errors.push(e.message));
    await page.setRequestInterception(true);
    page.on('request',req=>{
      const u=new URL(req.url());
      if(u.origin!==url && u.protocol!=='data:')return void req.abort();
      if(u.pathname.startsWith('/api/'))reads.push(u.pathname+u.search);
      if(req.method()!=='GET'&&!u.pathname.endsWith('/route-preview')){errors.push(u.pathname);return void req.abort();}
      if(failEarlier&&u.searchParams.has('from')){failEarlier=false;return void req.respond({status:503,contentType:'application/json',body:'{"error":"synthetic retry"}'});}
      void req.continue();
    });
    const msg=id=>'#message-'+id;
    const item=id=>'[data-thread-id="'+id+'"] .cc-thread-main';
    const open=async id=>{
      if(width===390)await page.click('.cc-mobile-menu');
      await page.click(item(id));
      await page.waitForSelector(msg(id===long?last:other));
    };
    const start=performance.now();
    await page.goto(url+'/',{waitUntil:'domcontentloaded'});
    await page.waitForSelector(msg(last),{timeout:5000});
    const firstViewMs=Math.round(performance.now()-start);
    assert.equal(await page.$$eval('.cc-message',nodes=>nodes.length),50);
    if(width===1390) {
      assert.equal(probeCount,1);
      await delay(extended?10000:500);
      gate.resolve();
      if(extended)await delay(50500);
    } else await delay(500);
    const initial=reads.slice();
    assert.deepEqual(initial.filter(p=>p.includes('/events?')),['/api/collaboration/events?after='+cursor]);
    assert.equal(initial.filter(p=>p.includes('/bootstrap')).length,1);
    assert.equal(initial.filter(p=>p.startsWith('/api/conversations/')).length,1);
    assert(initial.includes('/api/conversations/'+long+'/chat'));
    const earlier='.cc-load-earlier';
    const previous=await page.$eval(earlier,button=>{
      button.focus();const first=document.querySelector('.cc-message');
      return {id:first.id,top:first.getBoundingClientRect().top};
    });
    failEarlier=true;
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.body.innerText.includes('synthetic retry'));
    await page.focus(earlier);await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('.cc-message').length===100);
    const after=await page.evaluate(id=>({focus:document.activeElement.id,top:document.getElementById(id).getBoundingClientRect().top}),previous.id);
    assert.equal(after.focus,previous.id);
    assert(Math.abs(after.top-previous.top)<5,JSON.stringify({after,previous}));
    await page.focus('.cc-reply-reference');await page.keyboard.press('Enter');
    await page.waitForFunction(id=>document.activeElement.id==='message-'+id,{},first);
    assert.equal(await page.$$eval('.cc-message',nodes=>nodes.length),121);
    await page.focus('#cc-message-input');await page.keyboard.sendCharacter('preserved');
    await open(small);await open(long);
    assert.equal(await page.$eval('#cc-message-input',el=>el.value),'preserved');
    assert.equal(await page.$$eval('.cc-message',nodes=>nodes.length),50);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const metrics={width,firstViewMs,initialReads:initial.length,lightPolls:initial.filter(p=>p.endsWith('/sync')).length};
    if(extended&&width===1390) {
      const times=[],lists=[];
      for(let i=0;i<100;i++) {
        const start=performance.now();
        await page.reload({waitUntil:'domcontentloaded'});
        await page.waitForSelector(item(long));
        lists.push(performance.now()-start);
        await page.waitForSelector(msg(last));
        const t=performance.now();await open(small);times.push(performance.now()-t);
      }
      const p95=arr=>Math.round(arr.sort((a,b)=>a-b)[94]);
      Object.assign(metrics,{switchP95:p95(times),listP95:p95(lists),samples:100});
      assert(metrics.switchP95<500&&metrics.listP95<500,JSON.stringify(metrics));
    }
    assert.deepEqual(errors,[]);assert.equal(s.cursor(),cursor);assert.equal(calls,0);
    console.log(JSON.stringify({...metrics,errors,modelCalls:calls,oldEvents:0}));
    await page.close();
  }
} finally {
  gate.resolve();await browser?.close();await app?.close();root.remove();
}
