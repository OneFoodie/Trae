import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

export const readArtifactTool: ToolDef = {
  name: 'read_artifact',
  title: '回取外置内容',
  description:
    '读取此前被外置为 artifact 的大块工具输出。当工具结果提示"已外置为 art-x"时，用本工具按 id 回取完整内容。',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'artifact id，如 art-1' },
    },
    required: ['id'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 2000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const id = String(input.id ?? '');
    if (!ctx.artifacts) throw new Error('当前会话没有 artifact 存储');
    const raw = ctx.artifacts.get(id);
    if (raw === undefined) throw new Error(`artifact 不存在或已淘汰: ${id}`);
    const clipped = truncateUtf8(raw, MAX_OUTPUT_BYTES);
    const bytes = Buffer.byteLength(raw, 'utf8');
    return {
      ok: true,
      summary: `读取 ${id}（${bytes} bytes）${clipped.truncated ? ' · 输出已截断' : ''}`,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, clipped.truncated),
    };
  },
};
