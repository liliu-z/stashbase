import assert from 'node:assert/strict';
import test from 'node:test';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { modelStream } from '../hosted-agent-stream.ts';
import { HostedAgentRequestDiagnostic } from '../hosted-agent-diagnostics.ts';
import { agentTurnFailureFor } from '../agent-turn-failure.ts';
import { classifyAgentTurnFailure } from '../agent-turn-failure.ts';
import { telemetry } from '../telemetry.ts';
import type { TelemetryEvent } from '../../shared/protocols/http/telemetry.ts';

test('hosted Agent broker keeps the account credential upstream and streams an OpenAI-compatible response', async (t) => {
  const accessCalls: boolean[] = [];
  const upstream: Array<{ url: string; authorization: string | null; idempotencyKey: string | null; turnId: string | null; profile: string | null; version: string | null; body: string }> = [];
  const broker = new HostedAgentBroker({
    accessToken: async ({ forceRefresh = false } = {}) => {
      accessCalls.push(forceRefresh);
      return forceRefresh ? 'fresh-account-token' : 'stale-account-token';
    },
    fetch: async (input, init) => {
      upstream.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
        idempotencyKey: new Headers(init?.headers).get('idempotency-key'),
        turnId: new Headers(init?.headers).get('x-stashbase-agent-turn-id'),
        profile: new Headers(init?.headers).get('x-stashbase-agent-profile'),
        version: new Headers(init?.headers).get('x-stashbase-agent-profile-version'),
        body: String(init?.body),
      });
      if (upstream.length === 1) return new Response('{}', { status: 401 });
      return new Response('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    upstreamUrl: 'https://gateway.invalid/v1/agent/chat/completions',
    clientVersion: () => 'test-version',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('agent-session-1')!;
  broker.beginTurn('agent-session-1', '00000000-0000-4000-8000-000000000001');

  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: runtime.model, messages: [{ role: 'user', content: 'hello' }], stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(await response.text(), /\[DONE\]/);
  assert.deepEqual(accessCalls, [false, true]);
  assert.equal(upstream.length, 2);
  assert.equal(upstream[0].authorization, 'Bearer stale-account-token');
  assert.equal(upstream[1].authorization, 'Bearer fresh-account-token');
  assert.ok(upstream[0].idempotencyKey);
  assert.equal(upstream[1].idempotencyKey, upstream[0].idempotencyKey);
  assert.equal(upstream[0].turnId, '00000000-0000-4000-8000-000000000001');
  assert.equal(upstream[1].turnId, upstream[0].turnId);
  assert.equal(upstream[0].profile, null);
  assert.equal(upstream[0].version, null);
  assert.equal(runtime.model, 'stashbase-agent-default');
  assert.equal(upstream[0].url, 'https://gateway.invalid/v1/agent/chat/completions');
  assert.doesNotMatch(upstream[0].body, /account-token/);
});

test('hosted Agent broker retains the gateway retry delay on a short-term limit', async (t) => {
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => Response.json({ code: 'agent_rate_limited', message: 'Too many Agent requests or too much short-term usage.' },
      { status: 429, headers: { 'retry-after': '37' } }),
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('short-term-limit')!;
  broker.beginTurn('short-term-limit', '00000000-0000-4000-8000-000000000020');
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '37');
  assert.deepEqual(await response.json(), { error: {
    message: 'Too many Agent requests or too much short-term usage.',
    type: 'stashbase_hosted_error', code: 'agent_rate_limited',
  } });
});

test('the hosted tool menu guides ordinary reads to available project tools', async (t) => {
  const requests: Array<{ tools: Array<{ type: string; function: { name: string; description: string; parameters: object } }>; tool_choice?: string }> = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('project-tools')!;
  broker.beginTurn('project-tools', '00000000-0000-4000-8000-000000000016');
  const tool = (name: string) => ({ type: 'function', function: {
    name, description: `Original ${name} description.`, parameters: { type: 'object' },
  } });
  const bash = tool('bash');
  const write = tool('write');
  const read = tool('read');
  const glob = tool('glob');
  const grep = tool('grep');
  const projectTools = [
    'stashbase_read_file',
    'stashbase_list_directory',
    'stashbase_search_project',
    'stashbase_move_file',
    'stashbase_delete_file',
    'stashbase_create_interactive_note',
  ].map(tool);
  const send = async (tools: typeof projectTools) => {
    const reply = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Read the draft and search the project.' }], tools, tool_choice: 'auto', stream: true }),
    });
    assert.equal(reply.status, 200);
    await reply.text();
    return requests.at(-1)!;
  };

  const nativeTools = [bash, read, glob, grep, write];
  const primary = await send([...nativeTools, ...projectTools]);
  for (const [index, nativeTool] of nativeTools.entries()) {
    const definition = primary.tools[index]!.function;
    assert.deepEqual({ ...definition, description: nativeTool.function.description }, nativeTool.function);
    assert.ok(definition.description.endsWith(nativeTool.function.description));
    assert.deepEqual(projectTools.filter(tool => definition.description.includes(tool.function.name)).map(tool => tool.function.name), [
      ['stashbase_read_file', 'stashbase_list_directory', 'stashbase_search_project', 'stashbase_move_file', 'stashbase_delete_file'],
      ['stashbase_read_file', 'stashbase_list_directory'],
      ['stashbase_list_directory'],
      ['stashbase_search_project'],
      ['stashbase_create_interactive_note'],
    ][index]);
  }
  assert.deepEqual(primary.tools.slice(nativeTools.length), projectTools);
  assert.equal(primary.tool_choice, 'auto');

  const partial = await send([bash, projectTools[0]!]);
  assert.match(partial.tools[0]!.function.description, /stashbase_read_file/);
  assert.doesNotMatch(partial.tools[0]!.function.description, /stashbase_list_directory|stashbase_search_project|stashbase_move_file|stashbase_delete_file|stashbase_create_interactive_note/);
  assert.deepEqual((await send(nativeTools)).tools, nativeTools, 'no instruction to use unavailable tools');
});

