import {randomUUID} from 'node:crypto';
import {runtimeLifecycle} from './execution-runtime-close.js';
import { readProviderMessage } from './runtime-api-stream.js';
import { apiUserContent } from './runtime-images.js';
import type { RuntimeRequest, RuntimeResult } from '../../shared/collaboration.js';
import { failureEvent, remoteFailure, exceptionFailure } from './execution-failure.js';
import { executeTool, runtimeToolErrorText, runtimeTools, type Json } from './runtime-common.js';

// Reject bodies may carry inputs or credentials. Only bounded JSON metadata is eligible.
async function responseCode(response:Response) {
  if (!response.body || !response.headers.get('content-type')?.includes('json')) {
    await response.body?.cancel().catch(()=>{}); return;
  }
  const reader=response.body.getReader();
  const timer=setTimeout(()=>void reader.cancel().catch(()=>{}),1000);
  try {
    const chunks:Uint8Array[]=[];
    let bytes=0;
    for (;;) {
      const part=await reader.read();
      if (part.done) break;
      if ((bytes+=part.value.length)>16384) return;
      chunks.push(part.value);
    }
    const raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return raw?.error?.code ?? raw?.error?.type ?? raw?.code;
  } catch { return; }
  finally {clearTimeout(timer); await reader.cancel().catch(()=>{});}
}

