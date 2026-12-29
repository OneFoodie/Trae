import type { ContextPolicyConfig, ContextStrategy } from '@loom/protocol';

/** 默认策略沿用既有行为（纯摘要 + 水位压缩），不改变现状。 */
export const DEFAULT_HARNESS_CONTEXT_STRATEGY: ContextStrategy = 'summarize';

function clampInt(value: number | undefined, min: number, max: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 将 harness 级上下文策略配置规范化为 ContextEngine 可消费的策略对象。 */
export function resolveHarnessContextPolicy(input?: ContextPolicyConfig): ContextPolicyConfig {
  const strategy = input?.strategy ?? DEFAULT_HARNESS_CONTEXT_STRATEGY;
  const keepRecentTurns = clampInt(input?.keepRecentTurns, 0, 20);
  const keepRecentTools = clampInt(input?.keepRecentTools, 0, 50);
  const maxToolObservationTokens = clampInt(input?.maxToolObservationTokens, 1, 100_000);
  return {
    strategy,
    ...(keepRecentTurns !== undefined ? { keepRecentTurns } : {}),
    ...(keepRecentTools !== undefined ? { keepRecentTools } : {}),
    ...(maxToolObservationTokens !== undefined ? { maxToolObservationTokens } : {}),
  };
}
