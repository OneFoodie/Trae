import type { ToolResult } from '@loom/protocol';
import { isSensitivePath } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_DEFAULT_LINES = 400;
const MAX_OUTPUT_BYTES = 64 * 1024;

export const readFileTool: ToolDef = {
  name: 'read_file',
  title: '读取文件',
  description:
    '按行区间读取工作区内的文本文件，输出带行号的内容。用于理解代码现状；需要看大文件时用 startLine/endLine 分段读取。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区路径，如 src/api/auth.ts' },
      startLine: { type: 'integer', description: '起始行，1-based，默认 1' },
      endLine: { type: 'integer', description: '结束行，1-based，默认 startLine + 399' },
    },
    required: ['path'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 5000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const rel = String(input.path ?? '');
    if (isSensitivePath(rel)) throw new Error(`禁止读取敏感文件: ${rel}`);
    const file = await ctx.workspace.readText(rel);
    const startLine = input.startLine === undefined ? 1 : Number(input.startLine);
    const rawEnd = input.endLine === undefined ? startLine + MAX_DEFAULT_LINES - 1 : Number(input.endLine);
    if (!Number.isInteger(startLine) || startLine < 1) throw new Error('startLine 必须是 ≥1 的整数');
    if (!Number.isInteger(rawEnd) || rawEnd < startLine) throw new Error('endLine 必须 ≥ startLine');
    const total = file.lines.length;
    const endLine = Math.min(rawEnd, total);
    const slice = file.lines.slice(startLine - 1, endLine);
    const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join('\n');
    const eolNote = file.eolNormalized ? '（原文件为 CRLF，已归一为 LF 展示）' : '';
    const clipped = truncateUtf8(numbered, MAX_OUTPUT_BYTES);
    const summary = `读取 ${file.relPath} 第 ${startLine}-${endLine} 行（共 ${total} 行）${eolNote}${clipped.truncated ? ' · 输出已截断' : ''}`;
    return {
      ok: true,
      summary,
      content: [{ type: 'code', path: file.relPath, startLine, text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, clipped.truncated),
    };
  },
};
