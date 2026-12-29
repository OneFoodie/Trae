export type ModelRole = 'executor' | 'summarizer' | 'reranker' | 'classifier' | 'critic' | 'explorer';

export interface RoleModelInput {
  executorModel: string;
  summaryModel?: string;
  rerankModel?: string;
  classifierModel?: string;
  criticModel?: string;
  explorerModel?: string;
}

/** 多角色模型编排（设计 6.5）：主模型负责决策，小模型负责摘要/重排/分类/审阅。 */
export function resolveRoleModels(input: RoleModelInput): Record<ModelRole, string> {
  const summary = input.summaryModel?.trim() || input.executorModel;
  return {
    executor: input.executorModel,
    summarizer: summary,
    reranker: input.rerankModel?.trim() || summary,
    classifier: input.classifierModel?.trim() || summary,
    critic: input.criticModel?.trim() || summary,
    explorer: input.explorerModel?.trim() || input.executorModel,
  };
}

/**
 * 任务意图/风险分类已下沉到共享内核 @loom/protocol（runtime 与 gateway 共用同一实现）；
 * 此处保留同名 re-export 以兼容既有导入路径。
 */
export {
  classifyTaskIntent,
  type TaskClassification,
  type TaskIntent,
  type TaskRisk,
} from '@loom/protocol';

export interface CriticTriggerOptions {
  /** 触发 Critic 的改动文件数阈值，默认 3（设计 6.5）。 */
  fileThreshold?: number;
  /** 核心模块路径匹配（默认 auth / payment / security / core / config / package.json 等）。 */
  corePatterns?: RegExp[];
}

const DEFAULT_CORE_PATTERNS: readonly RegExp[] = [
  /(^|\/)(auth|login|session|security|payment|billing|permission)(\/|\.|-|$)/i,
  /(^|\/)core(\/|$)/i,
  /(^|\/)(package\.json|tsconfig\.json|Cargo\.toml|\.env)/i,
  /(^|\/)(config|settings)(\/|\.|$)/i,
];

export interface CriticTriggerResult {
  shouldRun: boolean;
  reason: string;
}

/** Critic 触发策略：改动跨 3 个以上文件，或触碰核心模块。 */
export function evaluateCriticTrigger(
  changedFiles: readonly string[],
  options: CriticTriggerOptions = {},
): CriticTriggerResult {
  const unique = [...new Set(changedFiles.map((file) => file.replace(/\\/g, '/')))].filter(Boolean);
  if (unique.length === 0) return { shouldRun: false, reason: '无文件改动' };
  const threshold = options.fileThreshold ?? 3;
  if (unique.length >= threshold) {
    return { shouldRun: true, reason: `改动涉及 ${unique.length} 个文件（阈值 ${threshold}）` };
  }
  const patterns = options.corePatterns ?? [...DEFAULT_CORE_PATTERNS];
  for (const file of unique) {
    if (patterns.some((pattern) => pattern.test(file))) {
      return { shouldRun: true, reason: `改动触碰核心模块: ${file}` };
    }
  }
  return { shouldRun: false, reason: '改动范围较小，无需 Critic 审阅' };
}

export function shouldRunCritic(
  changedFiles: readonly string[],
  options: CriticTriggerOptions = {},
): boolean {
  return evaluateCriticTrigger(changedFiles, options).shouldRun;
}
