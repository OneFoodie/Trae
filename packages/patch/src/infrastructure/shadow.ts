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
import type {
  RawFileChange,
  ShadowRecordMeta,
  ShadowSnapshot,
  UndoAllResult,
  UndoPreview,
  UndoResult,
  UndoSetResult,
} from '../domain/patch-types.ts';

interface ManifestChange {
  path: string;
  beforeBlob: string | null;
  afterBlob: string | null;
  beforeHash: string;
  afterHash: string;
}

interface Manifest {
  id: string;
  /** 单调递增的检查点序号：snapshotAt/restoreSnapshot 与回滚代次基于此序号。 */
  seq: number;
  toolCallId: string;
  createdAt: number;
  tags?: string[];
  label?: string;
  changes: ManifestChange[];
}

interface PlannedUndo {
  /** 每个待恢复路径的最终目标内容 blob（null 表示删除文件）。 */
  target: Map<string, string | null>;
  conflicts: string[];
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
 * 撤销前校验当前文件哈希，若用户已手改则跳过，避免覆盖用户改动；
 * 批量撤销/快照恢复采用先校验后写入的原子语义，任一冲突则整体不落盘。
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

  record(toolCallId: string, changes: RawFileChange[], meta?: ShadowRecordMeta): string | null {
    if (changes.length === 0) return null;
    mkdirSync(this.objectsDir, { recursive: true });
    mkdirSync(this.checkpointsDir, { recursive: true });
    // 单调递增时间戳，保证同一毫秒内多个检查点的文件名顺序与创建顺序一致。
    const createdAt = Math.max(Date.now(), this.lastCreatedAt + 1);
    this.lastCreatedAt = createdAt;
    const id = `${String(createdAt).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
    const seq = this.currentSeq() + 1;
    const tags = meta?.tags
      ? [...new Set(meta.tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))]
      : [];
    const manifest: Manifest = {
      id,
      seq,
      toolCallId,
      createdAt,
      ...(tags.length > 0 ? { tags } : {}),
      ...(meta?.label ? { label: meta.label } : {}),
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
    const manifests = this.loadManifests();
    const latest = manifests.at(-1);
    if (!latest) return { restored: [], skipped: [] };
    const manifestPath = path.join(this.checkpointsDir, `${latest.id}.json`);
    const restored: string[] = [];
    const skipped: string[] = [];
    const remaining: ManifestChange[] = [];

    for (const change of latest.changes) {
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
      this.remove(latest.id);
    } else {
      atomicWriteFile(
        manifestPath,
        JSON.stringify({ ...latest, changes: remaining }, null, 2),
      );
    }
    return { restored, skipped, checkpointId: latest.id };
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

  findByTag(tag: string): string[] {
    const wanted = tag.trim();
    if (wanted.length === 0) return [];
    return this.loadManifests()
      .filter((manifest) => manifest.tags?.includes(wanted))
      .map((manifest) => manifest.id);
  }

  currentSeq(): number {
    const manifests = this.loadManifests();
    return manifests.at(-1)?.seq ?? 0;
  }

  previewUndo(checkpointIds: readonly string[]): UndoPreview {
    const wanted = new Set(checkpointIds);
    const manifests = this.loadManifests();
    const selected = manifests.filter((manifest) => wanted.has(manifest.id));
    if (selected.length === 0) {
      return { ok: true, files: [], conflicts: [], checkpoints: 0 };
    }
    const plan = this.planUndo(manifests, selected);
    return {
      ok: plan.conflicts.length === 0,
      files: [...plan.target.keys()].sort(),
      conflicts: plan.conflicts.sort(),
      checkpoints: selected.length,
    };
  }

  undoSet(checkpointIds: readonly string[]): UndoSetResult {
    const wanted = new Set(checkpointIds);
    const manifests = this.loadManifests();
    const selected = manifests.filter((manifest) => wanted.has(manifest.id));
    if (selected.length === 0) {
      return { ok: true, restored: [], skipped: [], conflicts: [] };
    }
    const plan = this.planUndo(manifests, selected);
    if (plan.conflicts.length > 0) {
      return { ok: false, restored: [], skipped: [], conflicts: plan.conflicts.sort() };
    }
    const restored: string[] = [];
    for (const [rel, blob] of plan.target) {
      this.applyFileState(rel, blob);
      restored.push(rel);
    }
    for (const manifest of selected) this.remove(manifest.id);
    return { ok: true, restored: restored.sort(), skipped: [], conflicts: [] };
  }

  snapshotAt(seq: number): ShadowSnapshot {
    return this.computeSnapshot(this.loadManifests(), seq);
  }

  previewRestoreSnapshot(seq: number): UndoPreview {
    const manifests = this.loadManifests();
    const target = this.computeSnapshot(manifests, seq);
    const conflicts = this.validateSnapshot(manifests, target);
    const dropped = manifests.filter((manifest) => manifest.seq > seq).length;
    return {
      ok: conflicts.length === 0,
      files: target.files.map((file) => file.path).sort(),
      conflicts: conflicts.sort(),
      checkpoints: dropped,
    };
  }

  restoreSnapshot(seq: number): UndoSetResult {
    const manifests = this.loadManifests();
    const target = this.computeSnapshot(manifests, seq);
    const conflicts = this.validateSnapshot(manifests, target);
    if (conflicts.length > 0) {
      return { ok: false, restored: [], skipped: [], conflicts: conflicts.sort() };
    }
    const restored: string[] = [];
    for (const file of target.files) {
      const currentRaw = this.readRaw(file.path);
      const targetRaw = file.blob === null ? null : this.readBlob(file.blob);
      if (currentRaw === targetRaw) continue;
      this.applyFileState(file.path, file.blob);
      restored.push(file.path);
    }
    for (const manifest of manifests) {
      if (manifest.seq > seq) this.remove(manifest.id);
    }
    return { ok: true, restored: restored.sort(), skipped: [], conflicts: [] };
  }

  private planUndo(manifests: readonly Manifest[], selected: readonly Manifest[]): PlannedUndo {
    const byPath = new Map<string, ManifestChange[]>();
    for (const manifest of selected) {
      for (const change of manifest.changes) {
        const rel = this.workspace.normalizeInput(change.path);
        const list = byPath.get(rel) ?? [];
        list.push(change);
        byPath.set(rel, list);
      }
    }
    // selected 按 manifest 序号升序排列，因此每个路径的变更序列也按时间升序。
    const target = new Map<string, string | null>();
    const conflicts: string[] = [];
    for (const [rel, changes] of byPath) {
      const currentRaw = this.readRaw(rel);
      const currentHash = currentRaw === null ? null : hashNormalized(currentRaw);
      const last = changes[changes.length - 1]!;
      const expectedHash = last.afterBlob === null ? null : last.afterHash;
      if (currentHash !== expectedHash) {
        conflicts.push(rel);
        continue;
      }
      let chainOk = true;
      for (let i = 0; i < changes.length - 1; i++) {
        const earlier = changes[i]!;
        const later = changes[i + 1]!;
        const sameState =
          earlier.afterBlob === null
            ? later.beforeBlob === null
            : later.beforeBlob !== null && earlier.afterHash === later.beforeHash;
        if (!sameState) {
          chainOk = false;
          break;
        }
      }
      if (!chainOk) {
        conflicts.push(rel);
        continue;
      }
      target.set(rel, changes[0]!.beforeBlob);
    }
    return { target, conflicts };
  }

  private computeSnapshot(manifests: readonly Manifest[], seq: number): ShadowSnapshot {
    const state = new Map<string, string | null>();
    for (const manifest of manifests) {
      if (manifest.seq > seq) continue;
      for (const change of manifest.changes) {
        state.set(this.workspace.normalizeInput(change.path), change.afterBlob);
      }
    }
    // 对只在 seq 之后才首次触碰的路径，快照点状态等于其首次变更前的状态。
    for (const manifest of manifests) {
      if (manifest.seq <= seq) continue;
      for (const change of manifest.changes) {
        const rel = this.workspace.normalizeInput(change.path);
        if (!state.has(rel)) state.set(rel, change.beforeBlob);
      }
    }
    return {
      seq,
      files: [...state.entries()]
        .map(([rel, blob]) => ({ path: rel, blob }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  private validateSnapshot(manifests: readonly Manifest[], target: ShadowSnapshot): string[] {
    const expected = new Map<string, { blob: string | null; hash: string }>();
    for (const manifest of manifests) {
      for (const change of manifest.changes) {
        const rel = this.workspace.normalizeInput(change.path);
        expected.set(
          rel,
          change.afterBlob === null
            ? { blob: null, hash: '' }
            : { blob: change.afterBlob, hash: change.afterHash },
        );
      }
    }
    const conflicts: string[] = [];
    for (const file of target.files) {
      const currentRaw = this.readRaw(file.path);
      const currentHash = currentRaw === null ? null : hashNormalized(currentRaw);
      const record = expected.get(file.path);
      if (!record || record.blob === null) {
        if (currentHash !== null) conflicts.push(file.path);
        continue;
      }
      if (currentHash !== record.hash) conflicts.push(file.path);
    }
    return conflicts;
  }

  private applyFileState(rel: string, blob: string | null): void {
    const abs = path.join(this.workspace.root, ...rel.split('/'));
    if (blob === null) {
      rmSync(abs, { force: true });
    } else {
      atomicWriteFile(abs, this.readBlob(blob));
    }
  }

  private readRaw(rel: string): string | null {
    const abs = path.join(this.workspace.root, ...rel.split('/'));
    return existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  }

  private loadManifests(): Manifest[] {
    if (!existsSync(this.checkpointsDir)) return [];
    const ids = readdirSync(this.checkpointsDir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
    const manifests: Manifest[] = [];
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!;
      try {
        const raw = JSON.parse(
          readFileSync(path.join(this.checkpointsDir, `${id}.json`), 'utf8'),
        ) as Partial<Manifest>;
        if (!raw.id || !Array.isArray(raw.changes)) continue;
        const seq = typeof raw.seq === 'number' ? raw.seq : index + 1;
        manifests.push({
          id: raw.id,
          seq,
          toolCallId: raw.toolCallId ?? '',
          createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
          ...(Array.isArray(raw.tags) ? { tags: raw.tags.filter((tag) => typeof tag === 'string') } : {}),
          ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
          changes: raw.changes as ManifestChange[],
        });
      } catch {
        // 损坏的检查点文件跳过，避免阻断后续撤销/恢复。
      }
    }
    return manifests.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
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