test('model calls and permission reviews share a turn and leave model routing to the service', async (t) => {
  const measured: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => measured.push(event));
  const seen: Array<{ turn: string | null; profile: string | null; version: string | null }> = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      seen.push({
        turn: headers.get('x-stashbase-agent-turn-id'),
        profile: headers.get('x-stashbase-agent-profile'),
        version: headers.get('x-stashbase-agent-profile-version'),
      });
      return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: {"usage":{"prompt_tokens":42,"completion_tokens":1}}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('model-turns')!;
  const call = async () => (await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
  })).text();

  const model = { profile: 'writer-pro' };
  broker.beginTurn('model-turns', '00000000-0000-4000-8000-000000000011', model);
  await call();
  await call();
  broker.endTurn('model-turns');
  broker.beginTurn('model-turns', '00000000-0000-4000-8000-000000000012', { profile: 'writer-fast' });
  await call();

  assert.deepEqual(seen, [
    { turn: '00000000-0000-4000-8000-000000000011', profile: null, version: null },
    { turn: '00000000-0000-4000-8000-000000000011', profile: null, version: null },
    { turn: '00000000-0000-4000-8000-000000000012', profile: null, version: null },
  ]);
  assert.deepEqual(measured.filter(event => event.event === 'agent_model_call')
    .map(event => [event.purpose, event.turn_id, event.input_tokens, event.output_tokens]), [
    ['response', seen[0]!.turn, 42, 1],
    ['response', seen[1]!.turn, 42, 1],
    ['response', seen[2]!.turn, 42, 1],
  ]);
});

for (const [status, code] of [[422, 'agent_model_configuration_changed'], [503, 'agent_model_unavailable']] as const) {
  test(`a refused model (${code}) ends without a native retry and asks for a model refresh`, async (t) => {
    let calls = 0;
    const broker = new HostedAgentBroker({
      accessToken: async () => 'fixture-token',
      fetch: async () => {
        calls += 1;
        return Response.json({ code, message: 'Service wording may change.' }, { status });
      },
      upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('model-refused')!;
    broker.beginTurn('model-refused', '00000000-0000-4000-8000-000000000013', { profile: 'writer-pro' });
    const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    const payload = await response.json() as { error: { code: string; message: string } };
    // 422 is outside the native runtime's retryable statuses.
    assert.equal(response.status, 422);
    assert.equal(payload.error.code, code);
    assert.equal(classifyAgentTurnFailure(payload.error.message), 'model-changed');
    assert.equal(calls, 1);
  });
}

for (const code of ['agent_provider_unavailable', 'agent_provider_budget_exhausted'] as const) {
  test(`a provider outage (${code}) fails the turn once instead of inviting native retries`, async (t) => {
    let calls = 0;
    const broker = new HostedAgentBroker({
      accessToken: async () => 'fixture-token',
      fetch: async () => {
        calls += 1;
        return Response.json({ error: { code, message: 'The Agent model provider is temporarily unavailable.' } }, { status: 503 });
      },
      upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('provider-outage')!;
    broker.beginTurn('provider-outage', '00000000-0000-4000-8000-000000000021');
    const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const payload = await response.json() as { error: { code: string; message: string } };
    assert.equal(response.status, 422);
    assert.equal(payload.error.code, code);
    assert.match(payload.error.message, /switch to another agent/);
    // Not the user's own quota, so no quota or network recovery is offered.
    assert.equal(classifyAgentTurnFailure(payload.error.message), null);
    assert.equal(calls, 1);
  });
}

const emptyResponse = 'data: {"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}\r\n\r\n'
  + 'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":0}}\r\n\r\ndata: [DONE]\r\n\r\n';

async function streamHarness(t: test.TestContext, respond: (attempt: number, signal: AbortSignal) => Response) {
  const calls: Array<{ body: string; key: string | null; turn: string | null }> = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ body: String(init?.body), key: headers.get('idempotency-key'), turn: headers.get('x-stashbase-agent-turn-id') });
      return respond(calls.length, init!.signal!);
    },
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('empty-response')!;
  broker.beginTurn('empty-response', '00000000-0000-4000-8000-000000000004');
  return { broker, calls, request: () => fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'tool', tool_call_id: 'saved-file', content: 'File already written' }], stream: true }),
  }) };
}

