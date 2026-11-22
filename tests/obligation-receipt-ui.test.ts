import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer} from 'vite';
import type {Obligation} from '../shared/obligations.js';

// Render the normal conversation receipt with the same TSX/CSS pipeline as the workbench.
test('report submission, reviewer decisions, rework and historical receipts are rendered independently', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(),'report-receipt-ui-'));
  t.after(() => rm(cacheDir,{recursive:true,force:true}));
  const vite = await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},
    appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  try {
    const {ObligationReceipt} = await vite.ssrLoadModule('/ObligationReceipt.tsx');
    const issuer = {memberId:'Claude',instanceId:'issuer',generation:1};
    const parent = {id:'parent',conversationId:'room',owner:issuer,goal:'修复排序',acceptance:'通过原测试',
      originSourceId:'request',originInvocationId:'original',currentSourceId:'request',reminderCount:0,
      revision:1,createdAt:'',updatedAt:'',state:'open',acceptBy:'delivery'} satisfies Obligation;
    const report = {version:'source-a',outcome:'failed',summary:'倒序用例仍失败',invocationId:'test',
      evidenceIds:[],authority:'member'} as const;
    const entry = {reportRevision:1, report:{...report,evidenceIds:[]},submittedAt:'now',returnSourceId:'receipt-1'};
    const child:Obligation = {...parent,id:'child',parentId:parent.id,owner:{...issuer,memberId:'Codex'},
      returnTo:issuer,acceptBy:'report',reportAcceptancePolicy:'owner-review-v1',state:'awaiting_acceptance',reportReceipts:[entry]};
    function render(parentState:Obligation['state'], partial:Partial<Obligation>) {
      const item={...parent,state:parentState};
      return renderToStaticMarkup(createElement(ObligationReceipt,{item,rows:[item,{...child,...partial}],
        detail:{conversation:{},messages:[],invocations:[],sources:[],deliveries:[],consumptions:[],evidence:[]},members:[],refresh:async()=>{},command:async()=>{}}));
    }
    const noReceipt = render('delegated',{report:entry.report,reportReceipts:[],state:'delivery_pending'});
    assert.match(noReceipt,/报告提交待确认/);
    assert.doesNotMatch(noReceipt,/第 1 版报告已提交|待验收|报告已验收/);
    const waiting = render('open',{});
    assert.match(waiting,/验证报告已提交 · 等待Claude验收/);
    assert.match(waiting,/验证未通过/);
    assert.doesNotMatch(waiting,/确认验收|已验收/);
    const acceptance = {kind:'accept',reason:'复现条件已核实',invocationId:'review',decidedAt:'now'} as const;
    const accepted = render('open',{state:'delivered',reportReceipts:[{...entry,decision:acceptance}]});
    assert.match(accepted,/验证报告已验收 · 原委托处理中/);
    assert.match(accepted,/验证未通过/);
    assert.match(accepted,/复现条件已核实/);
    const rework = {...acceptance,kind:'rework',reason:'需要覆盖空编号'} as const;
    const old = {...entry,decision:rework};
    assert.match(render('delegated',{state:'open',reportReceipts:[old]}),/等待Codex返工后提交报告/);
    const resubmitted = render('open',{reportReceipts:[old,{...entry,reportRevision:2,returnSourceId:'receipt-2'}]});
    assert.match(resubmitted,/第 2 版报告已提交/);
    assert.match(resubmitted,/历史报告（1）/);
    assert.match(resubmitted,/需要覆盖空编号/);
    const cancelled = render('cancelled',{state:'cancelled'});
    assert.doesNotMatch(cancelled,/等待Claude验收/);
    const legacy = render('open',{state:'delivered',reportAcceptancePolicy:undefined,reportReceipts:undefined,report:entry.report});
    assert.match(legacy,/验证未通过/);
    assert.doesNotMatch(legacy,/等待Claude验收|验收决定|已验收/);
  } finally { await vite.close(); }
});
