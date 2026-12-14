import assert from 'node:assert/strict';
import test,{before,after} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createElement,type ComponentType} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createServer,type ViteDevServer} from 'vite';
import type {VerificationAssessment,VerificationContract,VerificationReportRecord,VerificationReviewRecord} from '../shared/verification.js';
import type {VerificationDetailsProps} from '../web/VerificationDetails.js';

let vite:ViteDevServer,cacheDir:string,Component:ComponentType<VerificationDetailsProps>;
before(async()=>{
  cacheDir=await mkdtemp(join(tmpdir(),'r3-verification-ui-'));
  vite=await createServer({cacheDir,server:{middlewareMode:true,hmr:false,watch:null},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]},logLevel:'silent'});
  Component=(await vite.ssrLoadModule('/VerificationDetails.tsx')).VerificationDetails;
});
after(async()=>{await vite?.close();if(cacheDir)await rm(cacheDir,{recursive:true,force:true});});

const contract:VerificationContract={policy:'verification-v1',childId:'child-private-id',revision:2,subject:'订单排序与字段约束',
  sourceVersion:'样例 V2',sourceBasis:{kind:'request',sourceId:'private-source-id',revision:2,digest:'SOURCE_DIGEST_DO_NOT_SHOW'},
  materialDigest:'MATERIAL_DIGEST_DO_NOT_SHOW',criteria:[{id:'criterion-a',description:'数字部分按升序排列'},
    {id:'criterion-b',description:'空编号按约定处理'},{id:'criterion-c',description:'重复编号保持原相对顺序'}],
  key:'PRIVATE_CONTRACT_KEY',digest:'CONTRACT_DIGEST_DO_NOT_SHOW'};
const mixed:VerificationAssessment={outcome:'failed',unknownCriterionIds:['criterion-c'],items:[
  {criterionId:'criterion-a',verdict:'met',rationale:'已比对数字顺序，输出一致。'},
  {criterionId:'criterion-b',verdict:'not_met',rationale:'空编号被排到最前，与约定不一致。'},
  {criterionId:'criterion-c',verdict:'unknown',rationale:'缺少包含重复编号的输入，暂时不能判断。'},
]};
const report:VerificationReportRecord={childId:contract.childId,reportRevision:3,contractKey:contract.key,contractDigest:contract.digest,
  author:{memberId:'codex-private-id',invocationId:'author-private-run'},assessment:mixed,digest:'REPORT_DIGEST_DO_NOT_SHOW'};
const review:VerificationReviewRecord={childId:contract.childId,reportRevision:report.reportRevision,contractKey:contract.key,contractDigest:contract.digest,
  reportDigest:report.digest,reviewer:{memberId:'claude-private-id',invocationId:'reviewer-private-run'},assessment:mixed,
  decision:'accept',reason:'报告记录完整，负结论与缺证均如实保留。',disagreements:[],digest:'REVIEW_DIGEST_DO_NOT_SHOW'};
const view=(props:VerificationDetailsProps={})=>renderToStaticMarkup(createElement(Component,props));

test('R3 ordinary or legacy reports render nothing without the optional verification contract',()=>{
  assert.equal(view(), '');assert.equal(view({report,review}), '');
  assert.equal(view({contract:{...contract,policy:'unsupported'} as unknown as VerificationContract,report}), '');
});

test('R3 contract-only detail states the subject and material version without fabricating findings or acceptance',()=>{
  const html=view({contract});assert.match(html,/订单排序与字段约束/);assert.match(html,/样例 V2/);assert.match(html,/第 2 版 · 3 项必需判据/);
  assert.equal((html.match(/尚未记录/g)??[]).length,3);assert.match(html,/等待作者提交逐项结果/);
  assert.doesNotMatch(html,/data-verification-outcome|报告已接受|全部判据符合|已完成核验/);
});

test('R3 mixed failed and unknown criteria remain visible together; accepting a report does not mark the object or task passed',()=>{
  const html=view({contract,report,review,authorName:'Codex',reviewerName:'Claude Code'});
  assert.match(html,/1 项不符合.*1 项待核实/);assert.match(html,/缺少包含重复编号的输入，暂时不能判断/);
  assert.equal((html.match(/data-verdict="unknown"/g)??[]).length,2);
  assert.match(html,/作者对核验对象的结论/);assert.match(html,/负责人对核验对象的结论/);
  assert.match(html,/报告已接受/);assert.match(html,/报告接受不代表核验对象符合，也不等于原任务已交付/);
  assert.doesNotMatch(html,/全部判据符合|核验通过|任务已完成/);
});

