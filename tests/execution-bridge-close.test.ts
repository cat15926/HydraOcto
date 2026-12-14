import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {createExecutionLifecycle} from '../server/collaboration/execution-lifecycle.js';
import {startProjectExecutorBridge} from '../server/collaboration/project-executor-bridge.js';
import type {CliTransport} from '../server/collaboration/runtime-common.js';

test('bridge fence denies a later guest command and drains HTTP/WebSocket callbacks without claiming guest exit',async t=>{
  const lifecycle=createExecutionLifecycle({policy:'drain-v1',identity:{invocationId:'i',contractId:'c',lifecycleId:randomUUID(),sourceRevision:1,cancelRevision:0},controller:new AbortController(),persist:()=>{}});
  const written:string[]=[],killed:string[]=[];let receive!:(s:string)=>void;
  const guest:CliTransport={connect:r=>{receive=r;},write:s=>{written.push(s);},end:()=>{},kill:s=>{killed.push(s);}};
  const bridge=await startProjectExecutorBridge(()=>guest,lifecycle);t.after(()=>bridge.drain());
  const socket=new WebSocket(bridge.url,{headers:{Authorization:'Bearer '+bridge.capability}});await once(socket,'open');
  socket.send('{"id":1,"method":"initialize"}');await t.waitFor(()=>assert.equal(written.length,1));
  const response=once(socket,'message');receive('{"id":1,"result":{}}\n');await response;
  lifecycle.fence('transport_exception');const closed=once(socket,'close');socket.send('{"id":2,"method":"new-command"}');await closed;
  await bridge.drain();assert.equal(written.length,1);assert.deepEqual(killed,['SIGTERM']);
  const receipt=await lifecycle.close();assert.equal(receipt.releaseEligible,true);assert.equal(receipt.resources.length,1);assert.equal(receipt.resources[0]!.kind,'host');assert.equal(receipt.resources[0]!.confirmation?.proof,'host_request_settled');
});
