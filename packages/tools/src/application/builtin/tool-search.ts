import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

export const toolSearchTool: ToolDef = {
  name: 'tool_search',
  title: '查找并加载长尾工具',
  description:
    '搜索当前会话未加载的长尾工具（内置扩展工具与已配置的 MCP 工具），返回完整参数 schema 并激活到下一轮对话。' +
    '需要网页抓取、用户澄清、子代理探索、MCP 外部能力时先调用本工具；查询词可为工具名或能力描述，留空列出全部长尾工具。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '能力或工具名关键词，如 fetch 网页、database、jira；留空列出全部' },
    },
  },
  sideEffect: 'read',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 10_000,
  maxOutputBytes: 32 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.toolSearch) {
      return {
        ok: false,
        summary: '当前会话未配置 tool_search 运行环境',
        content: [],
        retryable: false,
        metrics: resultMetric(startedAt, ''),
      };
    }
    const query = String(input.query ?? '').trim();
    const entries = await ctx.toolSearch(query);
    const clipped = truncateUtf8(JSON.stringify({ query, count: entries.length, tools: entries }, null, 2), 32 * 1024);
    const summary =
      entries.length === 0
        ? `未找到匹配的长尾工具${query ? `：${query}` : ''}`
        : `找到 ${entries.length} 个长尾工具${query ? `（${query}）` : ''}，已在下一轮加载其 schema`;
    return {
      ok: true,
      summary,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, clipped.truncated),
    };
  },
};
