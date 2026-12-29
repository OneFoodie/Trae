import type { ToolResult } from '@loom/protocol';
import { formatHunks } from '@loom/patch';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

export const applyPatchTool: ToolDef = {
  name: 'apply_patch',
  title: '批量应用补丁',
  description:
    '应用标准 unified diff（多文件批量修改）。适合跨文件的大规模机械改动；任一文件的上下文不匹配或语法校验失败时整批不落盘。',
  inputSchema: {
    type: 'object',
    properties: {
      patch: { type: 'string', description: '标准 unified diff 文本（含 ---/+++ 与 @@ hunk 头）' },
    },
    required: ['patch'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 20_000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.patch) throw new Error('当前会话未配置 Patch 引擎');
    const changes = await ctx.patch.applyPatch(String(input.patch ?? ''), {
      toolCallId: ctx.toolCallId,
      ...(ctx.patchTags && ctx.patchTags.length > 0 ? { tags: [...ctx.patchTags] } : {}),
    });
    const diffText = changes
      .flatMap((change) => [`# ${change.path}`, formatHunks(change.hunks)])
      .join('\n');
    const files = changes.map((c) => c.path).join(', ');
    return {
      ok: true,
      summary: `应用补丁：${changes.length} 个文件（${files}）`,
      content: diffText.length > 0 ? [{ type: 'text', text: diffText }] : [],
      changes,
      metrics: resultMetric(startedAt, diffText),
    };
  },
};
