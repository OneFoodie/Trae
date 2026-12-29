import type { MockTurn } from '@loom/gateway';
import type {
  AnyLoomEvent,
  ContextStrategy,
  ModelProvider,
  VerifyPolicyConfig,
} from '@loom/protocol';

export type EvalCategory = 'bugfix' | 'feature' | 'refactor' | 'negative';

export interface EvalVerify {
  fileContains?: Record<string, string[]>;
  fileNotContains?: Record<string, string[]>;
  unchangedFiles?: string[];
  expectNoEdits?: boolean;
  command?: { command: string; expectExitCode?: number };
  /** 事件流检查：验证 harness 关键轨迹（如 workflow.* / verify.* / context.elided）是否出现。 */
  events?: {
    include?: string[];
    exclude?: string[];
    minCounts?: Record<string, number>;
  };
}

export interface EvalCase {
  id: string;
  category: EvalCategory;
  description?: string;
  prompt: string;
  initialFiles: Record<string, string>;
  mockScript?: MockTurn[];
  /** 用例级验证门配置（diagnostics/todo/critic 回灌修复轮）。 */
  verifyPolicy?: VerifyPolicyConfig;
  verify: EvalVerify;
}

export interface EvalCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface EvalMetrics {
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  edits: number;
  outcome: string;
}

export interface EvalCaseResult {
  id: string;
  category: EvalCategory;
  passed: boolean;
  checks: EvalCheck[];
  metrics: EvalMetrics;
}

export interface EvalSuiteSummary {
  total: number;
  passed: number;
  passRate: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  edits: number;
}

export interface EvalSuiteResult {
  suiteName: string;
  startedAt: number;
  cases: EvalCaseResult[];
  summary: EvalSuiteSummary;
}

export interface RunCaseOptions {
  providerFactory?: (caseDef: EvalCase) => ModelProvider;
  maxSteps?: number;
  keepWorkspace?: boolean;
  /** Prompt 契约版本（用于 Prompt 回归/灰度对比）。 */
  promptVersion?: string;
  /** 上下文策略（T0~T4，用于 harness 消融对比）。 */
  contextStrategy?: ContextStrategy;
  /** 覆盖上下文窗口 token 上限（小窗口消融用）。 */
  contextLimitTokens?: number;
  /** 是否启用自动检索注入（关闭后可单独观察上下文压缩/省略效果）。 */
  retrieval?: boolean;
}

/** F-22 会话 trace 回放评测结果。 */
export interface TraceReplayResult {
  totalEvents: number;
  turns: number;
  toolCalls: number;
  toolFailures: number;
  approvals: number;
  questions: number;
  compactions: number;
  errorCodes: string[];
  checks: EvalCheck[];
  passed: boolean;
}

/**
 * 对会话事件流（trace）做回放评测：校验序号单调、工具调用与结果配对、
 * 每个用户回合都收敛到 turn.finished，并统计工具失败/审批/压缩等故障信号。
 */
