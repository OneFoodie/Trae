import type { DiffHunk, DiffLine } from '@loom/protocol';
import { PatchError } from './errors.ts';

export interface ParsedPatchFile {
  path: string;
  hunks: DiffHunk[];
}

function cleanPath(raw: string, side: 'a' | 'b'): string {
  const withoutTab = raw.split('\t')[0]!.trim();
  if (withoutTab === '/dev/null') throw new PatchError('暂不支持通过 /dev/null 创建或删除文件');
  const posix = withoutTab.replace(/\\/g, '/').replace(/^\.\//, '');
  const prefix = `${side}/`;
  return posix.startsWith(prefix) ? posix.slice(prefix.length) : posix;
}

/** 解析多文件 unified diff；仅支持 hunk 编辑，不支持文件创建/删除。 */
export function parseUnifiedDiff(patchText: string): ParsedPatchFile[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedPatchFile[] = [];
  let currentFile: ParsedPatchFile | undefined;
  let currentHunk: DiffHunk | undefined;
  let oldPath: string | undefined;

  const finishHunk = (): void => {
    if (currentHunk && currentFile) {
      currentFile.hunks.push(currentHunk);
      currentHunk = undefined;
    }
  };

  const hunkComplete = (hunk: DiffHunk): boolean => {
    let oldSeen = 0;
    let newSeen = 0;
    for (const line of hunk.lines) {
      if (line.kind !== 'add') oldSeen++;
      if (line.kind !== 'del') newSeen++;
    }
    return oldSeen >= hunk.oldLines && newSeen >= hunk.newLines;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('\\ No newline at end of file')) continue;
    const inHunk = currentHunk !== undefined && !hunkComplete(currentHunk);

    if (line.startsWith('@@ ')) {
      if (!currentFile) throw new PatchError('unified diff hunk 前缺少文件头');
      finishHunk();
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) throw new PatchError(`无法解析 hunk 头: ${line}`);
      currentHunk = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      continue;
    }

    if (!inHunk && line.startsWith('--- ')) {
      finishHunk();
      oldPath = cleanPath(line.slice(4), 'a');
      const next = lines[i + 1];
      if (!next || !next.startsWith('+++ ')) {
        throw new PatchError(`unified diff 缺少 +++ 头（第 ${i + 1} 行）`);
      }
      const newPath = cleanPath(next.slice(4), 'b');
      if (oldPath !== newPath) {
        throw new PatchError(`unified diff 重命名/跨文件路径不一致: ${oldPath} vs ${newPath}`);
      }
      currentFile = { path: newPath, hunks: [] };
      files.push(currentFile);
      i++;
      continue;
    }
    if (!inHunk && (line.startsWith('diff --git ') || line.startsWith('index '))) continue;

    if (!currentHunk) continue;
    if (!inHunk) {
      // hunk 已按头部行数读完，忽略 hunk 间的空行等非补丁内容。
      continue;
    }
    if (line.length === 0) {
      // 某些工具会去掉空上下文行前缀，按空上下文行处理。
      currentHunk.lines.push({ kind: 'context', text: '' });
      continue;
    }
    const prefix = line[0];
    if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
      throw new PatchError(`无法识别的补丁行（第 ${i + 1} 行）: ${line.slice(0, 60)}`);
    }
    const kind = prefix === '+' ? 'add' : prefix === '-' ? 'del' : 'context';
    currentHunk.lines.push({ kind, text: line.slice(1) } satisfies DiffLine);
  }
  finishHunk();
  const result = files.filter((f) => f.hunks.length > 0);
  if (result.length === 0) throw new PatchError('未找到有效的 unified diff hunk');
  return result;
}

function matchesAt(lines: string[], start: number, expected: string[], trimEnd: boolean): boolean {
  if (start < 0 || start + expected.length > lines.length) return false;
  for (let i = 0; i < expected.length; i++) {
    const actual = lines[start + i]!;
    const want = expected[i]!;
    if (trimEnd ? actual.trimEnd() !== want.trimEnd() : actual !== want) return false;
  }
  return true;
}

function findMatch(lines: string[], oldBlock: string[], hint: number): { start: number; tolerant: boolean } | null {
  if (oldBlock.length === 0) return { start: Math.max(0, Math.min(hint, lines.length)), tolerant: false };
  const maxStart = lines.length - oldBlock.length;
  for (const trimEnd of [false, true]) {
    for (let distance = 0; distance <= lines.length; distance++) {
      for (const candidate of distance === 0 ? [hint] : [hint - distance, hint + distance]) {
        if (candidate < 0 || candidate > maxStart) continue;
        if (matchesAt(lines, candidate, oldBlock, trimEnd)) return { start: candidate, tolerant: trimEnd };
      }
    }
  }
  return null;
}

/**
 * 应用 hunk：优先精确匹配，失败时允许行尾空白差异与位置偏移；
 * 上下文行保留文件原文（避免顺手改写用户未编辑的行）。
 */
export function applyHunksToContent(content: string, hunks: DiffHunk[]): { content: string; applied: DiffHunk[] } {
  const lines = content.split('\n');
  let offset = 0;
  const applied: DiffHunk[] = [];
  for (const hunk of hunks) {
    const oldBlock = hunk.lines.filter((l) => l.kind !== 'add').map((l) => l.text);
    const hint = Math.max(0, hunk.oldStart - 1 + offset);
    const match = findMatch(lines, oldBlock, hint);
    if (!match) {
      const preview = oldBlock.slice(0, 2).join(' | ').slice(0, 120);
      throw new PatchError(`hunk 上下文不匹配（原位置第 ${hunk.oldStart} 行附近）：${preview}`);
    }
    const replacement: string[] = [];
    let oldIdx = 0;
    for (const line of hunk.lines) {
      if (line.kind === 'context') {
        replacement.push(lines[match.start + oldIdx] ?? line.text);
        oldIdx++;
      } else if (line.kind === 'del') {
        oldIdx++;
      } else {
        replacement.push(line.text);
      }
    }
    lines.splice(match.start, oldBlock.length, ...replacement);
    offset += replacement.length - oldBlock.length;
    applied.push(hunk);
  }
  return { content: lines.join('\n'), applied };
}
