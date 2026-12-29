import type { ToolResult } from '@loom/protocol';
import { formatHunks } from '@loom/patch';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

export const editFileTool: ToolDef = {
  name: 'edit_file',
  title: '编辑文件',
  description:
    '在已有文件中做精确文本替换。用于修改已存在的源码；old_string 必须包含足够上下文（3~5 行）且唯一匹配，' +
    '匹配到多处时请设置 replace_all 或提供更多上下文。写入前会做语法校验，失败则不改动文件；每次修改都可撤销。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区路径，如 src/api/auth.ts' },
      old_string: { type: 'string', description: '要被替换的原文（必须唯一匹配）' },
      new_string: { type: 'string', description: '替换后的文本' },
      replace_all: { type: 'boolean', description: '是否替换全部匹配，默认 false' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 15_000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.patch) throw new Error('当前会话未配置 Patch 引擎');
    const change = await ctx.patch.editFile(
      String(input.path ?? ''),
      [
        {
          oldText: String(input.old_string ?? ''),
          newText: String(input.new_string ?? ''),
          replaceAll: input.replace_all === true,
        },
      ],
      {
        toolCallId: ctx.toolCallId,
        ...(ctx.patchTags && ctx.patchTags.length > 0 ? { tags: [...ctx.patchTags] } : {}),
      },
    );
    const added = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((l) => l.kind === 'add').length,
      0,
    );
    const removed = change.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((l) => l.kind === 'del').length,
      0,
    );
    const diffText = formatHunks(change.hunks);
    const summary =
      change.hunks.length === 0
        ? `编辑 ${change.path}：内容未变化`
        : `编辑 ${change.path}（+${added} −${removed}）`;
    return {
      ok: true,
      summary,
      content: diffText.length > 0 ? [{ type: 'code', path: change.path, text: diffText }] : [],
      changes: [change],
      metrics: resultMetric(startedAt, diffText),
    };
  },
};
