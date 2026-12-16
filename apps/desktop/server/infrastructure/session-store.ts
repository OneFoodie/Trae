import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import {
  DEFAULT_SESSION_TITLE,
  isValidSessionId,
  normalizeSessionMeta,
  validateSessionTitle,
  type SessionMeta,
} from '../domain/sessions.ts';

async function writeAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * 会话历史元数据存储：每个会话一个 `<id>.json`，事件流写在同目录 `<id>.jsonl`。
 * 元数据写入原子化；损坏的元数据文件会被忽略并告警，不影响其他会话。
 */
export class SessionStore {
  private readonly warned = new Set<string>();

  constructor(readonly dir: string) {}

  metaPath(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  eventsPathFor(id: string): string {
    if (!isValidSessionId(id)) throw new Error('非法会话 ID');
    return path.join(this.dir, `${id}.jsonl`);
  }

  async list(workspaceRoot?: string): Promise<SessionMeta[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const targetRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
    const result: SessionMeta[] = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      if (!isValidSessionId(id)) continue;
      const meta = await this.get(id, { warn: true });
      if (!meta) continue;
      if (targetRoot !== undefined && path.resolve(meta.workspaceRoot) !== targetRoot) continue;
      result.push(meta);
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return result;
  }

  async get(id: string, options: { warn?: boolean } = {}): Promise<SessionMeta | null> {
    if (!isValidSessionId(id)) return null;
    let raw: string;
    try {
      raw = await fs.readFile(this.metaPath(id), 'utf8');
    } catch {
      return null;
    }
    try {
      return normalizeSessionMeta(JSON.parse(raw) as unknown, id);
    } catch {
      if (options.warn !== false && !this.warned.has(id)) {
        this.warned.add(id);
        console.warn(`[ui][sessions] 忽略损坏的会话元数据: ${id}`);
      }
      return null;
    }
  }

  async create(input: { workspaceRoot: string; title?: string; id?: string }): Promise<SessionMeta> {
    const now = Date.now();
    let id = input.id !== undefined && isValidSessionId(input.id) ? input.id : '';
    if (id.length === 0) {
      for (let attempt = 0; attempt < 5 && id.length === 0; attempt++) {
        const candidate = `ui-${now.toString(36)}-${randomBytes(3).toString('hex')}`;
        if (!(await this.exists(candidate))) id = candidate;
      }
    }
    if (id.length === 0) throw new Error('无法生成唯一会话 ID');
    if (await this.exists(id)) throw new Error('会话 ID 已存在');
    const title = input.title !== undefined ? validateSessionTitle(input.title) : DEFAULT_SESSION_TITLE;
    const meta: SessionMeta = {
      id,
      title,
      titleSource: input.title !== undefined ? 'custom' : 'default',
      createdAt: now,
      updatedAt: now,
      workspaceRoot: path.resolve(input.workspaceRoot),
    };
    await this.save(meta);
    return meta;
  }

  async save(meta: SessionMeta): Promise<void> {
    if (!isValidSessionId(meta.id)) throw new Error('非法会话 ID');
    const normalized = normalizeSessionMeta(meta, meta.id);
    if (!normalized) throw new Error('会话元数据不合法');
    await writeAtomic(this.metaPath(meta.id), `${JSON.stringify(normalized, null, 2)}\n`);
  }

  /** 原子重写某会话的事件流（用于编辑重发/重新生成/分支等截断场景）。 */
  async rewriteEvents(id: string, events: readonly AnyLoomEvent[]): Promise<void> {
    if (!isValidSessionId(id)) throw new Error('非法会话 ID');
    const eventsPath = this.eventsPathFor(id);
    const content = events.map((event) => JSON.stringify(event)).join('\n');
    await writeAtomic(eventsPath, content.length > 0 ? `${content}\n` : '');
    await fs.unlink(`${eventsPath}.1`).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }

  /** 读取会话事件流（含轮转段），跳过损坏行并按 seq 排序。 */
  async readEvents(id: string): Promise<AnyLoomEvent[]> {
    if (!isValidSessionId(id)) return [];
    const eventsPath = this.eventsPathFor(id);
    const events: AnyLoomEvent[] = [];
    for (const file of [`${eventsPath}.1`, eventsPath]) {
      let raw: string;
      try {
        raw = await fs.readFile(file, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split('\n')) {
        if (line.trim().length === 0) continue;
        try {
          const parsed = JSON.parse(line) as AnyLoomEvent;
          if (typeof parsed.seq === 'number') events.push(parsed);
        } catch {
          // 崩溃可能留下半行，跳过损坏行。
        }
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  async remove(id: string): Promise<boolean> {
    if (!isValidSessionId(id)) return false;
    const existed = await this.exists(id);
    const eventsPath = this.eventsPathFor(id);
    for (const target of [this.metaPath(id), eventsPath, `${eventsPath}.1`]) {
      await fs.unlink(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
    return existed;
  }

  private async exists(id: string): Promise<boolean> {
    try {
      await fs.access(this.metaPath(id));
      return true;
    } catch {
      return false;
    }
  }
}
