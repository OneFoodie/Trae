import type { VerifyPolicyConfig } from '@loom/protocol';

export interface ResolvedVerifyPolicy {
  requireTodoDone: boolean;
  maxRounds: number;
  diagnostics: string[];
  diagnosticTimeoutMs: number;
  useCritic: boolean;
}

/** 默认沿用既有行为：不强制 todo（保留一次 [任务验收] 提醒），仅已配置的 critic 参与验证门。 */
export const DEFAULT_VERIFY_POLICY: ResolvedVerifyPolicy = {
  requireTodoDone: false,
  maxRounds: 2,
  diagnostics: [],
  diagnosticTimeoutMs: 30_000,
  useCritic: true,
};

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 规范化验证门配置：清洗诊断命令、限制修复轮与超时范围。 */
export function resolveVerifyPolicy(config?: VerifyPolicyConfig): ResolvedVerifyPolicy {
  const diagnostics = (config?.diagnostics ?? [])
    .map((command) => command.trim())
    .filter((command) => command.length > 0);
  return {
    requireTodoDone: config?.requireTodoDone ?? DEFAULT_VERIFY_POLICY.requireTodoDone,
    maxRounds: clampInt(config?.maxRounds, DEFAULT_VERIFY_POLICY.maxRounds, 0, 5),
    diagnostics,
    diagnosticTimeoutMs: clampInt(
      config?.diagnosticTimeoutMs,
      DEFAULT_VERIFY_POLICY.diagnosticTimeoutMs,
      1_000,
      300_000,
    ),
    useCritic: config?.useCritic ?? DEFAULT_VERIFY_POLICY.useCritic,
  };
}
