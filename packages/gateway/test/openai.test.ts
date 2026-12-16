import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRequestError, type ModelRequest, type ModelStreamEvent } from '@loom/protocol';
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

test('OpenAI 兼容 Provider：用户图片映射为 image_url 多模态内容块', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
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
    apiKey: 'k',
    model: 'deepseek-flash',
    fetchImpl: fakeFetch,
  });
  for await (const _event of provider.infer({
    messages: [
      {
        role: 'user',
        content: '看这张图',
        images: [{ mimeType: 'image/png', dataBase64: 'QUJD' }],
      },
    ],
    tools: [],
  })) {
    void _event;
  }
  const messages = capturedBody?.messages as Array<Record<string, unknown>>;
  assert.equal(messages[0]?.role, 'user');
  assert.deepEqual(messages[0]?.content, [
    { type: 'text', text: '看这张图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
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

test('非 2xx 响应：5xx 按默认次数重试后抛出可诊断错误，4xx 不重试', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return new Response('bad gateway', { status: 502 });
  }) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'm',
    fetchImpl: fakeFetch,
    retryDelayMs: 1,
  });
  await assert.rejects(
    async () => {
      for await (const _event of provider.infer(request)) void _event;
    },
    (err: unknown) => {
      assert.ok(err instanceof ModelRequestError);
      assert.equal(err.kind, 'server');
      assert.equal(err.code, 'MODEL_SERVER_ERROR');
      assert.match(err.message, /HTTP 502/);
      assert.doesNotMatch(err.message, /bad gateway/);
      return true;
    },
  );
  assert.equal(calls, 3);

  let unauthorizedCalls = 0;
  const unauthorizedFetch = (async () => {
    unauthorizedCalls++;
    return new Response('unauthorized', { status: 401 });
  }) as unknown as typeof fetch;
  const unauthorized = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'm',
    fetchImpl: unauthorizedFetch,
    retryDelayMs: 1,
  });
  await assert.rejects(async () => {
    for await (const _event of unauthorized.infer(request)) void _event;
  });
  assert.equal(unauthorizedCalls, 1);
});

test('错误分类：鉴权 401 不重试、400 参数错误、内容策略识别为对应分类', async () => {
  const run = async (status: number, body: string) => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    const provider = new OpenAiCompatibleProvider({
      apiKey: 'k',
      model: 'm',
      fetchImpl: fakeFetch,
      retryDelayMs: 1,
    });
    try {
      for await (const _event of provider.infer(request)) void _event;
      assert.fail('应抛出错误');
    } catch (err) {
      assert.ok(err instanceof ModelRequestError);
      return { error: err, calls };
    }
  };

  const unauthorized = await run(401, 'unauthorized');
  assert.equal(unauthorized.calls, 1);
  assert.equal(unauthorized.error.kind, 'auth');
  assert.equal(unauthorized.error.code, 'MODEL_AUTH_ERROR');
  assert.equal(unauthorized.error.retryable, false);

  const badRequest = await run(400, 'invalid parameter');
  assert.equal(badRequest.calls, 1);
  assert.equal(badRequest.error.kind, 'bad_request');
  assert.equal(badRequest.error.code, 'MODEL_BAD_REQUEST');

  const policy = await run(400, 'content policy violation: unsafe content');
  assert.equal(policy.calls, 1);
  assert.equal(policy.error.kind, 'content_policy');
  assert.equal(policy.error.code, 'MODEL_CONTENT_POLICY');
});

test('HTTP 429 按 Retry-After 重试后恢复', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
  let calls = 0;
  const rateLimitedFetch = (async () => {
    calls++;
    if (calls === 1) {
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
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
    fetchImpl: rateLimitedFetch,
    retryDelayMs: 1,
  });
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer(request)) events.push(event);
  assert.equal(calls, 2);
  assert.ok(events.some((event) => event.type === 'text' && event.delta === 'ok'));
});

test('A-15 历史助手消息回传 reasoning_content 与 tool_calls', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"继续"}}]}\n\ndata: [DONE]\n\n';
  let captured: { messages?: Array<Record<string, unknown>> } = {};
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured = JSON.parse(String(init?.body ?? '{}')) as typeof captured;
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider({
    apiKey: 'k',
    model: 'deepseek-flash',
    fetchImpl,
  });
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer({
    messages: [
      { role: 'user', content: '开始' },
      {
        role: 'assistant',
        content: '',
        reasoning: '先读文件再回答',
        toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'a.ts' } }],
      },
      { role: 'tool', toolCallId: 'c1', name: 'read_file', content: '{"ok":true}' },
    ],
    tools: [],
  })) {
    events.push(event);
  }
  const assistant = captured.messages?.[1];
  assert.equal(assistant?.role, 'assistant');
  assert.equal(assistant?.content, null);
  assert.equal(assistant?.reasoning_content, '先读文件再回答');
  const toolCalls = assistant?.tool_calls as Array<{ id: string }> | undefined;
  assert.equal(toolCalls?.[0]?.id, 'c1');
  assert.ok(events.some((event) => event.type === 'text' && event.delta === '继续'));
});
