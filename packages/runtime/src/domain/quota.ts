export interface QuotaLimits {
  /** 会话累计 token 上限（input + output）。 */
  maxTokens?: number;
  /** 会话累计工具调用次数上限。 */
  maxToolCalls?: number;
  /** 单次任务墙钟时长上限（ms）。 */
  maxDurationMs?: number;
}

export interface QuotaUsage {
  tokens: number;
  toolCalls: number;
  durationMs: number;
}

export function quotaExceeded(limits: QuotaLimits | undefined, usage: QuotaUsage): string | null {
  if (!limits) return null;
  if (limits.maxTokens !== undefined && usage.tokens > limits.maxTokens) {
    return `token 配额超限：${usage.tokens} > ${limits.maxTokens}`;
  }
  if (limits.maxToolCalls !== undefined && usage.toolCalls > limits.maxToolCalls) {
    return `工具调用配额超限：${usage.toolCalls} > ${limits.maxToolCalls}`;
  }
  if (limits.maxDurationMs !== undefined && usage.durationMs > limits.maxDurationMs) {
    return `运行时长配额超限：${usage.durationMs}ms > ${limits.maxDurationMs}ms`;
  }
  return null;
}

export interface QuotaLedger {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  steps: number;
}

/**
 * 预算两本账：granted 是可返还的可用额度（回退/重跑时经 refundGranted 返还），
 * ledger 是真实消耗台账（只增不减，回退不会抹掉已发生的模型/工具消耗）。
 */
export interface QuotaAccount {
  granted: QuotaLimits;
  ledger: QuotaLedger;
}

export function createQuotaAccount(granted: QuotaLimits = {}): QuotaAccount {
  return {
    granted: { ...granted },
    ledger: { inputTokens: 0, outputTokens: 0, toolCalls: 0, steps: 0 },
  };
}

/** 记录真实消耗（只增不减）。 */
export function consumeLedger(account: QuotaAccount, delta: Partial<QuotaLedger>): void {
  account.ledger.inputTokens += delta.inputTokens ?? 0;
  account.ledger.outputTokens += delta.outputTokens ?? 0;
  account.ledger.toolCalls += delta.toolCalls ?? 0;
  account.ledger.steps += delta.steps ?? 0;
}

/** 回退重跑时返还可用额度；真实消耗台账保持不变（未设置上限的字段不产生限额）。 */
export function refundGranted(
  account: QuotaAccount,
  delta: { tokens?: number; toolCalls?: number } = {},
): void {
  if (delta.tokens !== undefined && delta.tokens > 0 && account.granted.maxTokens !== undefined) {
    account.granted.maxTokens += delta.tokens;
  }
  if (
    delta.toolCalls !== undefined &&
    delta.toolCalls > 0 &&
    account.granted.maxToolCalls !== undefined
  ) {
    account.granted.maxToolCalls += delta.toolCalls;
  }
}

/** 合并两组配额上限（各字段取更严格者，缺省视为不限）。 */
export function mergeQuotaLimits(a: QuotaLimits | undefined, b: QuotaLimits | undefined): QuotaLimits {
  const pickMin = (x: number | undefined, y: number | undefined): number | undefined => {
    if (x === undefined) return y;
    if (y === undefined) return x;
    return Math.min(x, y);
  };
  const merged: QuotaLimits = {};
  const maxTokens = pickMin(a?.maxTokens, b?.maxTokens);
  const maxToolCalls = pickMin(a?.maxToolCalls, b?.maxToolCalls);
  const maxDurationMs = pickMin(a?.maxDurationMs, b?.maxDurationMs);
  if (maxTokens !== undefined) merged.maxTokens = maxTokens;
  if (maxToolCalls !== undefined) merged.maxToolCalls = maxToolCalls;
  if (maxDurationMs !== undefined) merged.maxDurationMs = maxDurationMs;
  return merged;
}
