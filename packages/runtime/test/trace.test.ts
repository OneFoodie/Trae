import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import { appendTraceSpans, buildTraceSpans } from '../src/infrastructure/trace.ts';

function event(seq: number, ts: number, type: string, data: Record<string, unknown>): AnyLoomEvent {
  return { seq, sessionId: 's-1', type, data, ts } as AnyLoomEvent;
}

test('buildTraceSpans：生成 session→task→turn→tool 四层 span 并携带标签', () => {
  const events: AnyLoomEvent[] = [
    event(1, 1000, 'user.message', { text: '修复登录' }),
    event(2, 1100, 'tool.call', { callId: 't1', tool: 'grep', input: {}, risk: 'allow' }),
    event(3, 1300, 'tool.result', { callId: 't1', ok: true, summary: '3 处命中' }),
    event(4, 1400, 'approval.request', { callId: 't2', command: 'rm -rf x', reason: '危险命令' }),
    event(5, 1500, 'tool.call', { callId: 't2', tool: 'run_command', input: {}, risk: 'ask' }),
    event(6, 1700, 'tool.result', { callId: 't2', ok: false, summary: '审批被拒绝' }),
    event(7, 1800, 'turn.finished', { usage: { inputTokens: 10, outputTokens: 5 }, durationMs: 800, outcome: 'completed' }),
  ];
  const spans = buildTraceSpans(events, {
    sessionId: 's-1',
    model: 'deepseek-chat',
    platform: 'win32',
    sandboxTier: 'A',
    mode: 'interactive',
  });
  const session = spans.find((span) => span.name === 'session')!;
  const task = spans.find((span) => span.name === 'task')!;
  const turns = spans.filter((span) => span.name === 'turn');
  const tools = spans.filter((span) => span.name === 'tool');
  assert.equal(session.parentSpanId, undefined);
  assert.equal(task.parentSpanId, session.spanId);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.parentSpanId, task.spanId);
  assert.equal(tools.length, 2);
  assert.ok(tools.every((span) => span.parentSpanId === turns[0]!.spanId));
  assert.equal(session.traceId, task.traceId);
  assert.equal(task.attributes['gen_ai.request.model'], undefined);
  assert.equal(session.attributes['gen_ai.request.model'], 'deepseek-chat');
  assert.equal(session.attributes['os.type'], 'win32');
  assert.equal(session.attributes['loom.sandbox.tier'], 'A');
  assert.equal(task.attributes['gen_ai.usage.input_tokens'], 10);
  assert.equal(task.status.code, 'OK');
  assert.equal(turns[0]!.attributes['loom.tool.call_count'], 2);
  assert.equal(turns[0]!.attributes['loom.approval.count'], 1);
  const rejected = tools.find((span) => span.attributes['loom.tool.call_id'] === 't2')!;
  assert.equal(rejected.attributes['loom.tool.ok'], false);
  assert.equal(rejected.attributes['loom.policy.risk'], 'ask');
  assert.equal(turns[0]!.durationMs, 800);
  assert.equal(session.startTimeUnixNano, '1000000000');
});

test('buildTraceSpans：错误结局标记 ERROR，appendTraceSpans 写入 JSONL', async () => {
  const events: AnyLoomEvent[] = [
    event(1, 2000, 'user.message', { text: '任务' }),
    event(2, 2100, 'error', { code: 'RUNTIME_ERROR', message: 'boom', retryable: false }),
    event(3, 2200, 'turn.finished', { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 200, outcome: 'error' }),
  ];
  const spans = buildTraceSpans(events, { sessionId: 's-1', model: 'mock' });
  const task = spans.find((span) => span.name === 'task')!;
  assert.equal(task.status.code, 'ERROR');
  assert.match(task.status.message ?? '', /boom/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-trace-'));
  try {
    const file = path.join(dir, 'nested', 'trace.jsonl');
    appendTraceSpans(file, spans);
    const lines = (await fs.readFile(file, 'utf8')).trim().split('\n');
    assert.equal(lines.length, spans.length);
    const parsed = lines.map((line) => JSON.parse(line) as { traceId: string; name: string });
    assert.ok(parsed.every((span) => span.traceId === spans[0]!.traceId));
    assert.deepEqual(
      parsed.map((span) => span.name),
      spans.map((span) => span.name),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
