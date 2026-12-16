import type { ModelMessage } from '@loom/protocol';

export interface StructuredSummary {
  /** 任务目标。 */
  goal: string;
  /** 已完成项。 */
  done: string[];
  facts: string[];
  /** 待验证项。 */
  open: string[];
  /** 修改文件（路径 → 哈希或说明）。 */
  files: Record<string, string>;
  avoid: string[];
  /** 执行命令与结果（F-13 结构化摘要固定字段）。 */
  commands?: string[];
  /** 失败原因。 */
  failures?: string[];
  /** 下一步。 */
  nextSteps?: string[];
}

export const SUMMARY_PREFIX = '[历史摘要]';

export type StructuredSummarizer = (
  messages: ModelMessage[],
  previous: StructuredSummary | undefined,
) => Promise<StructuredSummary | null>;

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function normalizeSummary(value: unknown): StructuredSummary | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const files: Record<string, string> = {};
  if (obj.files !== null && typeof obj.files === 'object' && !Array.isArray(obj.files)) {
    for (const [file, hash] of Object.entries(obj.files as Record<string, unknown>)) {
      if (typeof hash === 'string') files[file] = hash;
    }
  }
  const summary: StructuredSummary = {
    goal: typeof obj.goal === 'string' ? obj.goal.trim() : '',
    done: toStringArray(obj.done),
    facts: toStringArray(obj.facts),
    open: toStringArray(obj.open),
    files,
    avoid: toStringArray(obj.avoid),
  };
  // 兼容旧摘要：仅当模型/输入提供这些字段时才写入，避免改变既有序列化结构。
  if (Array.isArray(obj.commands)) summary.commands = toStringArray(obj.commands);
  if (Array.isArray(obj.failures)) summary.failures = toStringArray(obj.failures);
  if (Array.isArray(obj.nextSteps)) summary.nextSteps = toStringArray(obj.nextSteps);
  return summary;
}

/** 解析模型输出的 JSON（允许 ```json 围栏或前后夹杂少量文本）。 */
export function parseSummaryJson(raw: string): StructuredSummary | null {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1]!.trim();
  try {
    return normalizeSummary(JSON.parse(text));
  } catch {
    // 继续尝试截取第一个完整对象。
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return normalizeSummary(JSON.parse(text.slice(first, last + 1)));
    } catch {
      return null;
    }
  }
  return null;
}

export function mergeSummaries(
  previous: StructuredSummary | undefined,
  next: StructuredSummary,
): StructuredSummary {
  if (!previous) return next;
  const dedupe = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];
  const merged: StructuredSummary = {
    goal: next.goal || previous.goal,
    done: dedupe(previous.done, next.done),
    facts: dedupe(previous.facts, next.facts),
    open: dedupe(previous.open, next.open),
    files: { ...previous.files, ...next.files },
    avoid: dedupe(previous.avoid, next.avoid),
  };
  if (previous.commands || next.commands) {
    merged.commands = dedupe(previous.commands ?? [], next.commands ?? []);
  }
  if (previous.failures || next.failures) {
    merged.failures = dedupe(previous.failures ?? [], next.failures ?? []);
  }
  if (previous.nextSteps || next.nextSteps) {
    merged.nextSteps = dedupe(previous.nextSteps ?? [], next.nextSteps ?? []);
  }
  return merged;
}

export function renderSummary(summary: StructuredSummary): string {
  return `${SUMMARY_PREFIX}\n${JSON.stringify(summary, null, 2)}`;
}

/** 从历史消息中提取并移除摘要消息，避免摘要被当作普通对话再次摘要。 */
export function extractSummary(history: ModelMessage[]): {
  summary?: StructuredSummary;
  rest: ModelMessage[];
} {
  let summary: StructuredSummary | undefined;
  const rest: ModelMessage[] = [];
  for (const msg of history) {
    if (msg.role === 'system' && msg.content.startsWith(SUMMARY_PREFIX)) {
      const parsed = parseSummaryJson(msg.content.slice(SUMMARY_PREFIX.length));
      if (parsed) {
        summary = summary ? mergeSummaries(summary, parsed) : parsed;
        continue;
      }
    }
    rest.push(msg);
  }
  return { summary, rest };
}
