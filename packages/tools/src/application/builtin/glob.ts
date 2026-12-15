import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_MATCHES = 500;

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__DOUBLE_STAR__/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

export const globTool: ToolDef = {
  name: 'glob',
  title: '按模式查找文件',
  description:
    '按 glob 模式查找工作区文件，输出相对路径列表。用于快速定位文件（如 **/*.test.ts、src/**/*.ts）；按文件内容搜索请改用 grep，按语义检索请用 search_code。',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，如 **/*.ts 或 src/**/*.test.ts' },
      path: { type: 'string', description: '限定目录，如 src/api，默认工作区根' },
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
    const pattern = String(input.pattern ?? '').trim();
    if (pattern.length === 0) throw new Error('pattern 不能为空');
    let regex: RegExp;
    try {
      regex = globToRegExp(pattern.replace(/\\/g, '/').replace(/^\.\//, ''));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`非法 glob 模式: ${msg}`);
    }
    const base = input.path === undefined ? '' : String(input.path);
    const matches: string[] = [];
    let truncated = false;
    for await (const rel of ctx.workspace.walkFiles(base)) {
      if (!regex.test(rel)) continue;
      if (matches.length >= MAX_MATCHES) {
        truncated = true;
        break;
      }
      matches.push(rel);
    }
    matches.sort((a, b) => a.localeCompare(b));
    const rawText = matches.length === 0 ? '（无匹配文件）' : matches.join('\n');
    const clipped = truncateUtf8(rawText, MAX_OUTPUT_BYTES);
    const wasTruncated = truncated || clipped.truncated;
    return {
      ok: true,
      summary: `匹配 ${matches.length} 个文件${wasTruncated ? '（结果已截断）' : ''}`,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, wasTruncated),
    };
  },
};
