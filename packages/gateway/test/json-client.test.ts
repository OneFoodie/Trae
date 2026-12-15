import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiJsonClient } from '../src/infrastructure/json-client.ts';

test('OpenAiJsonClient 以 JSON 模式调用并解析 content 与 usage', async () => {
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> | undefined;
  let capturedAuth = '';
  const fakeFetch = (async (url: unknown, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = init?.headers as Record<string, string> | undefined;
    capturedAuth = headers?.authorization ?? '';
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"goal":"测试"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const client = new OpenAiJsonClient({
    apiKey: 'test-key',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1/',
    fetchImpl: fakeFetch,
  });
  const result = await client.complete({
    messages: [
      { role: 'system', content: '只输出 json' },
      { role: 'user', content: 'hi' },
    ],
    maxTokens: 256,
  });
  assert.equal(capturedUrl, 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(capturedAuth, 'Bearer test-key');
  assert.equal(capturedBody?.model, 'deepseek-chat');
  assert.equal(capturedBody?.stream, false);
  assert.deepEqual(capturedBody?.response_format, { type: 'json_object' });
  assert.equal(capturedBody?.max_tokens, 256);
  assert.equal(result.text, '{"goal":"测试"}');
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5 });
});

test('OpenAiJsonClient 非 2xx 抛错且不携带响应正文', async () => {
  const fakeFetch = (async () => new Response('secret-provider-detail', { status: 401 })) as unknown as typeof fetch;
  const client = new OpenAiJsonClient({ apiKey: 'k', model: 'm', fetchImpl: fakeFetch });
  await assert.rejects(
    () => client.complete({ messages: [{ role: 'user', content: 'x' }] }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 401/);
      assert.doesNotMatch(err.message, /secret-provider-detail/);
      return true;
    },
  );
});
