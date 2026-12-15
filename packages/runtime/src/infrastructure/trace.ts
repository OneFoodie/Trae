import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import type { TraceMeta, TraceRecorder } from '../domain/ports.ts';

export type TraceSpanName = 'session' | 'task' | 'turn' | 'tool';
export type TraceSpanStatus = 'OK' | 'ERROR' | 'UNSET';

/**
 * 对齐 OpenTelemetry span 模型的轻量 trace 记录（设计 10.1）。
 * 使用十六进制 traceId/spanId 与 Unix 纳秒时间戳，可直接写入 JSONL 或转换给 OTel Collector。
 */
export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: TraceSpanName;
  kind: 'internal';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: { code: TraceSpanStatus; message?: string };
  attributes: Record<string, string | number | boolean>;
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function nanos(ts: number): string {
  return `${BigInt(Math.max(0, Math.floor(ts))) * 1_000_000n}`;
}

function makeSpan(
  traceId: string,
  name: TraceSpanName,
  parentSpanId: string | undefined,
  startMs: number,
  endMs: number,
  attributes: TraceSpan['attributes'],
  status: TraceSpan['status'] = { code: 'OK' },
): TraceSpan {
  const end = Math.max(startMs, endMs);
  return {
    traceId,
    spanId: randomHex(8),
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind: 'internal',
    startTimeUnixNano: nanos(startMs),
    endTimeUnixNano: nanos(end),
    durationMs: end - startMs,
    status,
    attributes,
  };
}

/** 从事件流生成 session → task → turn → tool 四层 span。 */
export function buildTraceSpans(events: readonly AnyLoomEvent[], meta: TraceMeta): TraceSpan[] {
  if (events.length === 0) return [];
  const ordered = [...events].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.ts - b.ts);
  const traceId = meta.traceId ?? randomHex(16);
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const spans: TraceSpan[] = [];

  const sessionId = makeSpan(traceId, 'session', undefined, first.ts, last.ts, {
    'session.id': meta.sessionId,
    'gen_ai.request.model': meta.model,
    'os.type': meta.platform ?? process.platform,
    ...(meta.sandboxTier ? { 'loom.sandbox.tier': meta.sandboxTier } : {}),
    ...(meta.mode ? { 'loom.mode': meta.mode } : {}),
  });
  spans.push(sessionId);

  // 按 user.message → turn.finished 切分 turn；缺失边界时收敛到首尾事件。
  interface TurnSlice {
    startTs: number;
    endTs: number;
    events: AnyLoomEvent[];
  }
  const turns: TurnSlice[] = [];
  let current: TurnSlice | undefined;
  for (const event of ordered) {
    if (event.type === 'user.message') {
      if (current) turns.push(current);
      current = { startTs: event.ts, endTs: event.ts, events: [event] };
      continue;
    }
    if (!current) current = { startTs: event.ts, endTs: event.ts, events: [] };
    current.events.push(event);
    current.endTs = event.ts;
    if (event.type === 'turn.finished') {
      turns.push(current);
      current = undefined;
    }
  }
  if (current) turns.push(current);
  if (turns.length === 0) {
    turns.push({ startTs: first.ts, endTs: last.ts, events: ordered });
  }

  const taskStart = turns[0]!.startTs;
  const taskEnd = turns[turns.length - 1]!.endTs;
  let totalInput = 0;
  let totalOutput = 0;
  let lastOutcome = 'completed';
  let errorMessage: string | undefined;
  for (const event of ordered) {
    if (event.type === 'turn.finished') {
      const data = event.data as { outcome?: string; usage?: { inputTokens?: number; outputTokens?: number } };
      lastOutcome = data.outcome ?? lastOutcome;
      totalInput += data.usage?.inputTokens ?? 0;
      totalOutput += data.usage?.outputTokens ?? 0;
    } else if (event.type === 'error') {
      errorMessage = String((event.data as { message?: string }).message ?? 'runtime error');
    }
  }
  const taskFailed = lastOutcome === 'error' || lastOutcome === 'stalled';
  const taskSpan = makeSpan(
    traceId,
    'task',
    sessionId.spanId,
    taskStart,
    taskEnd,
    {
      'session.id': meta.sessionId,
      'loom.outcome': lastOutcome,
      'gen_ai.usage.input_tokens': totalInput,
      'gen_ai.usage.output_tokens': totalOutput,
      'loom.turn.count': turns.length,
    },
    taskFailed ? { code: 'ERROR', ...(errorMessage ? { message: errorMessage } : {}) } : { code: 'OK' },
  );
  spans.push(taskSpan);

  turns.forEach((turn, turnIndex) => {
    let outcome = 'completed';
    let input = 0;
    let output = 0;
    let toolCalls = 0;
    let approvals = 0;
    let compactions = 0;
    for (const event of turn.events) {
      if (event.type === 'turn.finished') {
        const data = event.data as { outcome?: string; usage?: { inputTokens?: number; outputTokens?: number } };
        outcome = data.outcome ?? outcome;
        input = data.usage?.inputTokens ?? 0;
        output = data.usage?.outputTokens ?? 0;
      } else if (event.type === 'tool.call') toolCalls++;
      else if (event.type === 'approval.request') approvals++;
      else if (event.type === 'budget.update' && (event.data as { compacted?: boolean }).compacted) compactions++;
    }
    const turnSpan = makeSpan(traceId, 'turn', taskSpan.spanId, turn.startTs, turn.endTs, {
      'loom.turn.index': turnIndex,
      'loom.outcome': outcome,
      'gen_ai.usage.input_tokens': input,
      'gen_ai.usage.output_tokens': output,
      'loom.tool.call_count': toolCalls,
      'loom.approval.count': approvals,
      'loom.compaction.count': compactions,
    });
    spans.push(turnSpan);

    const calls = new Map<string, { startTs: number; tool: string; risk?: string }>();
    const results = new Map<string, { endTs: number; ok: boolean; summary: string }>();
    for (const event of turn.events) {
      if (event.type === 'tool.call') {
        const data = event.data as { callId: string; tool: string; risk?: string };
        calls.set(data.callId, { startTs: event.ts, tool: data.tool, ...(data.risk ? { risk: data.risk } : {}) });
      } else if (event.type === 'tool.result') {
        const data = event.data as { callId: string; ok: boolean; summary: string };
        results.set(data.callId, { endTs: event.ts, ok: data.ok, summary: data.summary });
      }
    }
    for (const [callId, call] of calls) {
      const result = results.get(callId);
      const endTs = result?.endTs ?? turn.endTs;
      spans.push(
        makeSpan(traceId, 'tool', turnSpan.spanId, call.startTs, endTs, {
          'loom.tool.name': call.tool,
          'loom.tool.call_id': callId,
          ...(call.risk ? { 'loom.policy.risk': call.risk } : {}),
          ...(result ? { 'loom.tool.ok': result.ok, 'loom.tool.summary': result.summary.slice(0, 200) } : {}),
        }),
      );
    }
  });

  return spans;
}

/** 追加写入 JSONL trace 文件（每行一个 span）。 */
export function appendTraceSpans(filePath: string, spans: readonly TraceSpan[]): void {
  if (spans.length === 0) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${spans.map((span) => JSON.stringify(span)).join('\n')}\n`, 'utf8');
}

/** 将领域端口 TraceRecorder 适配到 JSONL trace 文件。 */
export function createTraceRecorder(filePath: string): TraceRecorder {
  return {
    record(events, meta) {
      appendTraceSpans(filePath, buildTraceSpans(events, meta));
    },
  };
}