test('R3 all-met and missing-material reports use distinct object findings and leave acceptance pending',()=>{
  const passed={...mixed,outcome:'passed' as const,unknownCriterionIds:[],items:mixed.items.map(i=>({...i,verdict:'met' as const}))};
  const good=view({contract,report:{...report,assessment:passed}});
  assert.match(good,/data-verification-outcome="passed"/);assert.match(good,/全部判据符合/);assert.match(good,/等待负责人核对/);assert.doesNotMatch(good,/报告已接受/);
  const blocked={...mixed,outcome:'blocked' as const,items:mixed.items.map(i=>i.verdict==='not_met'?{...i,verdict:'met' as const}:i)};
  const unknown=view({contract,report:{...report,assessment:blocked}});
  assert.match(unknown,/data-verification-outcome="blocked"/);assert.match(unknown,/1 项待核实/);assert.doesNotMatch(unknown,/项不符合|全部判据符合/);
});

test('R3 disagreement preserves both authors and reviewer rationales and the recorded decision',()=>{
  const assessment={outcome:'failed' as const,unknownCriterionIds:[],items:mixed.items.map(i=>i.criterionId==='criterion-c'?{...i,verdict:'met' as const,rationale:'负责人补看已公开的重复编号样例。'}:i)};
  const html=view({contract,report,review:{...review,assessment,decision:'rework',reason:'保持原报告，补齐缺少的判据依据。',
    disagreements:[{criterionId:'criterion-c',authorVerdict:'unknown',reviewerVerdict:'met'}]}});
  assert.match(html,/缺少包含重复编号的输入/);assert.match(html,/负责人补看已公开/);assert.match(html,/双方依据均保留/);
  assert.match(html,/需要重新核对/);assert.match(html,/决定依据：保持原报告/);assert.doesNotMatch(html,/报告已接受/);
});

test('R3 a mismatched child, contract, report edition or report digest never borrows another edition judgment',()=>{
  const badReports=[{...report,childId:'another-child'},{...report,contractKey:'another-key'},{...report,contractDigest:'another-contract'}];
  for(const bad of badReports){const html=view({contract,report:bad,review});assert.match(html,/报告的判据或版本与此核验对象不一致/);assert.doesNotMatch(html,/空编号被排到最前|报告已接受/);}
  const badReviews=[{...review,childId:'another-child'},{...review,contractKey:'another-key'},{...review,contractDigest:'another-contract'},
    {...review,reportRevision:2},{...review,reportDigest:'old-report'}];
  for(const bad of badReviews){const html=view({contract,report,review:bad});assert.match(html,/验收决定待核实/);assert.doesNotMatch(html,/负结论与缺证均如实保留|报告已接受/);}
});

test('R3 incomplete, duplicate, foreign criteria and contradictory rollups do not render a trustworthy finding',()=>{
  const invalid:VerificationAssessment[]=[{...mixed,items:mixed.items.slice(1)},
    {...mixed,items:[mixed.items[0],mixed.items[0],mixed.items[2]]},
    {...mixed,items:[...mixed.items.slice(0,2),{...mixed.items[2],criterionId:'foreign'}]},
    {...mixed,outcome:'passed'},{...mixed,unknownCriterionIds:[]}];
  for(const assessment of invalid){const html=view({contract,report:{...report,assessment},review});assert.match(html,/逐项结果待核实/);assert.doesNotMatch(html,/data-verification-outcome|报告已接受/);}
});

test('R3 references show only exactly mapped authorized labels, with no inferred links or internal hashes',()=>{
  const ref={kind:'source' as const,id:'PRIVATE_SOURCE_REF',locator:'/private/raw-report-secret.txt'};
  const refs=[ref,{kind:'factor' as const,id:'PRIVATE_FACTOR_REF'}];
  const withRef={...report,assessment:{...mixed,items:[{...mixed.items[0],evidenceRefs:refs},...mixed.items.slice(1)]}};
  const html=view({contract,report:withRef,evidenceLabels:[{reference:ref,label:'已授权 · 样例 V2 的数字排序记录'},
    {reference:{...ref,kind:'message'},label:'不应借用的消息标签'},{reference:{...ref,locator:'other'},label:'不应借用的位置标签'}]});
  assert.match(html,/已授权 · 样例 V2 的数字排序记录/);assert.match(html,/依据来源尚未核实/);
  assert.doesNotMatch(html,/PRIVATE_|DO_NOT_SHOW|private-id|private-run|private-source-id|raw-report-secret|不应借用|href=|<a\b/);
});

test('R3 long and markup-like content remains text; the detail has no forms or user acceptance controls',()=>{
  const text='<script>alert("sample")</script>'+'很长的核验说明'.repeat(100);
  const html=view({contract:{...contract,subject:text,criteria:contract.criteria.map(c=>({...c,description:text}))},report,review});
  assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script|<button|<input|<form|onclick=|href=/);
  assert.match(html,/aria-label="核验判据与证据"/);
});
