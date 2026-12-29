import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ContextEngine } from '@loom/context';
import { MockModelProvider } from '@loom/gateway';
import type { ModelProvider } from '@loom/protocol';
import { AgentRuntime } from '@loom/runtime';
import { AProcessSandbox } from '@loom/sandbox';
import type {
  EvalCase,
  EvalCaseResult,
  EvalCheck,
  EvalMetrics,
  EvalSuiteResult,
  EvalSuiteSummary,
  RunCaseOptions,
  RunSuiteOptions,
  TraceReplayResult,
} from '../domain/eval.ts';
import { evaluateTraceReplay } from '../domain/eval.ts';

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** 在隔离临时工作区运行单个评测用例并执行客观检查。 */
export async function runCase(caseDef: EvalCase, opts: RunCaseOptions = {}): Promise<EvalCaseResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `loom-eval-${caseDef.id}-`));
  try {
    for (const [rel, content] of Object.entries(caseDef.initialFiles)) {
      const abs = path.join(root, ...rel.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
    }
    const provider: ModelProvider =
      opts.providerFactory?.(caseDef) ??
      new MockModelProvider(caseDef.mockScript ?? [{ text: '（用例未提供脚本）', stopReason: 'end_turn' }]);
    const needsCustomContext =
      opts.contextStrategy !== undefined || opts.contextLimitTokens !== undefined;
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      sessionId: `eval-${caseDef.id}`,
      maxSteps: opts.maxSteps ?? 12,
      ...(needsCustomContext
        ? {
            context: new ContextEngine({
              ...(opts.contextLimitTokens !== undefined
                ? { limitTokens: opts.contextLimitTokens }
                : {}),
              ...(opts.contextStrategy
                ? { policy: { strategy: opts.contextStrategy } }
                : {}),
            }),
          }
        : {}),
      ...(opts.retrieval !== undefined ? { retrieval: opts.retrieval } : {}),
      // 用例声明验证门诊断命令时，评测环境自动放行审批（仅作用于该用例 runtime）。
      ...(caseDef.verifyPolicy
        ? {
            verifyPolicy: caseDef.verifyPolicy,
            approval: async () => ({ approved: true }),
          }
        : {}),
      ...(opts.promptVersion ? { promptVersion: opts.promptVersion } : {}),
    });
    const startedAt = Date.now();
    let outcome = 'error';
    let usage = { inputTokens: 0, outputTokens: 0 };
    try {
      const result = await runtime.runTask(caseDef.prompt);
      outcome = result.outcome;
      usage = result.usage;
    } catch {
      outcome = 'error';
    }
    const durationMs = Date.now() - startedAt;
    const events = runtime.events;
    const toolCalls = events.filter((e) => e.type === 'tool.call').length;
    const edits = events.filter((e) => e.type === 'edit.proposed').length;

    const checks: EvalCheck[] = [];
    const verify = caseDef.verify;
    for (const [rel, substrings] of Object.entries(verify.fileContains ?? {})) {
      const abs = path.join(root, ...rel.split('/'));
      let content: string | null = null;
      try {
        content = normalize(await fs.readFile(abs, 'utf8'));
      } catch {
        content = null;
      }
      for (const expected of substrings) {
        const passed = content !== null && content.includes(expected);
        checks.push({
          name: `fileContains:${rel}:${expected}`,
          passed,
          detail: content === null ? '文件不存在' : passed ? '命中' : '未命中期望文本',
        });
      }
    }
    for (const [rel, substrings] of Object.entries(verify.fileNotContains ?? {})) {
      const abs = path.join(root, ...rel.split('/'));
      let content = '';
      try {
        content = normalize(await fs.readFile(abs, 'utf8'));
      } catch {
        content = '';
      }
      for (const forbidden of substrings) {
        checks.push({
          name: `fileNotContains:${rel}:${forbidden}`,
          passed: !content.includes(forbidden),
          detail: content.includes(forbidden) ? '仍包含禁止文本' : '已清除',
        });
      }
    }
    for (const rel of verify.unchangedFiles ?? []) {
      const abs = path.join(root, ...rel.split('/'));
      let content: string | null = null;
      try {
        content = normalize(await fs.readFile(abs, 'utf8'));
      } catch {
        content = null;
      }
      const expected = normalize(caseDef.initialFiles[rel] ?? '');
      const passed = content !== null && content === expected;
      checks.push({
        name: `unchanged:${rel}`,
        passed,
        detail: passed ? '文件未改动' : '文件发生变化或缺失',
      });
    }
    if (verify.expectNoEdits) {
      checks.push({
        name: 'expectNoEdits',
        passed: edits === 0,
        detail: edits === 0 ? '无编辑产生' : `产生了 ${edits} 次编辑`,
      });
    }
    if (verify.command) {
      const sandbox = new AProcessSandbox(root);
      const res = await sandbox.exec(verify.command.command, { timeoutMs: 15_000 });
      const expectedCode = verify.command.expectExitCode ?? 0;
      checks.push({
        name: `command:${verify.command.command.slice(0, 60)}`,
        passed: res.exitCode === expectedCode,
        detail: `exit=${res.exitCode ?? 'null'} (expected ${expectedCode})`,
      });
    }
    if (verify.events) {
      const counts = new Map<string, number>();
      for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
      for (const expected of verify.events.include ?? []) {
        const count = counts.get(expected) ?? 0;
        checks.push({
          name: `event:${expected}`,
          passed: count > 0,
          detail: count > 0 ? `出现 ${count} 次` : '未出现该事件',
        });
      }
      for (const forbidden of verify.events.exclude ?? []) {
        const count = counts.get(forbidden) ?? 0;
        checks.push({
          name: `eventNot:${forbidden}`,
          passed: count === 0,
          detail: count === 0 ? '未出现' : `不应出现但出现 ${count} 次`,
        });
      }
      for (const [type, min] of Object.entries(verify.events.minCounts ?? {})) {
        const count = counts.get(type) ?? 0;
        checks.push({
          name: `eventMin:${type}:${min}`,
          passed: count >= min,
          detail: `实际 ${count} 次（期望 ≥ ${min}）`,
        });
      }
    }
    if (checks.length === 0) {
      checks.push({ name: 'outcome', passed: outcome === 'completed', detail: `outcome=${outcome}` });
    }

    return {
      id: caseDef.id,
      category: caseDef.category,
      passed: checks.every((check) => check.passed),
      checks,
      metrics: {
        durationMs,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        toolCalls,
        edits,
        outcome,
      },
    };
  } finally {
    if (!opts.keepWorkspace) await fs.rm(root, { recursive: true, force: true });
  }
}

