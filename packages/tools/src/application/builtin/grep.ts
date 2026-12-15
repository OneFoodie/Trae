import type { ToolResult } from '@loom/protocol';
import { isSensitivePath } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 48 * 1024;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

export const grepTool: ToolDef = {
  name: 'grep',
  title: '内容搜索',
  description:
    '在仓库内按正则搜索文本，输出 文件:行号:内容。用于定位标识符、报错信息、配置项。需要语义相关搜索时改用 search_code（后续版本）。',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则，如 "findByEmail\\\\(|\\\\.id\\\\b"' },
      path: { type: 'string', description: '限定目录，如 src/api，默认工作区根' },
      glob: { type: 'string', description: '文件过滤，如 *.ts' },
      context: { type: 'integer', description: '前后上下文行数，默认 1，范围 0~5' },
    },
    required: ['pattern'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 10000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const pattern = String(input.pattern ?? '');
    if (pattern.length === 0) throw new Error('pattern 不能为空');
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`非法正则: ${msg}`);
    }
    const base = input.path === undefined ? '' : String(input.path);
    const contextLines = Math.min(5, Math.max(0, input.context === undefined ? 1 : Number(input.context)));
    const globFilter = input.glob === undefined ? undefined : globToRegExp(String(input.glob));
    const globHasSlash = input.glob !== undefined && String(input.glob).includes('/');

    const MAX_MATCHES = 100;
    const MAX_FILES = 2000;
    const out: string[] = [];
    let matches = 0;
    let filesWithMatch = 0;
    let scannedFiles = 0;
    let truncated = false;

    for await (const rel of ctx.workspace.walkFiles(base)) {
      if (scannedFiles >= MAX_FILES) {
        truncated = true;
        break;
      }
      if (globFilter) {
        const target = globHasSlash ? rel : (rel.split('/').pop() ?? rel);
        if (!globFilter.test(target)) continue;
      }
      if (isSensitivePath(rel)) continue;
      scannedFiles++;
      let file;
      try {
        file = await ctx.workspace.readText(rel);
      } catch {
        continue;
      }
      if (file.text.includes('\0')) continue;
      const hitIndexes: number[] = [];
      for (let i = 0; i < file.lines.length; i++) {
        if (regex.test(file.lines[i] ?? '')) hitIndexes.push(i);
      }
      if (hitIndexes.length === 0) continue;
      filesWithMatch++;
      const shownLines = new Set<number>();
      for (const idx of hitIndexes) {
        if (matches >= MAX_MATCHES) {
          truncated = true;
          break;
        }
        const from = Math.max(0, idx - contextLines);
        const to = Math.min(file.lines.length - 1, idx + contextLines);
        for (let n = from; n <= to; n++) {
          if (shownLines.has(n)) continue;
          shownLines.add(n);
          const prefix = n === idx ? `${file.relPath}:${n + 1}:` : `${file.relPath}-${n + 1}-`;
          out.push(`${prefix}${file.lines[n] ?? ''}`);
        }
        matches++;
      }
      if (matches >= MAX_MATCHES) {
        truncated = true;
        break;
      }
    }

    const rawText = out.length === 0 ? '（无命中）' : out.join('\n');
    const clipped = truncateUtf8(rawText, MAX_OUTPUT_BYTES);
    const wasTruncated = truncated || clipped.truncated;
    return {
      ok: true,
      summary: `${matches} 处命中，跨 ${filesWithMatch} 个文件${wasTruncated ? '（结果已截断）' : ''}`,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, wasTruncated),
    };
  },
};
