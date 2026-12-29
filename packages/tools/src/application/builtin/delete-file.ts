import type { ToolResult } from '@loom/protocol';
import { formatHunks } from '@loom/patch';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

export const deleteFileTool: ToolDef = {
  name: 'delete_file',
  title: '删除文件',
  description:
    '删除工作区内的一个普通文件。仅支持文件，不能删除目录或符号链接；操作进入 Patch 引擎影子仓库，可通过撤销恢复。' +
    '禁止删除 .env / 密钥等敏感文件；修改或清理代码前先确认目标路径。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区的文件路径，如 src/legacy.ts' },
    },
    required: ['path'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 15_000,
  maxOutputBytes: 16 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const rel = String(input.path ?? '').trim();
    if (rel.length === 0) throw new Error('path 不能为空');
    if (!ctx.patch) throw new Error('当前会话未配置 Patch 引擎');
    const change = await ctx.patch.deleteFile(rel, {
      toolCallId: ctx.toolCallId,
      ...(ctx.patchTags && ctx.patchTags.length > 0 ? { tags: [...ctx.patchTags] } : {}),
    });
    const removed = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'del').length,
      0,
    );
    const diffText = formatHunks(change.hunks);
    return {
      ok: true,
      summary: `删除 ${change.path}（-${removed} 行）`,
      content: [{ type: 'text', text: diffText.slice(0, 4000) }],
      changes: [change],
      metrics: resultMetric(startedAt, diffText),
    };
  },
};