export async function invokeApi(request: RuntimeRequest): Promise<RuntimeResult> {
  const keyName = request.account.apiKeyEnv;
  if (!keyName || !/^[A-Z_][A-Z0-9_]{0,100}$/.test(keyName) || !process.env[keyName]) {
    request.onEvent({ kind: 'not_accepted', detail: { reason: 'Configured credential environment variable is missing; nothing sent.' } });
    request.onEvent({ kind: 'transport_settled', detail: { scope: 'request', confirmed: true, reason: 'not sent' } });
    throw new Error('API account credential is not configured.');
  }
  if (!request.member.model) throw new Error('API members require an explicit model.');
  const anthropic = request.member.carrier === 'anthropic-api';
  const base = (request.account.baseUrl ?? (anthropic ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
  const url = new URL(`${base}/${anthropic ? 'messages' : 'chat/completions'}`);
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new Error('API endpoint must use HTTPS, or HTTP on localhost for testing.');
  const messages: Json[] = [{ role: 'user', content: apiUserContent(request, anthropic) }];
  const tools = anthropic ? runtimeTools(request).map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) : runtimeTools(request).map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
  const ticket=runtimeLifecycle(request)?.begin({id:'api-loop:'+randomUUID(),kind:'host',business:'not_tracked'});
  ticket?.started('api-loop-dispatch:'+randomUUID());
  let awaitingProvider = false, explicitlySettled = false, characters=0, lastNotice=-Infinity;
  const settle = (detail: Json) => { explicitlySettled = true; request.onEvent({ kind: 'transport_settled', detail: { scope: 'request', confirmed: true, ...detail } }); };
  try {
  for (let round = 0; round < 12; round++) {
    request.signal.throwIfAborted();
    request.onEvent({ kind: 'exposed', detail: { transport: 'http', round } });
    awaitingProvider = true;
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: request.signal, headers: { 'content-type': 'application/json', ...(anthropic ? { 'x-api-key': process.env[keyName]!, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${process.env[keyName]}` }) }, body: JSON.stringify({ stream: true, model: request.member.model, messages, tools, ...(anthropic ? { max_tokens: 4096 } : {}) }) }).catch(error=>{
      if(request.progressPolicy && !request.signal.aborted)request.onEvent(failureEvent(exceptionFailure(error,'request')));
      throw error;
    });
    if (!response.ok) {
      if(request.progressPolicy) {
        const code=await responseCode(response);
        request.onEvent(failureEvent(remoteFailure('provider','request',response.status,code,response.headers.get('retry-after'))));
      } else await response.body?.cancel();
      awaitingProvider = false;
      if (round === 0 && [400, 401, 403, 404, 422, 429].includes(response.status)) request.onEvent({ kind: 'not_accepted', detail: { status: response.status, round, evidence: 'explicit HTTP rejection' } });
      settle({ status: response.status });
      if (request.images?.length && [400, 413, 415, 422].includes(response.status)) {
        throw new Error(`模型接口拒绝了含截图的输入（HTTP ${response.status}）。请确认所选模型支持图像，或缩小截图后重新发送。`);
      }
      throw new Error(`Model API returned HTTP ${response.status}.`);
    }
    let errorCode:unknown;
    const {data, streamed} = await readProviderMessage(response, anthropic, text => {
      if (text) request.onEvent({kind:'text',detail:{text}});
    }, n=>{
      if (!request.progressPolicy || !n) return;
      characters+=n;
      const time=performance.now();
      if (time-lastNotice>=10000) {
        lastNotice=time;
        request.onEvent({kind:'diagnostic',detail:{observation:'provider_progress',round,characters}});
      }
    },code=>{errorCode=code;}).catch(error=>{
      if(request.progressPolicy && !request.signal.aborted)request.onEvent(failureEvent(remoteFailure('provider','stream',undefined,errorCode)));
      throw error;
    });
    awaitingProvider = false;
    const reply = anthropic ? data : data.choices?.[0]?.message;
    const validCall = (call: Json) => call && typeof call.id === 'string' && call.id && call.type === 'function' && typeof call.function?.name === 'string' && typeof call.function?.arguments === 'string';
    const validBlock = (item: Json) => item && ((item.type === 'text' && typeof item.text === 'string') || (item.type === 'tool_use' && typeof item.id === 'string' && typeof item.name === 'string' && item.input && typeof item.input === 'object' && !Array.isArray(item.input)) || (item.type === 'thinking' && typeof item.thinking === 'string') || (item.type === 'redacted_thinking' && typeof item.data === 'string'));
    const valid = reply && reply.role === 'assistant' && (anthropic
      ? reply.type === 'message' && Array.isArray(reply.content) && reply.content.every(validBlock) && typeof reply.stop_reason === 'string'
      : (typeof reply.content === 'string' || reply.content === null || (reply.content === undefined && Array.isArray(reply.tool_calls) && reply.tool_calls.length > 0)) && (reply.tool_calls === undefined || (Array.isArray(reply.tool_calls) && reply.tool_calls.every(validCall))));
    if (!valid) {
      if (request.progressPolicy) request.onEvent(failureEvent(remoteFailure('provider','request',undefined,data?.error?.code ?? data?.error?.type)));
      throw new Error('Model API returned an invalid assistant message.');
    }
    request.onEvent({ kind: 'accepted', detail: { transport: 'http', round, evidence: 'validated assistant response', providerResponseId: typeof data.id === 'string' ? data.id : undefined } });
    const calls: Json[] = anthropic ? reply.content.filter((item: Json) => item.type === 'tool_use') : reply.tool_calls ?? [];
    const text = anthropic ? reply.content.filter((item: Json) => item.type === 'text').map((item: Json) => item.text).join('\n') : reply.content ?? '';
    if (text && !streamed) request.onEvent({ kind: 'text', detail: { text } });
    if (!calls.length) {
      if ((anthropic && data.stop_reason !== 'end_turn') || (!anthropic && data.choices?.[0]?.finish_reason !== 'stop')) throw new Error('Model response did not reach a successful terminal condition.');
      settle({ round, providerResponseId: data.id });
      return { text, continuity: 'fresh' };
    }
    if (calls.length > 16) throw new Error('Too many tool calls in one response.');
    messages.push(anthropic ? { role: 'assistant', content: reply.content } : reply);
    const results: Json[] = [];
    for (const call of calls) {
      const callId = call.id;
      if (typeof callId !== 'string' || !callId) throw new Error('Tool call is missing its native identity.');
      let output: string, error = false;
      try {
        const args = anthropic ? call.input : JSON.parse(call.function.arguments);
        output = JSON.stringify(await executeTool(request, anthropic ? call.name : call.function.name, args, callId));
      } catch (cause) {
        const fallback='Tool request was rejected by platform.';
        output=request.progressPolicy ? runtimeToolErrorText(request,anthropic ? call.name : call.function.name,cause,fallback) : fallback;
        error=true;
      }
      if (anthropic) results.push({ type: 'tool_result', tool_use_id: callId, content: output, is_error: error });
      else messages.push({ role: 'tool', tool_call_id: callId, content: output });
    }
    if (anthropic) messages.push({ role: 'user', content: results });
  }
  settle({ reason: 'tool round limit; no request outstanding' });
  throw new Error('Model exceeded the 12-round tool limit.');
  } finally {
    ticket?.confirm({proof:'host_request_settled',evidenceId:'api-loop-settled:'+randomUUID()});
    if (!awaitingProvider && !explicitlySettled) settle({ reason: 'No HTTP request remains outstanding; response parsing or local tool processing ended.' });
  }
}
