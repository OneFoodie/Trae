import type { ToolResult } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 48 * 1024;

export const searchCodeTool: ToolDef = {
  name: 'search_code',
  title: '代码检索',
  description:
    '混合代码检索：词法匹配 + tree-sitter 符号结构 + 调用图扩一跳 + 语义近似，按相关度返回代码块。' +
    '用于定位函数/类/实现位置；需要精确正则文本匹配时改用 grep。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '自然语言或标识符，如 "登录校验 verifyPassword"' },
      limit: { type: 'integer', description: '返回数量，1~20，默认 8' },
      path: { type: 'string', description: '限定目录，如 src/api，可选' },
    },
    required: ['query'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 15_000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.search) throw new Error('当前会话未配置代码索引');
    const query = String(input.query ?? '').trim();
    if (query.length === 0) throw new Error('query 不能为空');
    const limit = input.limit === undefined ? 8 : Math.min(20, Math.max(1, Number(input.limit)));
    const results = await ctx.search.search(query, {
      limit,
      ...(typeof input.path === 'string' && input.path.length > 0 ? { path: input.path } : {}),
    });
    if (results.length === 0) {
      const text = '（无命中）';
      return {
        ok: true,
        summary: '未找到相关代码块',
        content: [{ type: 'text', text }],
        metrics: resultMetric(startedAt, text),
      };
    }
    const text = results
      .map((result, index) => {
        const snippet = result.text
          .split('\n')
          .slice(0, 8)
          .map((line) => `   ${line}`)
          .join('\n');
        return `${index + 1}. ${result.path}:${result.startLine}-${result.endLine} [${result.kind} ${result.symbol}] score=${result.score} (${result.reason})\n${snippet}`;
      })
      .join('\n\n');
    const top = results[0]!;
    return {
      ok: true,
      summary: `检索到 ${results.length} 个相关代码块（top: ${top.path}:${top.startLine} ${top.symbol}）`,
      content: [{ type: 'text', text }],
      metrics: resultMetric(startedAt, text),
    };
  },
};
