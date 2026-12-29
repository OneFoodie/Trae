import type { ContextPolicyConfig, ContextStrategy } from '@loom/protocol';

/** 被省略观察的外置存储端口：与 runtime ArtifactRepository 结构兼容。 */
export interface ElidedObservationSink {
  put(text: string, kind?: string): { id: string; bytes: number; summary: string };
}

export interface ResolvedContextPolicy {
  strategy: ContextStrategy;
  /** 保留最近 N 个已完成历史回合的工具观察不省略（不含当前回合）。 */
  keepRecentTurns: number;
  /** 当前回合保留最近 N 条工具观察不省略。 */
  keepRecentTools: number;
  maxToolObservationTokens: number;
}

export const CONTEXT_STRATEGIES: readonly ContextStrategy[] = [
  'off',
  'elide',
  'recoverable',
  'summarize',
  'staged',
];

/** 默认沿用既有行为（纯摘要 + 水位压缩），不改变现状。 */
export const DEFAULT_CONTEXT_POLICY: ResolvedContextPolicy = {
  strategy: 'summarize',
  keepRecentTurns: 2,
  keepRecentTools: 3,
  maxToolObservationTokens: 200,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 将外部配置规范化为可执行策略；未知策略名回退到默认策略。 */
export function resolveContextPolicy(config?: ContextPolicyConfig): ResolvedContextPolicy {
  const configured = config?.strategy;
  const strategy: ContextStrategy =
    configured !== undefined && CONTEXT_STRATEGIES.includes(configured)
      ? configured
      : DEFAULT_CONTEXT_POLICY.strategy;
  return {
    strategy,
    keepRecentTurns: clampInt(config?.keepRecentTurns, DEFAULT_CONTEXT_POLICY.keepRecentTurns, 0, 20),
    keepRecentTools: clampInt(config?.keepRecentTools, DEFAULT_CONTEXT_POLICY.keepRecentTools, 0, 50),
    maxToolObservationTokens: clampInt(
      config?.maxToolObservationTokens,
      DEFAULT_CONTEXT_POLICY.maxToolObservationTokens,
      1,
      100_000,
    ),
  };
}

export function strategyUsesElision(strategy: ContextStrategy): boolean {
  return strategy === 'elide' || strategy === 'recoverable' || strategy === 'staged';
}

export function strategyUsesSink(strategy: ContextStrategy): boolean {
  return strategy === 'recoverable' || strategy === 'staged';
}

export function strategyUsesSummary(strategy: ContextStrategy): boolean {
  return strategy === 'summarize' || strategy === 'staged';
}
