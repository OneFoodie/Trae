import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RecentWorkspace } from '../domain/workspace-history.ts';

export const MAX_RECENT_WORKSPACES = 10;

interface StoredEntry {
  path: string;
  lastUsedAt: number;
}

function comparable(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function parseEntries(raw: unknown): StoredEntry[] {
  const source = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as { workspaces?: unknown }).workspaces)
      ? ((raw as { workspaces: unknown[] }).workspaces)
      : [];
  const entries: StoredEntry[] = [];
  for (const item of source) {
    if (typeof item === 'string' && item.trim().length > 0) {
      entries.push({ path: item, lastUsedAt: 0 });
      continue;
    }
    if (item === null || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.path !== 'string' || row.path.trim().length === 0) continue;
    entries.push({
      path: row.path,
      lastUsedAt: typeof row.lastUsedAt === 'number' ? row.lastUsedAt : 0,
    });
  }
  return entries;
}

/** 最近工程目录存储：每次启动都重新选择目录，最近列表用于快速进入。 */
export class WorkspaceHistoryStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly maxEntries: number = MAX_RECENT_WORKSPACES,
  ) {}

  private async readEntries(): Promise<StoredEntry[]> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      return parseEntries(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  private async writeEntries(entries: StoredEntry[]): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
    );
    const content = `${JSON.stringify({ workspaces: entries }, null, 2)}\n`;
    try {
      await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  async list(): Promise<RecentWorkspace[]> {
    const entries = await this.readEntries();
    const unique: StoredEntry[] = [];
    const seen = new Set<string>();
    for (const entry of [...entries].sort((a, b) => b.lastUsedAt - a.lastUsedAt)) {
      const key = comparable(entry.path);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(entry);
    }
    const result: RecentWorkspace[] = [];
    for (const entry of unique.slice(0, this.maxEntries)) {
      const resolved = path.resolve(entry.path);
      result.push({
        path: resolved,
        name: path.basename(resolved) || resolved,
        exists: await isDirectory(resolved),
        lastUsedAt: entry.lastUsedAt,
      });
    }
    return result;
  }

  async record(target: string): Promise<void> {
    const resolved = path.resolve(target);
    const key = comparable(resolved);
    const run = async (): Promise<void> => {
      const entries = await this.readEntries();
      const next = entries.filter((entry) => comparable(entry.path) !== key);
      next.unshift({ path: resolved, lastUsedAt: Date.now() });
      await this.writeEntries(next.slice(0, this.maxEntries));
    };
    this.writeChain = this.writeChain.then(run).catch((err) => {
      console.error('[ui][workspace] 保存最近目录失败:', err instanceof Error ? err.message : String(err));
    });
    await this.writeChain;
  }
}