function sse(text: string): Response {
  // Exercise fragmented UTF-8 and SSE delimiters, rather than one convenient chunk.
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

test('a short provider Retry-After is honored once using the same request identity', async (t) => {
  for (const scenario of [
    { retryAfter: '0', recovered: true, calls: 2 },
    { retryAfter: '0', recovered: false, calls: 2, retryStatus: 503 },
    { retryAfter: '0', recovered: false, calls: 2, retryStatus: 409 },
    { retryAfter: '60', recovered: false, calls: 1 },
  ]) {
    const harness = await streamHarness(t, (attempt) =>
      scenario.recovered && attempt > 1
        ? sse('data: {"choices":[{"delta":{"content":"Ready"}}]}\n\ndata: [DONE]\n\n')
        : Response.json(
          { error: { code: 'agent_provider_budget_exhausted' } },
          { status: attempt > 1 ? scenario.retryStatus ?? 503 : 503, headers: { 'retry-after': scenario.retryAfter } },
        ));
    const response = await harness.request();
    assert.equal(response.status, scenario.recovered ? 200 : 422);
    await response.text();
    assert.equal(harness.calls.length, scenario.calls);
    if (scenario.calls === 2) assert.deepEqual(harness.calls[0], harness.calls[1]);
  }
});

test('a failed transport during the bounded provider retry ends with the original outage', async (t) => {
  const harness = await streamHarness(t, (attempt) => {
    if (attempt > 1) throw new Error('fixture gateway disconnected');
    return Response.json({ error: { code: 'agent_provider_unavailable' } }, {
      status: 503, headers: { 'retry-after': '0' },
    });
  });
  const response = await harness.request();
  assert.equal(response.status, 422);
  const payload = await response.json() as { error: { code: string; message: string } };
  assert.equal(payload.error.code, 'agent_provider_unavailable');
  assert.match(payload.error.message, /switch to another agent/);
  assert.equal(harness.calls.length, 2);
});

test('an unstructured gateway 503 stops the native retry loop', async (t) => {
  const harness = await streamHarness(t, () => new Response('Service unavailable', {
    status: 503, headers: { 'retry-after': '0' },
  }));
  const response = await harness.request();
  assert.equal(response.status, 422);
  const { error } = await response.json() as { error: { message: string; code: string } };
  assert.equal(error.code, 'agent_gateway_unavailable');
  assert.match(error.message, /switch to another agent/);
  assert.equal(harness.calls.length, 1);
});

test('an empty model response retries only the model call, retaining tool results and turn identity', async (t) => {
  const answer = 'data: {"choices":[{"delta":{"content":"已保存"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const harness = await streamHarness(t, attempt => sse(attempt === 1 ? emptyResponse : answer));
  const response = await harness.request();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), answer, 'empty attempt framing must not leak downstream');
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[0].body, harness.calls[1].body, 'never resend the user turn without its tool results');
  assert.equal(harness.calls[0].turn, harness.calls[1].turn);
  assert.notEqual(harness.calls[0].key, harness.calls[1].key, 'a new model attempt must not reuse a settled accounting request');
});

test('repeated empty model responses fail visibly after one retry', async (t) => {
  const harness = await streamHarness(t, () => sse(emptyResponse));
  const response = await harness.request();
  assert.equal(response.status, 422, 'native runtime must not keep retrying an exhausted recovery');
  assert.equal(harness.calls.length, 2);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'agent_empty_response');
  assert.match(body.error.message, /empty response twice/);
});

const interruptedResponse = 'data: {"error":{"code":"agent_provider_unavailable","message":"The Agent model provider interrupted the response."}}\n\n';

for (const code of ['agent_response_interrupted', 'agent_response_stalled'] as const) {
  test(`an explicit gateway terminal frame (${code}) does not replay uncertain work`, async (t) => {
    const wire = `data: ${JSON.stringify({ error: { code, message: 'The gateway ended this attempt.' } })}\n\ndata: [DONE]\n\n`;
    const harness = await streamHarness(t, () => sse(wire));
    const response = await harness.request();
    assert.equal(response.status, 422);
    assert.equal((await response.json() as { error: { code: string } }).error.code, code);
    assert.equal((await harness.request()).status, 422);
    assert.equal(harness.calls.length, 1);
    assert.match(JSON.stringify(harness.broker.diagnostic('empty-response')), new RegExp(code));
  });
}

test('a hosted stream interruption before output retries the continuation once and preserves completed tool results', async (t) => {
  const answer = 'data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const harness = await streamHarness(t, attempt => sse(attempt === 1 ? interruptedResponse : answer));
  const response = await harness.request();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), answer);
  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[0].body, harness.calls[1].body);
  assert.equal(harness.calls[0].turn, harness.calls[1].turn);
  assert.notEqual(harness.calls[0].key, harness.calls[1].key);
});

test('repeated hosted stream interruptions end without inviting native overload retries', async (t) => {
  const harness = await streamHarness(t, () => sse(interruptedResponse));
  const response = await harness.request();
  assert.equal(response.status, 422);
  assert.equal(harness.calls.length, 2);
  const body = await response.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'agent_response_interrupted');
  assert.match(body.error.message, /interrupted.*completed file changes have been kept/);
  assert.doesNotMatch(body.error.message, /overload|unavailable/i);
  assert.match(JSON.stringify(harness.broker.diagnostic('empty-response')), /agent_provider_unavailable/);
});

for (const sequence of [[emptyResponse, interruptedResponse], [interruptedResponse, emptyResponse]]) {
  test(`empty and interrupted responses share one recovery budget: ${sequence[0] === emptyResponse ? 'empty' : 'interrupted'} first`, async (t) => {
    const harness = await streamHarness(t, attempt => sse(sequence[attempt - 1]!));
    const response = await harness.request();
    assert.equal(response.status, 422);
    assert.equal(harness.calls.length, 2);
    assert.match(await response.text(), /agent_response_interrupted/);
  });
}

test('an interruption sharing a frame with output preserves the output without replaying it', async (t) => {
  const harness = await streamHarness(t, () => sse(`data: ${JSON.stringify({
    choices: [{ delta: { content: 'Keep this text' }, finish_reason: 'error',
      error: { code: 'agent_provider_unavailable', message: 'Interrupted' } }],
  })}\r\n\r\n`));
  const response = await harness.request();
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.equal(harness.calls.length, 1);
  assert.match(text, /Keep this text/);
  assert.match(text, /agent_response_interrupted/);
  assert.doesNotMatch(text, /agent_provider_unavailable/);
  assert.match(JSON.stringify(harness.broker.diagnostic('empty-response')), /agent_provider_unavailable/);
});

