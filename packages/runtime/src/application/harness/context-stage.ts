import type {
  ContextPolicyConfig,
  ModelMessage,
  ModelProvider,
  TodoItem,
} from '@loom/protocol';
import type {
  ContextAssembly,
  ContextEngine,
  ContextReference,
  ContextSkill,
  ContextSnippet,
} from '@loom/context';
import type { CodeIndex } from '@loom/indexer';

export interface ContextStageDeps {
  context: ContextEngine;
  getProvider: () => ModelProvider;
  getCodeIndex: () => CodeIndex;
  retrievalEnabled: boolean;
  retrievalLimit: number;
  /** 会话级上下文策略（省略/外存/摘要），缺省由引擎默认策略决定。 */
  policy?: ContextPolicyConfig;
}

export interface AssembleTurnContextInput {
  history: ModelMessage[];
  todo: readonly TodoItem[];
  projectRules?: string;
  projectMemory?: string;
  skills: readonly ContextSkill[];
  references: readonly ContextReference[];
  retrieval?: boolean;
}

/**
 * 上下文装配阶段：按需收集代码检索片段并交给 ContextEngine 组装（含预算计算与压缩）。
 * 只依赖上下文引擎与检索端口，不感知工具执行与模型流式输出。
 */
export class ContextStage {
  constructor(private readonly deps: ContextStageDeps) {}

  async collectSnippets(
    history: readonly ModelMessage[],
    enabled: boolean = this.deps.retrievalEnabled,
  ): Promise<ContextSnippet[]> {
    if (!enabled || this.deps.retrievalLimit <= 0) return [];
    let query = '';
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i]!;
      if (message.role === 'user') {
        query = message.content.trim();
        break;
      }
    }
    if (query.length === 0) return [];
    try {
      const results = await this.deps.getCodeIndex().search(query.slice(0, 800), {
        limit: this.deps.retrievalLimit,
      });
      return results.map((item) => ({
        path: item.path,
        startLine: item.startLine,
        endLine: item.endLine,
        symbol: item.symbol,
        text: item.text,
      }));
    } catch (err) {
      console.error(
        '[loom] 自动检索片段失败，跳过 S3 注入:',
        err instanceof Error ? err.message : err,
      );
      return [];
    }
  }

  async assembleTurn(input: AssembleTurnContextInput): Promise<ContextAssembly> {
    const snippets =
      input.retrieval === false
        ? []
        : input.retrieval === true
          ? await this.collectSnippets(input.history, true)
          : await this.collectSnippets(input.history, this.deps.retrievalEnabled);
    const capabilities = this.deps.getProvider().capabilities;
    const effectiveLimit =
      capabilities && !capabilities.longContext
        ? Math.min(this.deps.context.limitTokens, capabilities.maxContextTokens)
        : undefined;
    return this.deps.context.assembleAsync({
      history: input.history,
      ...(this.deps.policy ? { policy: this.deps.policy } : {}),
      ...(effectiveLimit !== undefined ? { limitTokens: effectiveLimit } : {}),
      ...(input.projectRules ? { projectRules: input.projectRules } : {}),
      ...(input.projectMemory ? { projectMemory: input.projectMemory } : {}),
      ...(input.skills.length > 0 ? { skills: input.skills } : {}),
      ...(input.todo.length > 0 ? { todo: input.todo } : {}),
      ...(snippets.length > 0 ? { snippets } : {}),
      ...(input.references.length > 0 ? { references: input.references } : {}),
    });
  }
}
