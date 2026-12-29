import type { BudgetPolicySnapshot, TaskClassification, TaskIntent } from '@loom/protocol';
import { mergeQuotaLimits, type QuotaLimits } from '../quota.ts';

interface IntentBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxSubagents: number;
  subagentMaxSteps: number;
  wallClockMs: number;
}

const INTENT_BUDGETS: Record<TaskIntent, IntentBudget> = {
  explain: { maxSteps: 6, maxToolCalls: 8, maxSubagents: 0, subagentMaxSteps: 4, wallClockMs: 120_000 },
  bugfix: { maxSteps: 16, maxToolCalls: 30, maxSubagents: 2, subagentMaxSteps: 6, wallClockMs: 300_000 },
  refactor: { maxSteps: 16, maxToolCalls: 30, maxSubagents: 2, subagentMaxSteps: 6, wallClockMs: 300_000 },
  feature: { maxSteps: 16, maxToolCalls: 30, maxSubagents: 2, subagentMaxSteps: 6, wallClockMs: 300_000 },
  other: { maxSteps: 12, maxToolCalls: 30, maxSubagents: 6, subagentMaxSteps: 6, wallClockMs: 300_000 },
  negative: { maxSteps: 1, maxToolCalls: 0, maxSubagents: 0, subagentMaxSteps: 1, wallClockMs: 30_000 },
};

/** 按任务意图与风险授予本轮预算；高风险任务强制人工审批并收紧工具调用上限。 */
export function resolveBudgetPolicy(classification: TaskClassification): BudgetPolicySnapshot {
  const base = INTENT_BUDGETS[classification.intent] ?? INTENT_BUDGETS.other;
  const highRisk = classification.risk === 'high';
  const maxToolCalls = highRisk ? Math.min(base.maxToolCalls, 10) : base.maxToolCalls;
  const reason = highRisk
    ? `意图 ${classification.intent} · 高风险（${classification.reason}）：收紧工具调用并强制人工审批`
    : `意图 ${classification.intent} · 风险 ${classification.risk}（${classification.reason}）`;
  return {
    intent: classification.intent,
    risk: classification.risk,
    maxSteps: base.maxSteps,
    maxToolCalls,
    maxSubagents: base.maxSubagents,
    subagentMaxSteps: base.subagentMaxSteps,
    wallClockMs: base.wallClockMs,
    requiresApproval: highRisk,
    reason,
  };
}

/** 将策略授予额度与会话配额合并（各上限取严）。 */
export function mergeQuotaWithPolicy(
  quota: QuotaLimits | undefined,
  policy: BudgetPolicySnapshot,
): QuotaLimits {
  return mergeQuotaLimits(quota, {
    maxToolCalls: policy.maxToolCalls,
    maxDurationMs: policy.wallClockMs,
  });
}