test('large model frames keep Unicode output intact and still stop on a following hosted interruption', async (t) => {
  const prefix = `data: ${JSON.stringify({ choices: [{ delta: { content: '📝'.repeat(80_000) } }] })}\r\n\r\n`;
  const harness = await streamHarness(t, () => new Response(prefix + interruptedResponse, { headers: { 'content-type': 'text/event-stream' } }));
  const text = await (await harness.request()).text();
  assert.ok(text.startsWith(prefix));
  assert.match(text, /agent_response_interrupted/);
  assert.equal(harness.calls.length, 1);
});

for (const delta of [{ content: 'Partial 中文 reply' }, { reasoning_content: 'Thinking' },
  { tool_calls: [{ index: 0, function: { arguments: '{' } }] }]) {
  test(`a hosted interruption after output is terminal, including within one transport chunk: ${JSON.stringify(delta)}`, async (t) => {
    const prefix = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
    const wire = prefix + interruptedResponse;
    for (const fragmented of [false, true]) {
      const harness = await streamHarness(t, () => fragmented ? sse(wire)
        : new Response(wire, { headers: { 'content-type': 'text/event-stream' } }));
      const response = await harness.request();
      const text = await response.text();
      assert.equal(response.status, 200);
      assert.ok(text.startsWith(prefix), 'keep every already-produced delta');
      assert.match(text, /agent_response_interrupted/);
      assert.doesNotMatch(text, /agent_provider_unavailable|Provider is overloaded/);
      assert.equal(harness.calls.length, 1);
      assert.match(JSON.stringify(harness.broker.diagnostic('empty-response')), /agent_provider_unavailable/);
    }
  });
}

for (const output of [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'write', type: 'function', function: { name: 'stashbase_write_file', arguments: '{' } }] } }] },
  { choices: [{ delta: { content: 'Partial reply' } }] },
  { choices: [{ delta: { reasoning_content: 'Thinking' } }] },
  { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
  { error: { message: 'Provider refused this request' } },
]) {
  test(`model output is never replayed: ${JSON.stringify(output)}`, async (t) => {
    const body = `data: ${JSON.stringify(output)}\n\n`;
    let finish!: () => void;
    const harness = await streamHarness(t, () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        finish = () => controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    const response = await harness.request();
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), body, 'output must stream before upstream EOF');
    finish();
    assert.equal((await reader.read()).done, true);
    assert.equal(harness.calls.length, 1);
  });
}

test('retiring a turn cancels an empty prefix without starting a retry', async (t) => {
  const entered = deferred<void>();
  const cancelled = deferred<void>();
  const harness = await streamHarness(t, () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
      entered.resolve();
    },
    cancel() { cancelled.resolve(); },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  const request = assert.rejects(harness.request());
  await entered.promise;
  harness.broker.endTurn('empty-response');
  await Promise.all([request, cancelled.promise]);
  assert.equal(harness.calls.length, 1);
});

test('empty response buffering is bounded and malformed events are not retried', async (t) => {
  const oversized = await streamHarness(t, () => sse(`: ${' '.repeat(65 * 1024)}\n\n`));
  const response = await oversized.request();
  assert.equal(response.status, 422);
  assert.match(await response.text(), /without a reply/);
  assert.equal(oversized.calls.length, 1);
  const malformed = await streamHarness(t, () => sse('data: {broken}\n\n'));
  assert.equal(await (await malformed.request()).text(), 'data: {broken}\n\n');
  assert.equal(malformed.calls.length, 1);
});

for (const scenario of [
  { code: 'agent_allowance_reserved', message: 'Available base and bonus credits cannot cover this request while credits are reserved. Try a shorter conversation or check the balance and reservations in Settings → Account.', kind: 'allowance-exhausted' },
  { code: 'agent_allowance_exhausted', message: 'Available base and bonus credits cannot cover this request. Try a shorter conversation or check your credits and refill date in Settings → Account.', kind: 'allowance-exhausted' },
  { code: 'agent_turn_budget_exhausted', message: 'This agent turn has insufficient spending budget for another model call.', kind: 'quota' },
]) {
  test(`hosted Agent broker preserves the recovery for ${scenario.code}`, async (t) => {
    const broker = new HostedAgentBroker({
      accessToken: async () => 'account-token',
      fetch: async () => Response.json({ code: scenario.code, message: 'Limit reached.' }, { status: 402 }),
      upstreamUrl: 'https://gateway.invalid/v1/agent/chat/completions',
      clientVersion: () => 'test-version',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('agent-session-2')!;
    broker.beginTurn('agent-session-2', '00000000-0000-4000-8000-000000000002');
    const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
      body: '{}',
    });
    const payload = await response.json() as { error: { message: string; code: string } };
    assert.equal(response.status, 402);
    assert.equal(payload.error.message, scenario.message);
    assert.equal(payload.error.code, scenario.code);
    assert.deepEqual(agentTurnFailureFor(payload.error.message), { kind: scenario.kind });
  });
}