export function evaluateTraceReplay(events: readonly AnyLoomEvent[]): TraceReplayResult {
  const checks: EvalCheck[] = [];
  let monotonic = true;
  let previousSeq = -Infinity;
  for (const event of events) {
    if (typeof event.seq !== 'number' || event.seq <= previousSeq) monotonic = false;
    if (typeof event.seq === 'number') previousSeq = event.seq;
  }
  checks.push({
    name: 'seqMonotonic',
    passed: monotonic,
    detail: monotonic ? '事件序号严格递增' : '存在重复或乱序事件序号',
  });

  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  let toolFailures = 0;
  const errorCodes = new Set<string>();
  let turns = 0;
  let pendingTurn = false;
  let turnClosureOk = true;
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    if (event.type === 'user.message') {
      if (pendingTurn) turnClosureOk = false;
      pendingTurn = true;
    } else if (event.type === 'turn.finished') {
      turns++;
      pendingTurn = false;
    } else if (event.type === 'tool.call') {
      callIds.add(String(data.callId ?? ''));
    } else if (event.type === 'tool.result') {
      const callId = String(data.callId ?? '');
      resultIds.add(callId);
      if (data.ok === false) {
        toolFailures++;
        const error = data.error as { code?: unknown } | undefined;
        if (typeof error?.code === 'string') errorCodes.add(error.code);
      }
    } else if (event.type === 'error') {
      if (typeof data.code === 'string') errorCodes.add(data.code);
    }
  }
  if (pendingTurn) turnClosureOk = false;
  const orphanCalls = [...callIds].filter((id) => !resultIds.has(id));
  checks.push({
    name: 'toolResultPairing',
    passed: orphanCalls.length === 0,
    detail: orphanCalls.length === 0 ? '所有工具调用均有结果' : `缺少结果的调用: ${orphanCalls.join(', ')}`,
  });
  checks.push({
    name: 'turnClosure',
    passed: turnClosureOk,
    detail: turnClosureOk ? '每个用户回合均已收敛' : '存在未收敛到 turn.finished 的回合',
  });

  const approvals = events.filter((event) => event.type === 'approval.request').length;
  const questions = events.filter((event) => event.type === 'question.request').length;
  const compactions = events.filter(
    (event) => event.type === 'budget.update' && (event.data as { compacted?: boolean }).compacted === true,
  ).length;

  return {
    totalEvents: events.length,
    turns,
    toolCalls: callIds.size,
    toolFailures,
    approvals,
    questions,
    compactions,
    errorCodes: [...errorCodes],
    checks,
    passed: checks.every((check) => check.passed),
  };
}

export interface RunSuiteOptions extends RunCaseOptions {
  onCase?: (result: EvalCaseResult) => void;
}

export interface EvalComparison {
  passRateDelta: number;
  avgDurationDeltaMs: number;
  tokenDelta: number;
  regressions: string[];
  improvements: string[];
}

/** A/B 对比两次评测运行：通过率/成本/时延差值与逐用例回退/改进。 */
export function compareSuites(baseline: EvalSuiteResult, candidate: EvalSuiteResult): EvalComparison {
  const baseById = new Map(baseline.cases.map((c) => [c.id, c]));
  const regressions: string[] = [];
  const improvements: string[] = [];
  for (const item of candidate.cases) {
    const prev = baseById.get(item.id);
    if (!prev) continue;
    if (prev.passed && !item.passed) regressions.push(item.id);
    if (!prev.passed && item.passed) improvements.push(item.id);
  }
  const baseTokens = baseline.summary.inputTokens + baseline.summary.outputTokens;
  const candTokens = candidate.summary.inputTokens + candidate.summary.outputTokens;
  return {
    passRateDelta: candidate.summary.passRate - baseline.summary.passRate,
    avgDurationDeltaMs: candidate.summary.avgDurationMs - baseline.summary.avgDurationMs,
    tokenDelta: candTokens - baseTokens,
    regressions,
    improvements,
  };
}

export function formatSuiteResult(result: EvalSuiteResult): string {
  const lines = result.cases.map(
    (item) =>
      `${item.passed ? 'PASS' : 'FAIL'} ${item.id} [${item.category}] ` +
      `tools=${item.metrics.toolCalls} edits=${item.metrics.edits} ` +
      `tokens=${item.metrics.inputTokens + item.metrics.outputTokens} ${item.metrics.durationMs}ms` +
      (item.passed ? '' : `\n  - ${item.checks.filter((c) => !c.passed).map((c) => `${c.name}(${c.detail})`).join('; ')}`),
  );
  const s = result.summary;
  lines.push(
    `\n[summary] suite=${result.suiteName} passed=${s.passed}/${s.total} passRate=${(s.passRate * 100).toFixed(1)}% ` +
      `avgDuration=${s.avgDurationMs.toFixed(1)}ms tokens=${s.inputTokens + s.outputTokens} tools=${s.toolCalls} edits=${s.edits}`,
  );
  return lines.join('\n');
}

export function formatComparison(comparison: EvalComparison): string {
  return [
    `passRateDelta=${(comparison.passRateDelta * 100).toFixed(1)}%`,
    `avgDurationDelta=${comparison.avgDurationDeltaMs.toFixed(1)}ms`,
    `tokenDelta=${comparison.tokenDelta}`,
    `regressions=${comparison.regressions.join(', ') || '无'}`,
    `improvements=${comparison.improvements.join(', ') || '无'}`,
  ].join(' | ');
}
