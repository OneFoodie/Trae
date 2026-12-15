import type { ModelMessage } from '@loom/protocol';
import {
  mergeSummaries,
  parseSummaryJson,
  type StructuredSummarizer,
  type StructuredSummary,
} from '@loom/context';

export interface SummaryCompletionClient {
  complete(req: { messages: ModelMessage[]; signal?: AbortSignal }): Promise<{ text: string }>;
}

export interface StructuredSummarizerOptions {
  maxTotalChars?: number;
  perMessageChars?: number;
  onError?: (err: unknown) => void;
}

const SUMMARY_SYSTEM_PROMPT = `你是 Loom 的历史压缩器。请把提供的早期对话压缩为严格的 JSON 对象，不要输出 Markdown 或其他文字。
JSON 字段：
- goal: 用户总体目标（字符串）
- done: 已完成事项（字符串数组）
- facts: 必须保留的事实、约束、结论（字符串数组）
- open: 未完成或待验证事项（字符串数组）
- files: 文件路径到内容哈希或简短说明的对象
- avoid: 避免重复的错误与踩坑提醒（字符串数组）
如果提供了 previous，请在其基础上合并更新，保留仍然有效的信息；不要编造未出现的事实。
请确保输出是合法 json。`;

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[已截断]`;
}

function renderTranscript(messages: ModelMessage[], perMessageChars: number, maxTotalChars: number): string {
  const parts = messages.map((msg) => {
    const content = truncateText(msg.content.replace(/\s+/g, ' ').trim(), perMessageChars);
    const calls =
      msg.toolCalls && msg.toolCalls.length > 0
        ? ` [tool_calls: ${msg.toolCalls
            .map((call) => `${call.tool}(${truncateText(JSON.stringify(call.input), 240)})`)
            .join('; ')}]`
        : '';
    return `[${msg.role}] ${content}${calls}`;
  });
  const full = parts.join('\n---\n');
  if (full.length <= maxTotalChars) return full;
  const headLen = Math.floor(maxTotalChars * 0.6);
  const tailLen = maxTotalChars - headLen;
  return `${full.slice(0, headLen)}\n…[中间内容省略]…\n${full.slice(-tailLen)}`;
}

/** 把 OpenAI 兼容 JSON 客户端包装为 ContextEngine 的结构化摘要器；失败返回 null 由上层降级。 */
export function createStructuredSummarizer(
  client: SummaryCompletionClient,
  opts: StructuredSummarizerOptions = {},
): StructuredSummarizer {
  const maxTotalChars = opts.maxTotalChars ?? 16_000;
  const perMessageChars = opts.perMessageChars ?? 1_500;
  const onError =
    opts.onError ??
    ((err: unknown) => {
      console.error('[loom] 摘要模型调用失败:', err instanceof Error ? err.message : err);
    });

  return async (messages: ModelMessage[], previous?: StructuredSummary): Promise<StructuredSummary | null> => {
    const transcript = renderTranscript(messages, perMessageChars, maxTotalChars);
    const userContent = JSON.stringify({ previous: previous ?? null, transcript });
    try {
      const result = await client.complete({
        messages: [
          { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      });
      const parsed = parseSummaryJson(result.text);
      if (!parsed) {
        onError(new Error('摘要模型输出不是合法的结构化 JSON'));
        return null;
      }
      return mergeSummaries(previous, parsed);
    } catch (err) {
      onError(err);
      return null;
    }
  };
}
