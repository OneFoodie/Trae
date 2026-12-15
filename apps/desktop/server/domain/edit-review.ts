import type { DiffHunk } from '@loom/protocol';

/** 校验编辑审阅接口提交的 hunk 结构，防止非法数据进入补丁引擎。 */
export function isValidHunkPayload(hunk: unknown): hunk is DiffHunk {
  if (hunk === undefined || hunk === null || typeof hunk !== 'object') return false;
  const item = hunk as {
    oldStart?: unknown;
    oldLines?: unknown;
    newStart?: unknown;
    newLines?: unknown;
    lines?: unknown;
  };
  return (
    Number.isInteger(item.oldStart) &&
    Number.isInteger(item.oldLines) &&
    Number.isInteger(item.newStart) &&
    Number.isInteger(item.newLines) &&
    Array.isArray(item.lines) &&
    item.lines.every(
      (line) =>
        line !== null &&
        typeof line === 'object' &&
        ['context', 'add', 'del'].includes((line as { kind?: string }).kind ?? '') &&
        typeof (line as { text?: unknown }).text === 'string',
    )
  );
}

export const MAX_MEMORY_BYTES = 64 * 1024;

/** 项目记忆写盘前的规范化（统一 LF）。 */
export function normalizeMemoryContent(content: string): string {
  return content.replace(/\r\n/g, '\n');
}
