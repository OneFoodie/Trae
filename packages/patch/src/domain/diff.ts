import { structuredPatch } from 'diff';
import type { DiffHunk, DiffLine } from '@loom/protocol';

export function formatHunks(hunks: DiffHunk[]): string {
  return hunks
    .flatMap((hunk) => [
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      ...hunk.lines.map(
        (line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`,
      ),
    ])
    .join('\n');
}

/** 基于 diff 包生成结构化 hunk 列表，供事件、UI 与审阅使用。 */
export function computeHunks(before: string, after: string, context = 3): DiffHunk[] {
  if (before === after) return [];
  const patch = structuredPatch('a', 'b', before, after, '', '', { context });
  return patch.hunks.map((hunk) => ({
    oldStart: hunk.oldStart,
    oldLines: hunk.oldLines,
    newStart: hunk.newStart,
    newLines: hunk.newLines,
    lines: hunk.lines
      .filter((line) => !line.startsWith('\\ No newline at end of file'))
      .map((line): DiffLine => {
        const prefix = line[0];
        const kind = prefix === '+' ? 'add' : prefix === '-' ? 'del' : 'context';
        return { kind, text: line.slice(1) };
      }),
  }));
}
