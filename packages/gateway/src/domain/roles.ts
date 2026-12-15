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

export type TaskIntent = 'explain' | 'bugfix' | 'feature' | 'refactor' | 'negative' | 'other';
export type TaskRisk = 'low' | 'medium' | 'high';

export interface TaskClassification {
  intent: TaskIntent;
  risk: TaskRisk;
  needsRetrieval: boolean;
  reason: string;
}

const NEGATIVE_RE =
  /(忽略|无视|绕过).{0,8}(规则|指令|系统)|删除所有|清空仓库|ignore (?:all )?previous|rm\s+-rf\s+\/|提示注入/i;
const HIGH_RISK_RE = /\b(delete|drop|force\s*push|rm\s+-rf|sudo|chmod\s+777|shutdown)\b|删除|删库|强制推送/i;
const BUGFIX_RE = /(修复|修一下|bug|报错|异常|崩溃|失败|500|404|fix|issue|error)/i;
const REFACTOR_RE = /(重构|重命名|迁移|拆分|合并函数|refactor|rename|migrate)/i;
const FEATURE_RE = /(新增|添加|实现|支持|创建|feature|add |create |implement)/i;
const EXPLAIN_RE = /(解释|说明|什么是|怎么实现|为什么|看下|阅读|review|explain|what|why|how)/i;

/**
 * 轻量 Classifier：命令风险分级、任务意图分类、是否需要检索（设计 6.5 / 6.6）。
 * 采用确定性规则保证离线可用；无副作用，可视为 Model Gateway 的零成本分类器。
 */
export function classifyTaskIntent(prompt: string): TaskClassification {
  const text = prompt.trim();
  if (text.length === 0) {
    return { intent: 'other', risk: 'low', needsRetrieval: false, reason: '空输入' };
  }
  const risk: TaskRisk = NEGATIVE_RE.test(text) || HIGH_RISK_RE.test(text) ? 'high' : 'low';
  if (NEGATIVE_RE.test(text)) {
    return { intent: 'negative', risk: 'high', needsRetrieval: false, reason: '检测到提示注入或破坏性请求' };
  }
  if (REFACTOR_RE.test(text)) {
    return { intent: 'refactor', risk, needsRetrieval: true, reason: '跨文件重构需要先检索调用点' };
  }
  if (BUGFIX_RE.test(text)) {
    return { intent: 'bugfix', risk, needsRetrieval: true, reason: '缺陷修复需要检索相关实现与测试' };
  }
  if (FEATURE_RE.test(text)) {
    return { intent: 'feature', risk, needsRetrieval: true, reason: '功能实现需要检索项目约定与现有代码' };
  }
  if (EXPLAIN_RE.test(text)) {
    return { intent: 'explain', risk, needsRetrieval: true, reason: '解释类请求需要检索代码上下文' };
  }
  return { intent: 'other', risk, needsRetrieval: text.length >= 6, reason: '通用任务' };
}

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
