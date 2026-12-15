import type { ModelMessage } from '@loom/protocol';
import { tryParseJsonWithRepair } from '../domain/json-repair.ts';
import { evaluateCriticTrigger, type CriticTriggerOptions } from '../domain/roles.ts';

export interface CriticCompletionClient {
  complete(req: { messages: ModelMessage[]; signal?: AbortSignal }): Promise<{ text: string }>;
}

export interface CriticInput {
  files: string[];
  diffSummary: string;
  outcome: string;
  finalText: string;
}

export interface CriticResult {
  ok: boolean;
  summary: string;
  issues: string[];
}

export interface CriticRunnerOptions extends CriticTriggerOptions {
  maxSummaryChars?: number;
  onError?: (err: unknown) => void;
}

const CRITIC_SYSTEM_PROMPT = `你是 Loom 的代码变更审阅器 Critic。请审阅本次改动的摘要，判断是否存在"改对了但改错了地方"、遗漏边界条件、破坏现有约定或未验证风险。
只输出合法 JSON：{"ok": true/false, "summary": "一句话结论", "issues": ["风险或问题"]}
不要重复编译器/语法检查能发现的问题；没有明显问题时 ok=true 且 issues 为空数组。`;

/** 创建 Critic Runner：按改动文件数/核心模块触发，用小模型审阅 diff 摘要。 */
export function createCriticRunner(
  client: CriticCompletionClient,
  options: CriticRunnerOptions = {},
): (input: CriticInput) => Promise<CriticResult | null> {
  const maxSummaryChars = options.maxSummaryChars ?? 6000;
  const onError =
    options.onError ??
    ((err: unknown) => {
      console.error('[critic] 审阅调用失败:', err instanceof Error ? err.message : err);
    });

  return async (input: CriticInput): Promise<CriticResult | null> => {
    const trigger = evaluateCriticTrigger(input.files, options);
    if (!trigger.shouldRun) return null;
    const payload = {
      files: input.files,
      diffSummary: input.diffSummary.slice(0, maxSummaryChars),
      outcome: input.outcome,
      finalText: input.finalText.slice(0, 2000),
    };
    try {
      const result = await client.complete({
        messages: [
          { role: 'system', content: CRITIC_SYSTEM_PROMPT },
          { role: 'user', content: `请审阅以下改动摘要（触发原因：${trigger.reason}）：\n${JSON.stringify(payload)}` },
        ],
      });
      const parsed = tryParseJsonWithRepair(result.text);
      if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        return { ok: false, summary: 'Critic 输出无法解析为 JSON', issues: [] };
      }
      const obj = parsed.value as Record<string, unknown>;
      const issues = Array.isArray(obj.issues)
        ? obj.issues.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : [];
      return {
        ok: obj.ok === true && issues.length === 0,
        summary: typeof obj.summary === 'string' && obj.summary.trim().length > 0 ? obj.summary.trim() : '审阅完成',
        issues,
      };
    } catch (err) {
      onError(err);
      return { ok: false, summary: `Critic 审阅失败: ${err instanceof Error ? err.message : String(err)}`, issues: [] };
    }
  };
}