test('hosted Agent broker rejects non-broker credentials before contacting the gateway', async (t) => {
  let called = false;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'account-token',
    fetch: async () => { called = true; return new Response('{}'); },
    upstreamUrl: 'https://gateway.invalid/v1/agent/chat/completions',
    clientVersion: () => 'test-version',
  });
  await broker.start();
  t.after(() => broker.close());
  const response = await fetch(`${broker.runtime()!.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 401);
  assert.equal(called, false);
});

test('hosted Agent broker isolates session credentials and rejects calls outside an active turn', async (t) => {
  let called = false;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'account-token',
    fetch: async () => { called = true; return new Response('{}'); },
    upstreamUrl: 'https://gateway.invalid/v1/agent/chat/completions',
    clientVersion: () => 'test-version',
  });
  await broker.start();
  t.after(() => broker.close());
  const first = broker.runtime('agent-session-a')!;
  const second = broker.runtime('agent-session-b')!;
  assert.notEqual(first.apiKey, second.apiKey);

  const response = await fetch(`${first.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${first.apiKey}`, 'content-type': 'application/json' },
    body: '{}',
  });
  const payload = await response.json() as { error: { code: string } };
  assert.equal(response.status, 422);
  assert.equal(payload.error.code, 'agent_turn_required');
  assert.equal(called, false);
  assert.throws(
    () => broker.beginTurn('agent-session-a', 'not-a-uuid'),
    /turn id must be a valid UUID/,
  );
});

for (const during of ['token', 'refresh', 'upstream'] as const) {
  test(`retiring a turn cancels a model call waiting on ${during}`, async (t) => {
    const entered = deferred<void>();
    const token = deferred<string>();
    let upstreamCalls = 0;
    let upstreamSignal: AbortSignal | null | undefined;
    const broker = new HostedAgentBroker({
      accessToken: async ({ forceRefresh } = {}) => {
        if (during === 'token' || (during === 'refresh' && forceRefresh)) {
          entered.resolve();
          return token.promise;
        }
        return 'fixture-token';
      },
      fetch: async (_url, init) => {
        upstreamCalls++;
        upstreamSignal = init?.signal;
        if (during === 'refresh') return new Response('{}', { status: 401 });
        if (during === 'upstream') {
          entered.resolve();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          });
        }
        return new Response('{}');
      },
      upstreamUrl: 'https://gateway.invalid',
      clientVersion: () => 'fixture',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('retired')!;
    broker.beginTurn('retired', '00000000-0000-4000-8000-000000000003');
    const request = fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` }, body: '{}',
    });
    const rejected = assert.rejects(request);
    await entered.promise;
    broker.endTurn('retired');
    broker.releaseChannel('retired');
    token.resolve('late-token');
    await rejected;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(upstreamCalls, during === 'token' ? 0 : 1);
    if (upstreamSignal) assert.equal(upstreamSignal.aborted, true);
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('hosted broker adapts inline PDFs without changing image bytes, text, tools, or other file parts', async (t) => {
  let forwarded: Record<string, unknown> | undefined;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      forwarded = JSON.parse(String(init?.body));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }, upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'test',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('attachment-test')!;
  broker.beginTurn('attachment-test', '00000000-0000-4000-8000-000000000001');
  const text = { type: 'text', text: 'Read this' };
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } };
  const file = { type: 'file', file: { filename: 'note.txt', file_data: 'data:text/plain;base64,aGVsbG8=' } };
  const pdf = 'data:application/pdf;base64,JVBERi0xLjQ=';
  const tool = { role: 'tool', content: 'Saved document', tool_call_id: 'one' };
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: [text, image, file, { type: 'file', file: { file_data: pdf } }] }, tool], stream: true }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(forwarded, { messages: [{ role: 'user', content: [text, image, file, { type: 'image_url', image_url: { url: pdf } }] }, tool], stream: true });
});

test('hosted broker coalesces consecutive user messages and deduplicates repeated retries', async (t) => {
  const forwarded: Array<Record<string, unknown>> = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      forwarded.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'test',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('consecutive-user-test')!;
  broker.beginTurn('consecutive-user-test', '00000000-0000-4000-8000-000000000099');

  const pdf = 'data:application/pdf;base64,JVBERi0xLjQ=';
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'First question' }] },
        { role: 'assistant', content: 'First answer' },
        // Simulates an aborted turn followed by a follow-up retried 3 times.
        { role: 'user', content: [{ type: 'text', text: 'Interrupted question' }, { type: 'file', file: { file_data: pdf } }] },
        { role: 'user', content: [{ type: 'text', text: 'Follow-up question' }] },
        { role: 'user', content: [{ type: 'text', text: 'Follow-up question' }] },
        { role: 'user', content: [{ type: 'text', text: 'Follow-up question' }] },
      ],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(forwarded[0], {
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'First question' }] },
      { role: 'assistant', content: 'First answer' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Interrupted question' },
          { type: 'image_url', image_url: { url: pdf } },
          { type: 'text', text: 'Follow-up question' },
        ],
      },
    ],
    stream: true,
  });
});

test('coalescing consecutive user turns strips invalidated prior-turn reasoning_details downstream', async (t) => {
  const forwarded: unknown[] = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'token',
    fetch: async (_url, init) => {
      forwarded.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('coalesce-thinking-test')!;
  broker.beginTurn('coalesce-thinking-test', '00000000-0000-4000-8000-000000000098');

  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'Aborted turn' },
        { role: 'user', content: 'Retried turn' },
        {
          role: 'assistant',
          content: 'Answered after retry',
          reasoning_details: [{ type: 'reasoning.text', format: 'stashbase-anthropic-v1', text: 'old', signature: 'sig_stale' }],
        },
        { role: 'user', content: 'Next question' },
      ],
      stream: true,
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(forwarded[0], {
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'Aborted turn\n\nRetried turn' },
      { role: 'assistant', content: 'Answered after retry' },
      { role: 'user', content: 'Next question' },
    ],
    stream: true,
  });
});