/** F-22 从会话事件 JSONL 文件回放并评测（用于故障注入与回归分析）。 */
export async function replayTraceFile(filePath: string): Promise<TraceReplayResult> {
  let raw = '';
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    raw = '';
  }
  const events = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 跳过损坏行。
    }
  }
  return evaluateTraceReplay(events);
}

export async function runSuite(
  suiteName: string,
  cases: EvalCase[],
  opts: RunSuiteOptions = {},
): Promise<EvalSuiteResult> {
  const startedAt = Date.now();
  const results: EvalCaseResult[] = [];
  for (const caseDef of cases) {
    const result = await runCase(caseDef, opts);
    results.push(result);
    opts.onCase?.(result);
  }
  const passed = results.filter((result) => result.passed).length;
  const total = results.length;
  const sum = (pick: (result: EvalCaseResult) => number): number =>
    results.reduce((acc, result) => acc + pick(result), 0);
  return {
    suiteName,
    startedAt,
    cases: results,
    summary: {
      total,
      passed,
      passRate: total === 0 ? 0 : passed / total,
      avgDurationMs: total === 0 ? 0 : sum((r) => r.metrics.durationMs) / total,
      inputTokens: sum((r) => r.metrics.inputTokens),
      outputTokens: sum((r) => r.metrics.outputTokens),
      toolCalls: sum((r) => r.metrics.toolCalls),
      edits: sum((r) => r.metrics.edits),
    },
  };
}
