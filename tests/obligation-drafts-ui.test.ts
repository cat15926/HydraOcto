import assert from 'node:assert/strict';
import test from 'node:test';
import {ObligationDraftStore, type ObligationRequest} from '../web/obligation-drafts.js';
import {canRestoreObligationFocus} from '../web/obligation-focus.js';

test('late action completion restores owned focus but never takes focus from the composer or another action',()=>{
  const origin={isConnected:true} as Element, composer={isConnected:true} as Element;
  const otherAction={isConnected:true} as Element, body={isConnected:true} as HTMLElement;
  assert.equal(canRestoreObligationFocus(origin,origin,body),true);
  assert.equal(canRestoreObligationFocus(origin,composer,body),false);
  assert.equal(canRestoreObligationFocus(origin,otherAction,body),false);
  // Explicitly blurring a still mounted control is also a user choice.
  assert.equal(canRestoreObligationFocus(origin,body,body),false);
  // A keyboard-triggered refresh disables its own button. Browsers may blur it without detaching it.
  assert.equal(canRestoreObligationFocus(origin,body,body,true),true);
  assert.equal(canRestoreObligationFocus(origin,null,body,true),true);
  assert.equal(canRestoreObligationFocus(origin,composer,body,true),false);
  assert.equal(canRestoreObligationFocus(origin,otherAction,body,true),false);
  const removed={isConnected:false} as Element;
  assert.equal(canRestoreObligationFocus(removed,body,body),true);
  assert.equal(canRestoreObligationFocus(removed,null,body),true);
  assert.equal(canRestoreObligationFocus(removed,composer,body),false);
  assert.equal(canRestoreObligationFocus(removed,otherAction,body),false);
  assert.equal(canRestoreObligationFocus(null,body,body),false);
});

test('room navigation preserves each observation form, original revision and open state in app memory',()=>{
  const drafts=new ObligationDraftStore(), a=drafts.key('room-a','same-id'), b=drafts.key('room-b','same-id');
  drafts.read(a,3);drafts.patch(a,{action:'signal',note:'业务材料已更新',open:true,formRevision:3});
  drafts.read(b,5);drafts.patch(b,{action:'cancel',note:'另一房间的原因',open:false});
  const restored=drafts.read(a,7);
  assert.equal(restored.note,'业务材料已更新');assert.equal(restored.action,'signal');assert.equal(restored.open,true);
  assert.equal(restored.formRevision,3);assert.notEqual(restored.formRevision,7);
  assert.equal(drafts.read(b,9).note,'另一房间的原因');
  drafts.resetForm(a);assert.equal(drafts.read(a,7).note,'');assert.equal(drafts.read(a,7).action,undefined);
  assert.equal(drafts.read(a,7).open,true);assert.equal(drafts.read(b,9).note,'另一房间的原因');
  // A fresh app lifecycle has no private draft persisted outside this store.
  assert.equal(new ObligationDraftStore().read(a,7).note,'');
});

test('a request completing while the view is unmounted clears the draft and pending request',()=>{
  const drafts=new ObligationDraftStore(),key=drafts.key('room','responsibility');
  const request:ObligationRequest={op:'signal',fields:{requestId:'original',expectedRevision:3,summary:'已更新'}};
  drafts.read(key,3);drafts.patch(key,{action:'signal',note:'已更新',open:true});
  let observed=0;const unmount=drafts.subscribe(key,()=>observed++);
  assert.equal(drafts.start(key,request),true);assert.equal(observed,1);unmount();
  assert.equal(drafts.finish(key,request),true);assert.equal(observed,1);
  const restored=drafts.read(key,4);
  assert.equal(restored.pending,undefined);assert.equal(restored.busy,false);
  assert.equal(restored.note,'');assert.equal(restored.action,undefined);assert.equal(restored.open,true);
});