for (const [label, suffix, expected] of [
  ['unknown finish', 'data: {"choices":[{"delta":{},"finish_reason":"unknown"}]}\n\ndata: [DONE]\n\n', /"finish_reasons":\["unknown"\]/],
  ['stream error', 'data: {"error":{"code":"provider_overloaded","message":"Upstream overloaded token=fixture-secret"}}\n\n', /provider_overloaded/],
  ['malformed frame', 'data: {broken\n\n', /"malformed_frames":1/],
] as const) {
  test(`broker retains ${label} evidence and request identity without capturing conversation content`, async (t) => {
    const wire = 'data: {"choices":[{"delta":{"content":"PRIVATE MODEL OUTPUT"}}]}\n\n' + suffix;
    const broker = new HostedAgentBroker({
      accessToken: async () => 'private-account-token',
      fetch: async () => new Response(wire, { headers: {
        'content-type': 'text/event-stream', 'x-request-id': 'provider-request-42',
      } }),
      upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('diagnostic-session')!;
    broker.beginTurn('diagnostic-session', '00000000-0000-4000-8000-000000000011');
    const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'PRIVATE PROMPT' }], stream: true }),
    });
    assert.equal(await response.text(), wire, 'observation must not change model output');
    const diagnostic = broker.diagnostic('diagnostic-session')!;
    assert.equal(diagnostic.http_status, 200);
    assert.equal(diagnostic.request_id, 'provider-request-42');
    assert.match(diagnostic.message + JSON.stringify(diagnostic.causes), expected);
    assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE|fixture-secret|private-account-token/);
    assert.equal(broker.diagnostic('other-session'), undefined);
    broker.beginTurn('diagnostic-session', '00000000-0000-4000-8000-000000000012');
    assert.equal(broker.diagnostic('diagnostic-session'), undefined, 'new turns cannot inherit an earlier failure');
  });
}

test('broker retains the original socket cause and closes cleanly with a terminal interruption when an already-streaming model response fails', async (t) => {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture',
    fetch: async () => new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), {
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'broken-stream-42' },
    }),
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('broken-stream')!;
  broker.beginTurn('broken-stream', '00000000-0000-4000-8000-000000000011');
  const pending = fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` }, body: '{}',
  });
  while (!controller!) await new Promise(resolve => setImmediate(resolve));
  controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  const response = await pending;
  const reading = response.text();
  controller.error(Object.assign(new Error('upstream socket reset'), { code: 'ECONNRESET' }));
  const text = await reading;
  assert.match(text, /"content":"partial"/);
  assert.match(text, /agent_response_interrupted/);
  const diagnostic = broker.diagnostic('broken-stream')!;
  assert.equal(diagnostic.request_id, 'broken-stream-42');
  assert.match(JSON.stringify(diagnostic.causes), /ECONNRESET/);
  assert.match(diagnostic.message, /"stream_ended":false/);
});

test('broker ends a stalled header request without native retries or duplicate dispatch', async (t) => {
  let calls = 0;
  let aborted = false;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      calls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
    responseTimeoutMs: 40,
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('header-timeout')!;
  broker.beginTurn('header-timeout', '00000000-0000-4000-8000-000000000021');
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: '{}',
  });
  assert.equal(response.status, 422);
  const payload = await response.json() as { error: { code: string; message: string } };
  assert.equal(payload.error.code, 'agent_response_stalled');
  assert.match(payload.error.message, /stopped responding/i);
  assert.equal(calls, 1);
  assert.equal(aborted, true);
  assert.match(JSON.stringify(broker.diagnostic('header-timeout')?.causes), /ETIMEDOUT/);
  const duplicate = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` }, body: '{}',
  });
  assert.equal(duplicate.status, 422);
  assert.deepEqual(await duplicate.json(), payload);
  assert.equal(calls, 1, 'a native retry of a terminal turn must not dispatch another paid model call');
});

