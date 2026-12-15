// Browser/transport regression for an actual SSE stream and synthetic Store writes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { createApplication } from '../dist/server/index.js';

const root = mkdtempDisposableSync(join(tmpdir(), 'chat-progress-'));
const workspace = join(root.path, 'work');
mkdirSync(workspace);
let app, browser, calls = 0;
try {
  app = await createApplication({ port:0, dataDir:join(root.path,'data'), workspace, startWorker:false, atomicFollowup:true,
    collaborationRuntime:{ probe:async()=>[], invoke:async()=>{ calls++; throw Error('No models in this check'); } } });
  const {url} = await app.start();
  assert.notEqual(new URL(url).port, '4310');
  const store = app.collaborationStore, db = store.db;
  const cid = store.create({ title:'Stream', memberIds:['codex'], defaultMemberId:'codex', requestId:randomUUID() }).conversation.id;
  const start = n => {
    store.send(cid,{requestId:randomUUID(), content:'@codex sample '+n});
    const run = store.admitNext().invocations[0];
    store.startInvocation(run.id);
    store.recordEvidence(run.id,{kind:'accepted',detail:{}});
    return run.id;
  };
  const end = (id, content) => {
    store.recordEvidence(id,{kind:'process_exit',detail:{confirmed:true,code:0}});
    store.finish(id,'succeeded',content);
  };
  for (let i=0; i<16; i++) end(start(i),'record '+i+' '+('historical line '+i+' ').repeat(115));
  const id = start(16);
  const audit = store.detail(cid);
  const inline = audit.contracts.reduce((n,c)=>n+Buffer.byteLength(JSON.stringify(c)),0);
  const packed = db.prepare('SELECT count(*) AS n FROM cc_contract_history').get().n;
  const payload = table => db.prepare('SELECT SUM(length(CAST(value AS BLOB))) AS n FROM '+table).get().n;
  // Count all frozen JSON and reference metadata. This is logical payload, not database file size.
  const stored = payload('cc_contracts') + payload('cc_history_values') +
    db.prepare('SELECT SUM(length(conversation_id)+length(digest)+length(field)) AS n FROM cc_history_values').get().n +
    db.prepare('SELECT SUM(length(contract_id)+length(conversation_id)+length(digest)+length(binding)) AS n FROM cc_contract_history').get().n;
  assert(packed>0 && stored < inline, JSON.stringify({packed,stored,inline}));
  console.log(JSON.stringify({contracts:audit.contracts.length,packed,inlineBytes:inline,storedBytes:stored}));
  browser = await puppeteer.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    userDataDir:join(root.path,'browser'),headless:true,args:['--no-first-run','--disable-background-networking']});
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.setViewport({width:1390,height:850});
  const errors = [], reads = [], bytes = [];
  let snapshotBytes = 0, fail = false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.setRequestInterception(true);
  page.on('request',req=>{
    const path = new URL(req.url());
    if (path.origin!==url && path.protocol!=='data:') return void req.abort();
    if (req.method()!=='GET') { errors.push(path.pathname); return void req.abort(); }
    if (path.pathname.startsWith('/api/')) reads.push(path.pathname);
    if (fail && path.pathname.endsWith('/chat/changes')) {
      fail = false;
      return void req.respond({status:503,contentType:'application/json',body:'{"error":"retry"}'});
    }
    void req.continue();
  });
  page.on('response',res=>{
    const path = new URL(res.url()).pathname;
    if (!res.ok() || !(path.endsWith('/chat') || path.endsWith('/chat/changes'))) return;
    void res.buffer().then(body=>{
      if (path.endsWith('/chat')) snapshotBytes ||= body.length;
      else bytes.push(body.length);
    },e=>errors.push(e.message));
  });
  await page.goto(url,{waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-activity-run="'+id+'"]');
  const text = value=>store.recordEvidence(id,{kind:'text',detail:{text:value}});
  const visible = value=>page.waitForFunction(s=>Array.from(document.querySelectorAll('.cc-prose')).some(p=>p.textContent.includes(s)),{},value);
  const count = path=>reads.filter(p=>p.endsWith(path)).length;
  let expected = '';
  for (let n=0;n<8;n++) {
    for (const part of ['prefix',String(n),'END']) { expected+=part; text(part); }
    await visible(expected);
  }
  assert.equal(count('/bootstrap'),1);
  assert.equal(count('/chat'),1);
  assert.equal(count('/chat/changes'),8);
  assert.equal(count('/'+cid),0);
  assert.equal(bytes.length,8);
  assert(Math.max(...bytes)<snapshotBytes);
  console.log(JSON.stringify({fragments:24,updates:bytes.length,bootstrap:1,chat:1,chatBytes:snapshotBytes,
    maxUpdateBytes:Math.max(...bytes),updateTotalBytes:bytes.reduce((a,b)=>a+b,0)}));
  fail = true;
  text('recovered');
  await visible(expected+'recovered');
  assert.equal(count('/chat'),2);
  assert.equal(fail,false);
  end(id,'final publication');
  await visible('final publication');
  assert.equal(count('/chat'),3);
  assert.equal(count('/chat/changes'),9);
  assert.equal(calls,0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({retry:true,terminal:true,errors,modelCalls:calls}));
} finally { await browser?.close(); await app?.close(); root.remove(); }
