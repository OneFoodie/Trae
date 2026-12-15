import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { handleOpenAiChunk, OpenAiCompatibleProvider } from '../src/infrastructure/openai.ts';

const request: ModelRequest = {
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ],
  tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }],
};

test('handleOpenAiChunk 解析思考、正文与 usage', () => {
  const acc = new Map<number, { id: string; name: string; arguments: string }>();
  const parsed = handleOpenAiChunk(
    JSON.stringify({
      choices: [{ delta: { reasoning_content: '想', content: '答' }, finish_reason: null }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }),
    acc,
  );
  assert.deepEqual(parsed.events, [
    { type: 'thinking', delta: '想' },
    { type: 'text', delta: '答' },
  ]);
  assert.deepEqual(parsed.usage, { inputTokens: 3, outputTokens: 2 });
});

test('OpenAI 兼容 Provider 解析 SSE 流并组装工具调用', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.ts\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  let capturedBody: Record<string, unknown> | undefined;
  const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;

  const provider = new OpenAiCompatibleProvider({
    apiKey: 'test-key',
    model: 'test-model',
    fetchImpl: fakeFetch,
  });
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer(request)) events.push(event);

  assert.equal(capturedBody?.model, 'test-model');
  assert.equal(capturedBody?.stream, true);
  assert.equal((capturedBody?.messages as unknown[]).length, 2);
  assert.deepEqual(events, [
    { type: 'thinking', delta: '思考' },
    { type: 'text', delta: '你好' },
    { type: 'tool_use', call: { callId: 'c1', tool: 'read_file', input: { path: 'src/a.ts' } } },
    { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 12, outputTokens: 4 } },
  ]);
});

test('模型请求瞬时网络失败自动重试，耗尽后展开 fetch failed 底层原因', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  let calls = 0;
  const flakyFetch = (async () => {
    calls++;
    if (calls === 1) {
      const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
      throw new TypeError('fetch failed', { cause });
    }
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'deepseek-flash',
    fetchImpl: flakyFetch,
    retryDelayMs: 1,
  });
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer(request)) events.push(event);
  assert.equal(calls, 2);
  assert.ok(events.some((event) => event.type === 'text' && event.delta === 'ok'));

  let failCalls = 0;
  const failingFetch = (async () => {
    failCalls++;
    const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    throw new TypeError('fetch failed', { cause });
  }) as unknown as typeof fetch;
  const failing = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'deepseek-flash',
    fetchImpl: failingFetch,
    maxRetries: 1,
    retryDelayMs: 1,
  });
  await assert.rejects(
    async () => {
      for await (const _event of failing.infer(request)) void _event;
    },
    (err: unknown) =>
      err instanceof Error &&
      /网络请求失败/.test(err.message) &&
      /UND_ERR_CONNECT_TIMEOUT/.test(err.message),
  );
  assert.equal(failCalls, 2);
});

test('非 2xx 响应抛出可诊断错误', async () => {
  const fakeFetch = (async () => new Response('bad gateway', { status: 502 })) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'm',
    fetchImpl: fakeFetch,
  });
  await assert.rejects(
    async () => {
      for await (const _event of provider.infer(request)) void _event;
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 502/);
      assert.doesNotMatch(err.message, /bad gateway/);
      return true;
    },
  );
});