test('broker ends a silent role-only stream while heartbeats keep long-context responses alive', async (t) => {
  let calls = 0;
  let cancelled = false;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => {
      calls++;
      if (calls === 1) {
        // Matches the incident: HTTP 200, one assistant role frame, then silence.
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
          },
          cancel() { cancelled = true; },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      // Sends heartbeats faster than the idle timeout, then replies.
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'));
          for (let i = 0; i < 4; i++) {
            controller.enqueue(new TextEncoder().encode(': heartbeat\n'));
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"still alive"}}]}\n\ndata: [DONE]\n\n'));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
    streamIdleTimeoutMs: 60,
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('pre-output-idle')!;
  broker.beginTurn('pre-output-idle', '00000000-0000-4000-8000-000000000022');
  const stalled = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: '{}',
  });
  assert.equal(stalled.status, 422);
  assert.equal((await stalled.json() as { error: { code: string } }).error.code, 'agent_response_stalled');
  assert.equal(cancelled, true);
  assert.match(JSON.stringify(broker.diagnostic('pre-output-idle')?.causes), /ETIMEDOUT/);
  const duplicate = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` }, body: '{}',
  });
  assert.equal(duplicate.status, 422);
  assert.equal(calls, 1);

  broker.beginTurn('pre-output-idle', '00000000-0000-4000-8000-000000000023');
  const alive = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'long context '.repeat(25_000) }], stream: true }),
  });
  assert.equal(alive.status, 200);
  assert.match(await alive.text(), /still alive/);
  assert.equal(calls, 2, 'a fresh user turn remains usable after terminal recovery');
});

for (const scenario of ['transport', 'pre-output disconnect', 502, 504] as const) {
  test(`a failed model dispatch (${scenario}) is terminal for this turn`, async (t) => {
    const harness = await streamHarness(t, () => {
      if (scenario === 'transport') throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
      if (scenario === 'pre-output disconnect') return new Response(new ReadableStream({
        start(controller) { controller.error(Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })); },
      }), { headers: { 'content-type': 'text/event-stream' } });
      return Response.json({ error: { message: 'upstream failure' } }, { status: scenario });
    });
    const response = await harness.request();
    assert.equal(response.status, 422);
    const payload = await response.json() as { error: { code: string } };
    assert.equal(payload.error.code, scenario === 504 ? 'agent_response_stalled' : 'agent_response_interrupted');
    const duplicate = await harness.request();
    assert.equal(duplicate.status, 422);
    assert.deepEqual(await duplicate.json(), payload);
    assert.equal(harness.calls.length, 1);
  });
}

test('broker ends a stalled post-output stream with a terminal interruption instead of hanging or dropping raw', async (t) => {
  let cancelled = false;
  let calls = 0;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => {
      calls++;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"First half"}}]}\n\n'));
        },
        cancel() { cancelled = true; },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
    streamIdleTimeoutMs: 50,
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('post-output-idle')!;
  broker.beginTurn('post-output-idle', '00000000-0000-4000-8000-000000000023');
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: '{}',
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /First half/);
  assert.match(text, /agent_response_interrupted/);
  assert.equal(cancelled, true);
  assert.match(JSON.stringify(broker.diagnostic('post-output-idle')?.causes), /ETIMEDOUT/);
  const duplicate = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` }, body: '{}',
  });
  assert.equal(duplicate.status, 422);
  assert.equal((await duplicate.json() as { error: { code: string } }).error.code, 'agent_response_interrupted');
  assert.equal(calls, 1);
});

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } };
for (const [name, messages, stop] of [
  ['text only allows native recovery', [{ role: 'user', content: 'hello' }], undefined],
  ['first-message media stops as too large', [{ role: 'user', content: [image] }], /too large/],
  ['new media in a long chat stops before lossy compaction', [
    { role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' },
    { role: 'user', content: [{ type: 'text', text: 'read this' }, image] }], /too long.*new chat/],
  ['media the model already answered allows native recovery', [
    { role: 'user', content: [image] }, { role: 'assistant', content: 'a lighthouse' },
    { role: 'user', content: 'and next?' }], undefined],
] as const) {
  test(`413 ${name}`, async (t) => {
    const measured: TelemetryEvent[] = [];
    t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => measured.push(event));
    let calls = 0;
    const broker = new HostedAgentBroker({
      accessToken: async () => 'fixture-token',
      fetch: async () => {
        calls++;
        return Response.json({ code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' }, { status: 413 });
      },
      upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
    });
    await broker.start();
    t.after(() => broker.close());
    const runtime = broker.runtime('overflow')!;
    broker.beginTurn('overflow', '00000000-0000-4000-8000-000000000020');
    const body = JSON.stringify({ messages, stream: true });
    const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
      body,
    });
    assert.equal(response.status, stop ? 422 : 413);
    const payload = await response.json() as { error: { code: string; message: string } };
    assert.equal(payload.error.code, stop ? 'agent_attachment_recovery_required' : 'agent_context_too_large');
    assert.equal(calls, 1);
    const mediaParts = name === 'text only allows native recovery' ? 0 : 1;
    assert.deepEqual(measured.find(event => event.event === 'agent_request_size_refused'), {
      event: 'agent_request_size_refused', runtime: 'stashbase',
      turn_id: '00000000-0000-4000-8000-000000000020', via: 'gateway', request_bytes: Buffer.byteLength(body),
      media_parts: mediaParts, media_encoded_bytes: mediaParts * 8,
    });
    if (stop) assert.match(payload.error.message, stop);
  });
}

test('the broker upload ceiling stops before dispatch and cannot trigger context compaction', async (t) => {
  let calls = 0;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => { calls++; return new Response(); },
    upstreamUrl: 'https://gateway.invalid', clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('upload-limit')!;
  broker.beginTurn('upload-limit', '00000000-0000-4000-8000-000000000020');
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(16 * 1024 * 1024) }] }),
  });
  assert.equal(response.status, 422);
  const payload = await response.json() as { error: { code: string; message: string } };
  assert.equal(payload.error.code, 'agent_request_size_limit');
  assert.match(payload.error.message, /upload size limit.*shorten the request/);
  assert.equal(calls, 0);
});

test('heartbeat-only SSE streams hit the stall timeout without retrying indefinitely', async (t) => {
  let calls = 0;
  let interval: ReturnType<typeof setInterval> | undefined;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async (_url, init) => {
      calls++;
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
          interval = setInterval(() => {
            try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { /* closed */ }
          }, 15);
          init?.signal?.addEventListener('abort', () => {
            if (interval) clearInterval(interval);
            try { controller.close(); } catch { /* closed */ }
          }, { once: true });
        },
        cancel() {
          if (interval) clearInterval(interval);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
    streamIdleTimeoutMs: 200,
    streamStallTimeoutMs: 70,
  });
  await broker.start();
  t.after(() => {
    if (interval) clearInterval(interval);
    return broker.close();
  });
  const runtime = broker.runtime('heartbeat-stall')!;
  broker.beginTurn('heartbeat-stall', '00000000-0000-4000-8000-000000000021');
  const response = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }], stream: true }),
  });
  assert.equal(response.status, 422);
  const payload = await response.json() as { error: { code: string; message: string } };
  assert.equal(payload.error.code, 'agent_response_stalled');
  assert.match(payload.error.message, /stopped responding/);
  assert.equal(calls, 1);
});

