import {
  DEFAULT_PROMPT_VERSION,
  PROMPT_VERSIONS,
  resolvePromptContract,
  type PromptContract,
} from '../../../../prompts/index.ts';

export { DEFAULT_PROMPT_VERSION, PROMPT_VERSIONS, resolvePromptContract, type PromptContract };

export interface PromptRolloutConfig {
  /** 强制版本（灰度关闭/回滚时使用）。 */
  forcedVersion?: string;
  /** 灰度版本，默认 v2。 */
  grayVersion: string;
  /** 灰度流量百分比（0~100）。 */
  grayPercent: number;
  /** 非灰度流量默认版本。 */
  defaultVersion: string;
}

export function parsePromptRolloutEnv(env: NodeJS.ProcessEnv = process.env): PromptRolloutConfig {
  const forced = env.LOOM_PROMPT_VERSION?.trim();
  const grayVersion = env.LOOM_PROMPT_GRAY_VERSION?.trim() || 'v2';
  const defaultVersion = env.LOOM_PROMPT_DEFAULT_VERSION?.trim() || DEFAULT_PROMPT_VERSION;
  const rawPercent = Number(env.LOOM_PROMPT_GRAY_PERCENT ?? '0');
  const grayPercent = Number.isFinite(rawPercent) ? Math.min(100, Math.max(0, rawPercent)) : 0;
  return {
    ...(forced ? { forcedVersion: forced } : {}),
    grayVersion,
    grayPercent,
    defaultVersion,
  };
}

/** 稳定分桶：同一会话 ID 始终落到同一灰度桶（FNV-1a 取模 100）。 */
export function promptGrayBucket(sessionId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i++) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function selectPromptVersion(
  sessionId: string,
  config: PromptRolloutConfig = parsePromptRolloutEnv(),
): string {
  if (config.forcedVersion && PROMPT_VERSIONS[config.forcedVersion]) return config.forcedVersion;
  const fallback = PROMPT_VERSIONS[config.defaultVersion] ? config.defaultVersion : DEFAULT_PROMPT_VERSION;
  if (
    config.grayPercent > 0 &&
    PROMPT_VERSIONS[config.grayVersion] &&
    promptGrayBucket(sessionId) < config.grayPercent
  ) {
    return config.grayVersion;
  }
  return fallback;
}
