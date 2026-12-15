import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Workspace } from '@loom/sandbox';
import type { RawFileChange, UndoAllResult, UndoResult } from '../domain/patch-types.ts';

interface ManifestChange {
  path: string;
  beforeBlob: string | null;
  afterBlob: string | null;
  beforeHash: string;
  afterHash: string;
}

interface Manifest {
  id: string;
  toolCallId: string;
  createdAt: number;
  changes: ManifestChange[];
}

export function hashNormalized(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function atomicWriteFile(absPath: string, content: string): void {
  mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.loom-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, absPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * 影子仓库：记录 Agent 触碰过的文件的前后内容，用于精确撤销。
 * 撤销前校验当前文件哈希，若用户已手改则跳过，避免覆盖用户改动。
 */
export class ShadowRepo {
  readonly dir: string;
  private readonly objectsDir: string;
  private readonly checkpointsDir: string;
  private lastCreatedAt = 0;

  constructor(
    private readonly workspace: Workspace,
    shadowDir?: string,
  ) {
    this.dir = shadowDir ? path.resolve(shadowDir) : path.join(workspace.root, '.loom', 'shadow');
    this.objectsDir = path.join(this.dir, 'objects');
    this.checkpointsDir = path.join(this.dir, 'checkpoints');
  }

  record(toolCallId: string, changes: RawFileChange[]): string | null {
    if (changes.length === 0) return null;
    mkdirSync(this.objectsDir, { recursive: true });
    mkdirSync(this.checkpointsDir, { recursive: true });
    // 单调递增时间戳，保证同一毫秒内多个检查点的文件名顺序与创建顺序一致。
    const createdAt = Math.max(Date.now(), this.lastCreatedAt + 1);
    this.lastCreatedAt = createdAt;
    const id = `${String(createdAt).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
    const manifest: Manifest = {
      id,
      toolCallId,
      createdAt,
      changes: changes.map((change) => ({
        path: change.path,
        beforeBlob: this.writeBlob(change.beforeRaw),
        afterBlob: this.writeBlob(change.afterRaw),
        beforeHash: change.beforeHash,
        afterHash: change.afterHash,
      })),
    };
    atomicWriteFile(path.join(this.checkpointsDir, `${id}.json`), JSON.stringify(manifest, null, 2));
    return id;
  }

  remove(checkpointId: string): void {
    rmSync(path.join(this.checkpointsDir, `${checkpointId}.json`), { force: true });
  }

  undoLast(): UndoResult {
    const ids = this.listCheckpointIds();
    const latest = ids.at(-1);
    if (!latest) return { restored: [], skipped: [] };
    const manifestPath = path.join(this.checkpointsDir, `${latest}.json`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
    const restored: string[] = [];
    const skipped: string[] = [];
    const remaining: ManifestChange[] = [];

    for (const change of manifest.changes) {
      const rel = this.workspace.normalizeInput(change.path);
      const abs = path.join(this.workspace.root, ...rel.split('/'));
      const currentRaw = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
      const currentHash = currentRaw === null ? null : hashNormalized(currentRaw);
      // afterBlob 为 null 表示操作后文件不存在（delete_file），应比较 null 而不是空文件哈希。
      const expectedHash = change.afterBlob === null ? null : change.afterHash;
      if (currentHash !== expectedHash) {
        skipped.push(rel);
        remaining.push(change);
        continue;
      }
      if (change.beforeBlob === null) {
        rmSync(abs, { force: true });
      } else {
        atomicWriteFile(abs, this.readBlob(change.beforeBlob));
      }
      restored.push(rel);
    }

    if (remaining.length === 0) {
      this.remove(latest);
    } else {
      atomicWriteFile(
        manifestPath,
        JSON.stringify({ ...manifest, changes: remaining }, null, 2),
      );
    }
    return { restored, skipped, checkpointId: latest };
  }

  undoAll(): UndoAllResult {
    const restored = new Set<string>();
    const skipped = new Set<string>();
    let checkpoints = 0;
    while (true) {
      const result = this.undoLast();
      if (!result.checkpointId) break;
      checkpoints++;
      for (const file of result.restored) restored.add(file);
      for (const file of result.skipped) skipped.add(file);
      if (result.restored.length === 0) break;
    }
    return { restored: [...restored], skipped: [...skipped], checkpoints };
  }

  private listCheckpointIds(): string[] {
    if (!existsSync(this.checkpointsDir)) return [];
    return readdirSync(this.checkpointsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
  }

  private writeBlob(content: string | null): string | null {
    if (content === null) return null;
    const id = createHash('sha256').update(content, 'utf8').digest('hex');
    const file = path.join(this.objectsDir, id);
    if (!existsSync(file)) atomicWriteFile(file, content);
    return id;
  }

  private readBlob(id: string): string {
    return readFileSync(path.join(this.objectsDir, id), 'utf8');
  }
}
