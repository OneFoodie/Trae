import type { ToolResult } from '@loom/protocol';
import { formatHunks } from '@loom/patch';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

export const writeFileTool: ToolDef = {
  name: 'write_file',
  title: '新建文件',
  description:
    '在工作区内新建文本文件并写入完整内容。仅用于创建尚不存在的文件；修改已有文件请使用 edit_file 或 apply_patch，' +
    '不要用 write_file 整文件重写。写入前会做语法校验，失败则不落盘；创建的文件可通过撤销整文件删除。',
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
    const change = await ctx.patch.createFile(
      String(input.path ?? ''),
      String(input.content ?? ''),
      { toolCallId: ctx.toolCallId },
    );
    const added = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === 'add').length,
      0,
    );
    const diffText = formatHunks(change.hunks);
    const summary = `新建 ${change.path}（${added} 行）`;
    return {
      ok: true,
      summary,
      content: diffText.length > 0 ? [{ type: 'code', path: change.path, text: diffText }] : [],
      changes: [change],
      metrics: resultMetric(startedAt, diffText),
    };
  },
};
