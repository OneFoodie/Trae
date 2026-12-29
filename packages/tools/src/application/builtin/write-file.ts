import type { ToolResult } from '@loom/protocol';
import { formatHunks } from '@loom/patch';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

export const writeFileTool: ToolDef = {
  name: 'write_file',
  title: '写入文件',
  description:
    '在工作区内写入文本文件：文件不存在则新建，已存在则用完整内容覆盖写入。修改已有文件的局部内容优先使用 edit_file 或 apply_patch；' +
    '需要整文件重写或用 write_file 覆盖已有文件时可直接调用。写入前会做语法校验，失败则不落盘；新建文件可撤销删除，覆盖文件可撤销恢复原内容。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区路径，如 src/utils/format.ts' },
      content: { type: 'string', description: '文件完整内容' },
    },
    required: ['path', 'content'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 15_000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.patch) throw new Error('当前会话未配置 Patch 引擎');
    const { change, created } = await ctx.patch.writeFile(
      String(input.path ?? ''),
      String(input.content ?? ''),
      {
        toolCallId: ctx.toolCallId,
        ...(ctx.patchTags && ctx.patchTags.length > 0 ? { tags: [...ctx.patchTags] } : {}),
      },
    );
    const added = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'add').length,
      0,
    );
    const removed = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'del').length,
      0,
    );
    const diffText = formatHunks(change.hunks);
    const summary = created
      ? `新建 ${change.path}（${added} 行）`
      : change.hunks.length === 0
        ? `写入 ${change.path}：内容未变化`
        : `写入 ${change.path}（+${added} −${removed}）`;
    return {
      ok: true,
      summary,
      content: diffText.length > 0 ? [{ type: 'code', path: change.path, text: diffText }] : [],
      changes: [change],
      metrics: resultMetric(startedAt, diffText),
    };
  },
};
