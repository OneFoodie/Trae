import type { ToolResult } from '@loom/protocol';
import { isSensitivePath } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

export const listDirTool: ToolDef = {
  name: 'list_dir',
  title: '列目录',
  description: '树状列出工作区目录，忽略 .git / node_modules 等生成目录。用于了解项目结构。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区目录，默认根目录' },
      depth: { type: 'integer', description: '递归深度，1~3，默认 2' },
    },
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 5000,
  maxOutputBytes: 32 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const base = input.path === undefined ? '' : String(input.path);
    const depth = Math.min(3, Math.max(1, input.depth === undefined ? 2 : Number(input.depth)));
    const lines: string[] = [];
    let count = 0;
    const MAX_ENTRIES = 300;

    const walk = async (rel: string, level: number): Promise<void> => {
      const entries = await ctx.workspace.listDir(rel);
      for (const entry of entries) {
        if (isSensitivePath(entry.relPath) || isSensitivePath(entry.name)) continue;
        if (count >= MAX_ENTRIES) return;
        count++;
        const indent = '  '.repeat(level);
        lines.push(`${indent}${entry.kind === 'dir' ? '▸' : '·'} ${entry.name}${entry.kind === 'dir' ? '/' : ''}`);
        if (entry.kind === 'dir' && level + 1 < depth) await walk(entry.relPath, level + 1);
      }
    };
    await walk(base, 0);
    if (count === 0) lines.push('（空目录）');
    if (count >= MAX_ENTRIES) lines.push(`…（结果超过 ${MAX_ENTRIES} 条，已截断）`);
    const text = lines.join('\n');
    const where = base === '' ? '工作区' : base;
    return {
      ok: true,
      summary: `列出 ${where} 的 ${count} 个条目（深度 ${depth}）`,
      content: [{ type: 'text', text }],
      metrics: resultMetric(startedAt, text, count >= MAX_ENTRIES),
    };
  },
};
