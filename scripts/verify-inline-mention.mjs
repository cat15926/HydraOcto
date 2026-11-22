import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import puppeteer from 'puppeteer-core';
import {createApplication} from '../server/index.ts';
const tmp=await mkdtemp(join(tmpdir(),'inline-mention-'));
const app=await createApplication({port:0,dataDir:join(tmp,'db'),workspace:join(tmp,'project'),staticDir:resolve(process.argv[2]),collaborationRuntime:{probe:async()=>[],invoke:async()=>{throw Error('unexpected model invocation')}}});
const b=await puppeteer.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
  const {url}=await app.start();
  for(const width of [1280,390,320]){
    const p=await b.newPage();
    await p.setViewport({width,height:800,hasTouch:width<500});await p.goto(url,{waitUntil:'networkidle2'});
    const input='#cc-message-input', menu='.cc-inline-mentions';
    await p.type(input,'请 最后复核');
    await p.$eval(input,e=>e.setSelectionRange(2,2));await p.keyboard.type('@cl');
    assert.deepEqual(await p.$$eval(menu+' strong',els=>els.map(e=>e.textContent)),['Claude Code']);
    if(width<500)await p.tap(menu+' button');else await p.keyboard.press('Enter');
    assert.equal(await p.$eval(input,e=>e.value),'请 @Claude Code 最后复核');
    assert.equal(await p.$eval(input,e=>e.selectionStart),'请 @Claude Code '.length);
    await p.keyboard.type('@');await p.keyboard.press('ArrowDown');await p.keyboard.press('ArrowUp');await p.keyboard.press('Enter');
    assert.equal(await p.$eval(input,e=>e.value),'请 @Claude Code @Codex 最后复核');
    await p.keyboard.type('@zzz');await p.keyboard.press('Enter');
    assert(await p.$(menu+' [role=status]'));await p.keyboard.press('Escape');
    assert.equal(await p.$(menu),null);
    await p.$eval(input,e=>e.select());await p.keyboard.type('name@example');
    assert.equal(await p.$(menu),null);
    await p.$eval(input,e=>e.select());await p.keyboard.type('@cl');
    await p.$eval(input,e=>{e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));e.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}));});
    assert.equal(await p.$eval(input,e=>e.value),'@cl');assert.equal(await p.$(menu),null);
    await p.$eval(input,e=>e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));await p.waitForSelector(menu);
    await p.keyboard.press('Escape');await p.click('.cc-mention-button');
    await p.waitForSelector(menu);await p.keyboard.press('Escape');
    assert.equal(await p.$(menu),null);
    assert.equal(await p.$$eval('.cc-message-user',els=>els.length),0);
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await p.close();console.log('Passed mention interactions at',width);
  }
}finally{await b.close();await app.close()}
