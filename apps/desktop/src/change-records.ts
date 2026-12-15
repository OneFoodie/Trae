import { structuredPatch } from 'diff';
import type { DiffHunk, LoomEvent } from './types.ts';

export interface ChangeRecord {
  id: string;
  line: number;
  added: number;
  deleted: number;
  preview: string;
  removedLines: string[];
  addedLines: string[];
  source: 'draft' | 'agent';
}

export interface FileChangeRecord extends ChangeRecord {
  file: string;
  callId?: string;
}

export type HunkStateMap = Record<string, 'accepted' | 'rejected'>;

export function hunkStateKey(callId: string | undefined, file: string | undefined, index: number): string {
  return `${callId || file || ''}:${index}`;
}

function summarizeHunkLines(
  lines: Array<{ kind: string; text: string }>,
): { added: number; deleted: number; removedLines: string[]; addedLines: string[] } {
  let added = 0;
  let deleted = 0;
  const removedLines: string[] = [];
  const addedLines: string[] = [];
  for (const line of lines) {
    if (line.kind === 'add') {
      added++;
      if (addedLines.length < 3) addedLines.push(line.text);
    } else if (line.kind === 'del') {
      deleted++;
      if (removedLines.length < 3) removedLines.push(line.text);
    }
  }
  return { added, deleted, removedLines, addedLines };
}

function firstChangedLine(newStart: number, lines: Array<{ kind: string }>): number {
  let line = Math.max(1, newStart);
  for (const item of lines) {
    if (item.kind === 'context') {
      line++;
    } else if (item.kind === 'add') {
      return Math.max(1, line);
    } else if (item.kind === 'del') {
      return Math.max(1, line);
    }
  }
  return Math.max(1, newStart);
}

function previewOf(removed: string[], added: string[]): string {
  const raw = added[0] ?? removed[0] ?? '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '(空行)';
  return trimmed.length > 72 ? `${trimmed.slice(0, 72)}…` : trimmed;
}

/** 基于 diff 包计算未保存草稿相对已保存内容的修改记录（按 hunk 分组，带行号与增删统计）。 */
export function buildDraftChangeRecords(before: string, after: string): ChangeRecord[] {
  if (before === after) return [];
  const patch = structuredPatch('a', 'b', before, after, '', '', { context: 2 });
  const records: ChangeRecord[] = [];
  patch.hunks.forEach((hunk, index) => {
    const lines = hunk.lines
      .filter((line) => !line.startsWith('\\'))
      .map((line) => ({
        kind: line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'context',
        text: line.slice(1),
      }));
    const stats = summarizeHunkLines(lines);
    if (stats.added === 0 && stats.deleted === 0) return;
    records.push({
      id: `draft-${index}-${hunk.newStart}`,
      line: firstChangedLine(hunk.newStart, lines),
      added: stats.added,
      deleted: stats.deleted,
      preview: previewOf(stats.removedLines, stats.addedLines),
      removedLines: stats.removedLines,
      addedLines: stats.addedLines,
      source: 'draft',
    });
  });
  return records;
}

/** 将 Agent 编辑事件的 hunk 转为修改记录，用于没有草稿差异时展示最近一次代理修改。 */
export function recordsFromAgentHunks(hunks: DiffHunk[]): ChangeRecord[] {
  const records: ChangeRecord[] = [];
  hunks.forEach((hunk, index) => {
    const stats = summarizeHunkLines(hunk.lines);
    if (stats.added === 0 && stats.deleted === 0) return;
    records.push({
      id: `agent-${index}-${hunk.newStart}`,
      line: firstChangedLine(hunk.newStart, hunk.lines),
      added: stats.added,
      deleted: stats.deleted,
      preview: previewOf(stats.removedLines, stats.addedLines),
      removedLines: stats.removedLines,
      addedLines: stats.addedLines,
      source: 'agent',
    });
  });
  return records;
}

/** 汇总整个会话中 Agent 编辑事件的修改记录（带文件路径与行号，最新在前）。 */
export function collectAgentChangeRecords(
  events: readonly LoomEvent[],
  hunkStates: HunkStateMap = {},
): FileChangeRecord[] {
  const records: FileChangeRecord[] = [];
  let seq = 0;
  for (const ev of events) {
    if (ev.type === 'edit.undone') {
      const data = ev.data ?? {};
      if (data.mode === 'all') {
        records.length = 0;
      } else {
        const restored = new Set(
          Array.isArray(data.restored) ? (data.restored as unknown[]).map(String) : [],
        );
        for (let i = records.length - 1; i >= 0; i--) {
          if (restored.has(records[i]!.file)) records.splice(i, 1);
        }
      }
      continue;
    }
    if (ev.type !== 'edit.proposed') continue;
    const data = ev.data ?? {};
    const file = typeof data.file === 'string' ? data.file : '';
    if (!file) continue;
    const hunks = Array.isArray(data.hunks) ? (data.hunks as DiffHunk[]) : [];
    const callId = typeof data.callId === 'string' ? data.callId : undefined;
    hunks.forEach((hunk, index) => {
      const state = hunkStates[hunkStateKey(callId, file, index)];
      if (state === 'rejected' || state === 'accepted') return;
      const stats = summarizeHunkLines(hunk.lines);
      if (stats.added === 0 && stats.deleted === 0) return;
      records.push({
        id: `agent-${seq++}-${file}-${hunk.newStart}`,
        file,
        ...(callId ? { callId } : {}),
        line: firstChangedLine(hunk.newStart, hunk.lines),
        added: stats.added,
        deleted: stats.deleted,
        preview: previewOf(stats.removedLines, stats.addedLines),
        removedLines: stats.removedLines,
        addedLines: stats.addedLines,
        source: 'agent',
      });
    });
  }
  return records.slice(-80).reverse();
}
