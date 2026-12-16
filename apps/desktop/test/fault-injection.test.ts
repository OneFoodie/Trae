import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenAiCompatibleProvider } from '@loom/gateway';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-fault-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('F-22 故障注入：HTTP 503 自动重试后恢复', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"恢复成功"}}]}\n\ndata: [DONE]\n\n';
  let calls = 0;
  const flakyFetch = (async () => {
    calls++;
    if (calls === 1) return new Response('service unavailable', { status: 503 });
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
  const request: ModelRequest = {
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }],
  };
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer(request)) events.push(event);
  assert.equal(calls, 2);
  assert.ok(events.some((event) => event.type === 'text' && event.delta === '恢复成功'));
});

test('F-22 故障注入：SSE 断线重连按 Last-Event-ID 只补发缺失事件且序号不重复', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const provider: ModelProvider = {
      name: 'sse-test',
      async *infer(): AsyncIterable<ModelStreamEvent> {
        yield { type: 'text', delta: '你好' };
        yield { type: 'text', delta: '世界' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider,
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    try {
      const taskRes = await fetch(`${handle.url}/api/task`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: '流式测试', wait: true }),
      });
      assert.equal(taskRes.status, 200);
      const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ seq: number; type: string }>;
      };
      const lastSeq = state.events.at(-1)?.seq ?? 0;
      const since = Math.max(0, lastSeq - 2);
      const controller = new AbortController();
      const sseRes = await fetch(`${handle.url}/api/events`, {
        headers: { 'last-event-id': String(since) },
        signal: controller.signal,
      });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const deadline = Date.now() + 3000;
      while (!buffer.includes('"turn.finished"') && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      controller.abort();
      await reader.cancel().catch(() => undefined);
      const events = buffer
        .split('\n\n')
        .map((frame) => frame.trim())
        .filter((frame) => frame.includes('data: '))
        .map((frame) => {
          const line = frame.split('\n').find((item) => item.startsWith('data: '))!;
          return JSON.parse(line.slice('data: '.length)) as { seq: number; type: string };
        });
      assert.ok(events.length > 0, '应补发 Last-Event-ID 之后的事件');
      for (const event of events) assert.ok(event.seq > since, `不应重放已收到的事件 seq=${event.seq}`);
      const seqs = events.map((event) => event.seq);
      assert.equal(new Set(seqs).size, seqs.length, '补发事件序号不应重复');
      assert.ok(events.some((event) => event.type === 'turn.finished'));
    } finally {
      await handle.close();
    }
  });
});

test('F-22 故障注入：审批等待中停止任务立即中断并收敛为 aborted', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const provider: ModelProvider = {
      name: 'approval-fault',
      async *infer(): AsyncIterable<ModelStreamEvent> {
        yield { type: 'tool_use', call: { callId: 'ap1', tool: 'run_command', input: { command: 'whoami' } } };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider,
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (url: string, body: unknown = {}) => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    try {
      const launched = await post('/api/task', { prompt: '执行需要审批的命令' });
      assert.equal(launched.status, 202);
      let awaiting = false;
      for (let i = 0; i < 100; i++) {
        const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          events: Array<{ type: string }>;
          state: string;
        };
        if (state.events.some((event) => event.type === 'approval.request')) {
          awaiting = true;
          break;
        }
        await sleep(20);
      }
      assert.equal(awaiting, true, '任务应进入审批等待');

      const stopStartedAt = Date.now();
      const stopped = await post('/api/stop', {});
      assert.equal(stopped.status, 200);
      let idle = false;
      for (let i = 0; i < 150; i++) {
        const state = (await (await fetch(`${handle.url}/api/state`)).json()) as { busy: boolean };
        if (!state.busy) {
          idle = true;
          break;
        }
        await sleep(20);
      }
      assert.equal(idle, true, '审批等待中停止后任务应快速结束');
      assert.ok(Date.now() - stopStartedAt < 3000, '停止审批等待不应长时间挂起');
      const finalState = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, any> }>;
      };
      const lastTurn = finalState.events.filter((event) => event.type === 'turn.finished').at(-1);
      assert.ok(lastTurn);
      assert.equal(lastTurn!.data.outcome, 'aborted');
    } finally {
      await handle.close();
    }
  });
});

test('SSE /api/events 定期发送心跳注释帧', async () => {
  const previous = process.env.LOOM_SSE_HEARTBEAT_MS;
  process.env.LOOM_SSE_HEARTBEAT_MS = '50';
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: {
        name: 'sse-heartbeat',
        async *infer(): AsyncIterable<ModelStreamEvent> {
          yield { type: 'text', delta: 'ok' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
        },
      },
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    try {
      const controller = new AbortController();
      const res = await fetch(`${handle.url}/api/events?sinceSeq=999999`, { signal: controller.signal });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const deadline = Date.now() + 2000;
      while (!buffer.includes(': ping') && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      controller.abort();
      await reader.cancel().catch(() => undefined);
      assert.match(buffer, /: connected/);
      assert.match(buffer, /: ping/);
    } finally {
      await handle.close();
    }
  });
  if (previous === undefined) delete process.env.LOOM_SSE_HEARTBEAT_MS;
  else process.env.LOOM_SSE_HEARTBEAT_MS = previous;
});
