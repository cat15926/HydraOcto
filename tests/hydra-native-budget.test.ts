import assert from 'node:assert/strict';
import {test} from 'node:test';
import {nativeValidationBudget} from '../scripts/hydra-native-budget.mjs';

test('time limit leaves room for the carrier and its receipt; other rooms drain too', () => {
  let clock = 699;
  const budget = nativeValidationBudget({maxCalls:10,deadline:1000,perProcessMs:250,settlementMs:50,now:()=>clock});
  assert(budget.reserve('A')); clock = 700;
  assert(!budget.reserve('B'));
  const call = {id:'A',end:800,exit:799};
  const run = {id:'A',status:'running',acceptance:'accepted',teardown:'confirmed'};
  assert.deepEqual(budget.checkpoint([run], [call]).unsettled,['A']);
  run.status='succeeded';
  assert.deepEqual(budget.checkpoint([run,{id:'B',status:'prepared'}],[call]),{reason:'time',drained:true,unsettled:[]});
  assert(!budget.checkpoint([run,{id:'side',status:'cancel_requested'}],[call]).drained);
  clock=1000;run.teardown='unknown';assert(!budget.checkpoint([run],[call]).drained);
});
test('last reserved invocation finishes once; unused deliveries remain unstarted', () => {
  const budget = nativeValidationBudget({maxCalls:1,deadline:1000,perProcessMs:200,settlementMs:50,now:()=>10});
  assert(budget.reserve('A'));assert(budget.reserve('A'));assert(!budget.reserve('B'));
  assert(!budget.checkpoint([{id:'A',status:'prepared'}],[]).drained);
  const run={id:'A',status:'succeeded',teardown:'confirmed',acceptance:'accepted'};
  assert(!budget.checkpoint([run],[{id:'A',end:20}]).drained);
  assert(budget.checkpoint([run,{id:'B',status:'prepared'}],[{id:'A',end:20,exit:19}]).drained);
});
