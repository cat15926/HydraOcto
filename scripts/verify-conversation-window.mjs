// Run after building an isolated checkout. All conversations, browser data and ports are temporary.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import puppeteer from 'puppeteer-core';
import {createApplication} from '../dist/server/index.js';

const root = mkdtempDisposableSync(join(tmpdir(), 'message-window-'));
const workspace = join(root.path, 'workspace');
mkdirSync(workspace);
let app, browser, calls = 0;
try {
  app = await createApplication({port:0, dataDir:join(root.path,'data'), workspace, startWorker:false,
    collaborationRuntime:{probe:async()=>[], invoke:async()=>{calls++; throw Error('disabled');}}});
  const store = app.collaborationStore, db = app.store.db;
  const room = title => store.create({title, requestId:randomUUID(), memberIds:['codex'], defaultMemberId:'codex'}).conversation.id;
  const short = room('Short'), long = room('Long');
  const ids = Array.from({length:1201}, () => randomUUID());
  const insert = db.prepare('INSERT INTO cc_messages VALUES(?,?,NULL,?)');
  const createdAt = new Date().toISOString();
  const add = (cid,id,content,sequence,replyTo) =>
    insert.run(id,cid,JSON.stringify({id,author:'user',conversationId:cid,content,createdAt,sequence,replyTo}));
  db.exec('BEGIN');
  add(short,randomUUID(),'other room',1);
  ids.forEach((id,i) => add(long,id,'#' + i + ' ' + '测试多行消息。'.repeat(i%11 === 0 ? 62 : i%7),i+2,
    i===1200 ? ids[0] : i===1199 ? ids[600] : undefined));
  db.exec('COMMIT');
  const cursor = store.cursor();
  const {url} = await app.start();
  assert.notEqual(new URL(url).port,'4310');
  browser = await puppeteer.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir:join(root.path,'chrome'),headless:true,args:['--no-first-run','--disable-background-networking']});
  for (const width of [1390,390]) {
    const page = await browser.newPage();
    await page.setViewport({width,height:860});
    page.setDefaultTimeout(8000);
    const errors = [], reads = [];
    let rejectAnchor = true;
    page.on('pageerror',e => errors.push(e.message));
    await page.setRequestInterception(true);
    page.on('request',req => {
      const path = new URL(req.url());
      if (path.origin !== url && path.protocol !== 'data:') return void req.abort();
      if (req.method() !== 'GET' && !path.pathname.endsWith('/route-preview')) {
        errors.push(path.pathname); return void req.abort();
      }
      if (path.pathname.endsWith('/chat')) reads.push(path.search);
      if (rejectAnchor && path.searchParams.has('anchor')) {
        rejectAnchor = false;
        return void req.respond({status:503,contentType:'application/json',body:'{"error":"test anchor retry"}'});
      }
      void req.continue();
    });
    const msg = i => '#message-' + ids[i];
    const log = '.cc-chat-scroll', input = '#cc-message-input';
    const scroll = async fraction => {
      await page.$eval(log,(el,p)=>{el.scrollTop=(el.scrollHeight-el.clientHeight)*p;},fraction);
      await page.waitForFunction(selector => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return [...document.querySelectorAll('.cc-message')].some(row => {
          const r = row.getBoundingClientRect();
          return r.top <= (box.top+box.bottom)/2 && r.bottom > (box.top+box.bottom)/2;
        });
      },{},log);
    };
    const focusIs = async i => page.waitForFunction(selector => {
      const row = document.querySelector(selector);
      if (!row || row!==document.activeElement) return false;
      const rect = row.getBoundingClientRect(), box = row.closest('.cc-chat-scroll').getBoundingClientRect();
      return rect.top < box.bottom && rect.bottom > box.top;
    },{},msg(i));
    const follow = async i => { await page.focus(msg(i)+' .cc-reply-reference'); await page.keyboard.press('Enter'); };
    const count = () => page.$$eval('.cc-message',rows => rows.length);
    await page.goto(url+'/',{waitUntil:'domcontentloaded'});
    await page.waitForSelector(msg(1200));
    assert.equal(await count(),50);
    await page.focus(input); await page.keyboard.sendCharacter('保留输入区草稿');
    for (const first of [1151,1101,1051,1001]) {
      await page.focus('.cc-load-earlier');
      await page.waitForSelector(msg(first));
      const top = await page.$eval(msg(first),e=>e.getBoundingClientRect().top);
      await page.keyboard.press('Enter');
      await focusIs(first);
      const delta = await page.$eval(msg(first),e=>e.getBoundingClientRect().top) - top;
      assert(Math.abs(delta)<5,JSON.stringify({width,first,delta}));
    }
    assert(await count() <= 52);
    await scroll(1);
    await follow(1200);
    await page.waitForFunction(()=>document.body.innerText.includes('test anchor retry'));
    assert.equal(await page.$eval(input,e=>e.value),'保留输入区草稿');
    await follow(1200); await focusIs(0);
    assert.equal(reads.filter(q=>q.includes('anchor=')).length,2);
    const expanded = reads.length;
    // An open form is stateful even when focus has moved back to the composer.
    await page.click(msg(0)+' .cc-message-actions summary');
    await page.$eval(msg(0),e=>[...e.querySelectorAll('button')].find(b=>b.textContent==='存为记忆候选').click());
    const draft = msg(0)+' input[aria-label="记忆名称"]';
    await page.focus(draft); await page.keyboard.sendCharacter('待保存的标题');
    await page.focus(input);
    const samples = [];
    for (const p of [.08,.21,.5,.88,.79,.55,.1,.92,1]) {
      await scroll(p);
      const n = await count();
      assert(n<=52,JSON.stringify({width,p,n}));
      samples.push(n);
      assert.equal(await page.$eval(input,e=>e===document.activeElement),true);
    }
    await follow(1199); await focusIs(600);
    assert.equal(reads.length,expanded,'an already loaded reference must not refetch history');
    assert.equal(await page.$eval(draft,e=>e.value),'待保存的标题');
    await scroll(0);
    assert.equal(await page.$eval(draft,e=>e.value),'待保存的标题');
    assert.equal(await page.$eval(input,e=>e.value),'保留输入区草稿');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
    for (const id of [short,long]) {
      if (width===390) await page.click('.cc-mobile-menu');
      await page.click('[data-thread-id="'+id+'"] .cc-thread-main');
      await page.waitForFunction(text=>document.querySelector('.cc-message-list')?.innerText.includes(text),{},id===long?'#1200':'other room');
    }
    assert.equal(await count(),50);
    assert.equal(await page.$eval(input,e=>e.value),'保留输入区草稿');
    assert.deepEqual(errors,[]);
    assert.equal(calls,0);
    assert.equal(store.cursor(),cursor);
    console.log(JSON.stringify({width,messages:ids.length,maxMounted:Math.max(...samples),samples:samples.length,
      anchorRequests:reads.filter(q=>q.includes('anchor=')).length,errors,modelCalls:calls}));
    await page.close();
  }
} finally {
  await browser?.close(); await app?.close(); root.remove();
}