test('unknown responses survive unmount and retry the exact original request only once',()=>{
  const drafts=new ObligationDraftStore(),key=drafts.key('room','responsibility');
  const request:ObligationRequest={op:'signal',fields:{requestId:'original',expectedRevision:3,waitId:'wait-1',summary:'已更新'}};
  drafts.read(key,3);drafts.patch(key,{action:'signal',note:'已更新',open:true});
  drafts.start(key,request);
  assert.equal(drafts.start(key,{...request,fields:{requestId:'duplicate'}}),false);
  drafts.finish(key,request,{message:'响应未知',retryable:true});
  const restored=drafts.read(key,4);
  assert.equal(restored.note,'已更新');assert.equal(restored.pending,request);assert.equal(restored.formRevision,3);
  assert.equal(drafts.start(key,restored.pending!),true);
  assert.equal(drafts.finish(key,request),true);
  assert.equal(drafts.read(key,4).pending,undefined);
});

test('late results from a cleared form cannot resurrect its request or erase newer text',()=>{
  const drafts=new ObligationDraftStore(),key=drafts.key('room','responsibility');
  const old:ObligationRequest={op:'signal',fields:{requestId:'old'}}, next:ObligationRequest={op:'signal',fields:{requestId:'next'}};
  drafts.read(key,3);drafts.start(key,old);
  drafts.resetForm(key);drafts.patch(key,{action:'signal',note:'更新的草稿',formRevision:5});
  assert.equal(drafts.finish(key,old,{message:'迟到失败',retryable:true}),false);
  assert.equal(drafts.read(key,5).note,'更新的草稿');assert.equal(drafts.read(key,5).pending,undefined);
  drafts.start(key,next);assert.equal(drafts.finish(key,old),false);
  assert.equal(drafts.read(key,5).pending,next);assert.equal(drafts.read(key,5).busy,true);
});

test('successful command settles before view refresh and refresh failures never become command retries',()=>{
  const drafts=new ObligationDraftStore(),key=drafts.key('room','responsibility');
  const request:ObligationRequest={op:'signal',fields:{requestId:'http-200',expectedRevision:3}};
  drafts.read(key,3);drafts.patch(key,{action:'signal',note:'提交的材料',open:true});drafts.start(key,request);
  assert.equal(drafts.finish(key,request),true);
  let row=drafts.read(key,3);
  assert.equal(row.pending,undefined);assert.equal(row.note,'');assert.equal(row.busy,false);
  assert.equal(row.refreshState,'loading');
  assert.equal(drafts.finishRefresh(key,request,true),true);
  row=drafts.read(key,3);assert.equal(row.refreshState,'failed');assert.equal(row.pending,undefined);assert.equal(row.action,undefined);
  assert.equal(drafts.start(key,{op:'cancel',fields:{requestId:'based-on-stale-detail'}}),false);
  assert.equal(drafts.retryRefresh(key),request);assert.equal(drafts.retryRefresh(key),undefined);
  assert.equal(drafts.finishRefresh(key,request,false),true);
  assert.equal(drafts.read(key,4).refreshState,undefined);
  assert.equal(drafts.start(key,{op:'cancel',fields:{requestId:'after-fresh-detail'}}),true);
});

test('a late view-refresh result cannot alter a newer form or a newer request',()=>{
  const drafts=new ObligationDraftStore(),key=drafts.key('room','responsibility');
  const old:ObligationRequest={op:'signal',fields:{requestId:'old'}}, next:ObligationRequest={op:'signal',fields:{requestId:'new'}};
  drafts.read(key,3);drafts.start(key,old);drafts.finish(key,old);
  drafts.resetForm(key);drafts.patch(key,{action:'signal',note:'新的观察',formRevision:5});
  assert.equal(drafts.finishRefresh(key,old,true),false);
  assert.equal(drafts.read(key,5).note,'新的观察');assert.equal(drafts.read(key,5).refreshState,undefined);
  drafts.start(key,next);assert.equal(drafts.finishRefresh(key,old,false),false);
  assert.equal(drafts.read(key,5).pending,next);assert.equal(drafts.read(key,5).busy,true);
});
