import type { ToolResult } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_QUESTION_CHARS = 2000;
const MAX_OPTION_CHARS = 200;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;

export const askUserTool: ToolDef = {
  name: 'ask_user',
  title: '向用户提问',
  description:
    '当需求存在关键歧义、需要用户做产品决策或确认不可逆操作时，向用户发起一个简短问题并等待回答。' +
    '提供 2~4 个选项时用户可点选，也可自由输入；不要在能自行查证的问题上打断用户。',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '要问用户的问题，一句话说清需要确认什么' },
      options: {
        type: 'array',
        description: '可选的 2~4 个互斥选项；不提供时等待用户自由输入',
      },
    },
    required: ['question'],
  },
  sideEffect: 'read',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 310_000,
  maxOutputBytes: 16 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const question = String(input.question ?? '').trim();
    if (question.length === 0) throw new Error('question 不能为空');
    if (question.length > MAX_QUESTION_CHARS) {
      throw new Error(`question 过长（最多 ${MAX_QUESTION_CHARS} 字符）`);
    }
    let options: string[] | undefined;
    if (input.options !== undefined) {
      if (!Array.isArray(input.options)) throw new Error('options 必须是字符串数组');
      options = input.options.map((item) => String(item).trim()).filter((item) => item.length > 0);
      if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
        throw new Error(`options 数量需在 ${MIN_OPTIONS}~${MAX_OPTIONS} 之间`);
      }
      for (const option of options) {
        if (option.length > MAX_OPTION_CHARS) {
          throw new Error(`单个选项不能超过 ${MAX_OPTION_CHARS} 字符`);
        }
      }
    }
    if (!ctx.askUser) {
      return {
        ok: false,
        summary: '当前会话未配置用户提问处理器，无法等待用户回答',
        content: [],
        retryable: false,
        metrics: resultMetric(startedAt, ''),
      };
    }
    const answer = await ctx.askUser({
      question,
      ...(options ? { options } : {}),
      ...(ctx.toolCallId ? { callId: ctx.toolCallId } : {}),
    });
    const trimmed = answer === null ? '' : answer.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        summary: '用户未回答（已取消或等待超时）',
        content: [],
        retryable: true,
        metrics: resultMetric(startedAt, ''),
      };
    }
    const text = `用户回答：${trimmed}`;
    return {
      ok: true,
      summary: text.slice(0, 200),
      content: [{ type: 'text', text: trimmed }],
      metrics: resultMetric(startedAt, trimmed),
    };
  },
};
