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
