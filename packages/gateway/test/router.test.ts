import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { MockModelProvider } from '../src/infrastructure/mock.ts';
import { ModelRouter } from '../src/application/router.ts';

const request: ModelRequest = { messages: [{ role: 'user', content: 'hi' }], tools: [] };

function failingProvider(message: string, emitBeforeFail = false): ModelProvider & { calls: number } {
  let calls = 0;
  return {
    name: 'failing',
    get calls() {
      return calls;
    },
    async *infer(): AsyncIterable<ModelStreamEvent> {
      calls++;
      if (emitBeforeFail) yield { type: 'text', delta: 'partial' };
      throw new Error(message);
    },
  };
}

async function collect(provider: ModelProvider): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer(request)) events.push(event);
  return events;
}

test('ModelRouter：主路由成功时不触发降级', async () => {
  let fallbackCalls = 0;
  const fallback: ModelProvider & { calls: number } = {
    name: 'fallback',
    get calls() {
      return fallbackCalls;
    },
    async *infer() {
      fallbackCalls++;
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
  const router = new ModelRouter({
    routes: [
      { name: 'primary', provider: new MockModelProvider([{ text: 'primary-ok' }]) },
      { name: 'fallback', provider: fallback },
    ],
    retryDelayMs: 1,
  });
  const events = await collect(router);
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'primary-ok'));
  assert.equal(fallback.calls, 0);
});

test('ModelRouter：未输出前失败按上限重试后降级到备用路由', async () => {
  const primary = failingProvider('temporary outage');
  const retries: number[] = [];
  const fallbacks: Array<{ from: string; to: string }> = [];
  const router = new ModelRouter({
    routes: [
      { name: 'primary', provider: primary },
      { name: 'fallback', provider: new MockModelProvider([{ text: 'fallback-ok' }]) },
    ],
    maxRetries: 1,
    retryDelayMs: 1,
    onRetry: (info) => retries.push(info.attempt),
    onFallback: (info) => fallbacks.push({ from: info.from, to: info.to }),
  });
  const events = await collect(router);
  assert.equal(primary.calls, 2);
  assert.deepEqual(retries, [1]);
  assert.deepEqual(fallbacks, [{ from: 'primary', to: 'fallback' }]);
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'fallback-ok'));
});

test('ModelRouter：已产生流式输出后失败不降级，避免重复内容', async () => {
  let fallbackCalls = 0;
  const fallback: ModelProvider = {
    name: 'fallback',
    async *infer() {
      fallbackCalls++;
      yield { type: 'text', delta: 'should-not-be-used' };
    },
  };
  const router = new ModelRouter({
    routes: [
      { name: 'primary', provider: failingProvider('mid-stream error', true) },
      { name: 'fallback', provider: fallback },
    ],
    maxRetries: 2,
    retryDelayMs: 1,
  });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const event of router.infer(request)) {
      if (event.type === 'text') received.push(event.delta);
    }
  }, /mid-stream error/);
  assert.deepEqual(received, ['partial']);
  assert.equal(fallbackCalls, 0);
});

test('ModelRouter：4xx 非限流错误不重试直接降级', async () => {
  const primary = failingProvider('HTTP 401 unauthorized');
  const router = new ModelRouter({
    routes: [
      { name: 'primary', provider: primary },
      { name: 'fallback', provider: new MockModelProvider([{ text: 'ok' }]) },
    ],
    maxRetries: 2,
    retryDelayMs: 1,
  });
  const events = await collect(router);
  assert.equal(primary.calls, 1);
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'ok'));
});