// Reproduce a timer callback running before the wall clock registers its
// deadline, without relying on the scheduler jitter seen on CI runners.
test('stream timeouts preserve the selected deadline when the wall clock lags', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const response = () => new Response(new ReadableStream<Uint8Array>(), {
    headers: { 'content-type': 'text/event-stream' },
  });
  const signal = new AbortController().signal;

  const stallDiagnostic = new HostedAgentRequestDiagnostic('fixture-stall', 1);
  const stall = modelStream(response(), signal, stallDiagnostic, { idleTimeoutMs: 200, stallTimeoutMs: 70 });
  t.mock.timers.tick(70);
  assert.equal(await stall, 'stalled');
  assert.match(JSON.stringify(stallDiagnostic.snapshot().causes), /stalled.*without output/);

  const idleDiagnostic = new HostedAgentRequestDiagnostic('fixture-idle', 1);
  const idle = modelStream(response(), signal, idleDiagnostic, { idleTimeoutMs: 50, stallTimeoutMs: 70 });
  t.mock.timers.tick(50);
  assert.equal(await idle, 'stalled');
  assert.match(JSON.stringify(idleDiagnostic.snapshot().causes), /timed out.*without data/);
});

test('broker ignores trailing ERR_STREAM_PREMATURE_CLOSE when client closes right after [DONE]', async (t) => {
  const http = await import('node:http');
  const measured: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => measured.push(event));

  // Force the exact race: once `response.end()` is called (`writableEnded === true`),
  // destroy the server-side socket before `finish` fires so `pipeline` rejects with
  // `ERR_STREAM_PREMATURE_CLOSE` while `signal.aborted` stays false.
  const originalEnd = http.ServerResponse.prototype.end;
  t.mock.method(http.ServerResponse.prototype, 'end', function (this: InstanceType<typeof http.ServerResponse>, ...args: unknown[]) {
    const result = originalEnd.apply(this, args as Parameters<typeof originalEnd>);
    if (String(this.getHeader('content-type') ?? '').includes('text/event-stream')) {
      this.destroy();
    }
    return result;
  });

  const wire = 'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => new Response(wire, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'done-premature-close' },
    }),
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('done-close')!;
  broker.beginTurn('done-close', '00000000-0000-4000-8000-000000000031');

  await new Promise<void>((resolve) => {
    const req = http.request(`${runtime.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    }, (res) => {
      res.resume();
      res.once('close', () => resolve());
      res.once('error', () => resolve());
    });
    req.once('error', () => resolve());
    req.end(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }));
  });
  await new Promise((resolve) => setImmediate(resolve));

  const diagnostic = broker.diagnostic('done-close')!;
  assert.equal(diagnostic.http_status, 200);
  assert.match(diagnostic.message, /"stream_ended":true/);
  assert.match(diagnostic.message, /"done":true/);
  assert.equal(diagnostic.causes, undefined, 'completed stream must not record a premature-close failure cause');
  assert.deepEqual(
    measured.filter((event) => event.event === 'application_error'),
    [],
    'completed stream must not emit application_error on trailing premature close',
  );
});

test('broker retries short-delay HTTP 429 rate limits, normalizes non-413 agent_context_too_large to 413, and does not misclassify Pi synthetic tool-result media as unread user attachments', async (t) => {
  let calls = 0;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    fetch: async () => {
      calls++;
      if (calls === 1) {
        return Response.json(
          { error: { code: 'agent_rate_limited', message: 'Slow down' } },
          { status: 429, headers: { 'retry-after': '0' } },
        );
      }
      if (calls === 2) {
        return new Response('data: {"choices":[{"delta":{"content":"recovered-429"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (calls === 3) {
        return Response.json(
          { error: { code: 'agent_context_too_large', message: 'Prompt exceeds context limit.' } },
          { status: 400 },
        );
      }
      return Response.json(
        { error: { code: 'agent_context_too_large', message: 'Too large.' } },
        { status: 413 },
      );
    },
    upstreamUrl: 'https://gateway.invalid',
    clientVersion: () => 'fixture',
  });
  await broker.start();
  t.after(() => broker.close());
  const runtime = broker.runtime('pi-broker-hardening')!;
  broker.beginTurn('pi-broker-hardening', '00000000-0000-4000-8000-000000000041');

  // 1. Short-delay 429 retries automatically and succeeds.
  const r1 = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /recovered-429/);

  // 2. Non-413 `agent_context_too_large` normalizes to 413 so Pi triggers overflow compaction.
  broker.beginTurn('pi-broker-hardening', '00000000-0000-4000-8000-000000000042');
  const r2 = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'huge text' }], stream: true }),
  });
  assert.equal(r2.status, 413);

  // 3. Pi synthetic tool-result image user message hitting 413 stays 413 (not terminal 422 attachment refusal).
  broker.beginTurn('pi-broker-hardening', '00000000-0000-4000-8000-000000000043');
  const r3 = await fetch(`${runtime.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${runtime.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'user', content: 'Read project PDF' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.pdf"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_1', content: 'Read PDF file: a.pdf' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            { type: 'image_url', image_url: { url: 'data:application/pdf;base64,JVBERi0xLjQ=' } },
          ],
        },
      ],
      stream: true,
    }),
  });
  assert.equal(r3.status, 413, 'disk-backed tool-result media must stay 413 so Pi can compact and recover');
});
