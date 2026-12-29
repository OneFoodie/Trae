import path from 'node:path';
import type { FileEditSummary } from '@loom/protocol';
import type { ReadTextResult, Workspace } from '@loom/sandbox';
import { computeHunks } from '../domain/diff.ts';
import { PatchError } from '../domain/errors.ts';
import type {
  RawFileChange,
  ShadowRecordMeta,
  ShadowSnapshot,
  UndoAllResult,
  UndoPreview,
  UndoResult,
  UndoSetResult,
} from '../domain/patch-types.ts';
import { applyTextEdits, type TextEdit } from '../domain/text-edit.ts';
import { applyHunksToContent, parseUnifiedDiff } from '../domain/unified-diff.ts';
import type {
  AtomicFileWriter,
  ContentHasher,
  ShadowRepository,
  SyntaxValidatorPort,
} from './ports.ts';

export interface PatchEngineDeps {
  workspace: Workspace;
  shadow: ShadowRepository;
  validator: SyntaxValidatorPort;
  writeAtomic: AtomicFileWriter;
  hash: ContentHasher;
  validateSyntax: boolean;
  denyPaths?: (relPath: string) => boolean;
}

export interface PatchMeta extends ShadowRecordMeta {
  toolCallId?: string;
}

interface PreparedFile {
  file: ReadTextResult;
  outRaw: string;
  beforeHash: string;
  afterHash: string;
  hunks: FileEditSummary['hunks'];
}

function toOriginalEol(normalized: string, eol: '\n' | '\r\n'): string {
  return eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
}

/**
 * Patch 引擎：统一入口完成解析 → 匹配 → 校验（tree-sitter）→ 写影子 → 原子落盘。
 * 所有写操作要么完整成功，要么不改动文件。
 */
export class PatchEngineCore {
  readonly workspace: Workspace;
  readonly shadow: ShadowRepository;
  private readonly validator: SyntaxValidatorPort;
  private readonly writeAtomic: AtomicFileWriter;
  private readonly hash: ContentHasher;
  private readonly validateSyntax: boolean;
  private readonly denyPaths: ((relPath: string) => boolean) | undefined;

  constructor(deps: PatchEngineDeps) {
    this.workspace = deps.workspace;
    this.shadow = deps.shadow;
    this.validator = deps.validator;
    this.writeAtomic = deps.writeAtomic;
    this.hash = deps.hash;
    this.validateSyntax = deps.validateSyntax;
    this.denyPaths = deps.denyPaths;
  }

  /** 写入文件：不存在则新建，已存在则整文件覆盖；写前语法校验，写后进入影子仓库可撤销。 */
  async writeFile(
    inputPath: string,
    content: string,
    meta: PatchMeta = {},
  ): Promise<{ change: FileEditSummary; created: boolean }> {
    if (typeof content !== 'string') throw new PatchError('文件内容必须是字符串');
    if (content.includes('\0')) throw new PatchError('文件内容包含非法字符');
    const rel = this.workspace.normalizeInput(inputPath);
    if (rel.length === 0 || rel.endsWith('/')) throw new PatchError(`非法文件路径: ${inputPath}`);
    if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
    const normalized = content.replace(/\r\n/g, '\n');
    if (Buffer.byteLength(normalized, 'utf8') > this.workspace.maxFileBytes) {
      throw new PatchError(`文件过大: ${rel}（超过上限 ${this.workspace.maxFileBytes} bytes）`);
    }
    let existing: ReadTextResult | null = null;
    try {
      existing = await this.workspace.readText(rel);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await this.assertSyntax(rel, normalized);
    const before = existing?.text ?? '';
    const beforeHash = this.hash(before);
    const afterHash = this.hash(normalized);
    const hunks = computeHunks(before, normalized);
    if (existing && hunks.length === 0) {
      return { change: { path: rel, beforeHash, afterHash, hunks }, created: false };
    }
    const outRaw = existing ? toOriginalEol(normalized, existing.originalEol) : normalized;
    const checkpointId = this.recordShadow(meta, meta.toolCallId ?? 'write_file', [
      {
        path: rel,
        beforeRaw: existing ? existing.rawText : null,
        afterRaw: outRaw,
        beforeHash,
        afterHash,
      },
    ]);
    try {
      this.writeAtomic(path.join(this.workspace.root, ...rel.split('/')), outRaw);
    } catch (err) {
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }
    return { change: { path: rel, beforeHash, afterHash, hunks }, created: existing === null };
  }

  /** 新建文件：拒绝覆盖已存在文件；写前语法校验，写后进入影子仓库可整文件撤销。 */
  async createFile(inputPath: string, content: string, meta: PatchMeta = {}): Promise<FileEditSummary> {
    if (typeof content !== 'string') throw new PatchError('文件内容必须是字符串');
    if (content.includes('\0')) throw new PatchError('文件内容包含非法字符');
    const rel = this.workspace.normalizeInput(inputPath);
    if (rel.length === 0 || rel.endsWith('/')) throw new PatchError(`非法文件路径: ${inputPath}`);
    if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
    let exists = false;
    try {
      await this.workspace.resolveExisting(rel);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (exists) throw new PatchError(`文件已存在，请使用 edit_file 修改: ${rel}`);
    const normalized = content.replace(/\r\n/g, '\n');
    if (Buffer.byteLength(normalized, 'utf8') > this.workspace.maxFileBytes) {
      throw new PatchError(`文件过大: ${rel}（超过上限 ${this.workspace.maxFileBytes} bytes）`);
    }
    await this.assertSyntax(rel, normalized);
    const beforeHash = this.hash('');
    const afterHash = this.hash(normalized);
    const hunks = computeHunks('', normalized);
    const checkpointId = this.recordShadow(meta, meta.toolCallId ?? 'write_file', [
      { path: rel, beforeRaw: null, afterRaw: normalized, beforeHash, afterHash },
    ]);
    try {
      this.writeAtomic(path.join(this.workspace.root, ...rel.split('/')), normalized);
    } catch (err) {
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }
    return { path: rel, beforeHash, afterHash, hunks };
  }

  /** 删除文件：写入影子仓库后可精确撤销恢复；拒绝敏感路径与目录。 */
  async deleteFile(inputPath: string, meta: PatchMeta = {}): Promise<FileEditSummary> {
    const rel = this.workspace.normalizeInput(inputPath);
    if (rel.length === 0 || rel.endsWith('/')) throw new PatchError(`非法文件路径: ${inputPath}`);
    if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
    let file;
    try {
      file = await this.workspace.readText(rel);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EISDIR') {
        throw new PatchError(`仅支持删除文件，不能删除目录: ${rel}`);
      }
      throw err;
    }
    const beforeHash = this.hash(file.text);
    const afterHash = this.hash('');
    const hunks = computeHunks(file.text, '');
    const checkpointId = this.recordShadow(meta, meta.toolCallId ?? 'delete_file', [
      { path: file.relPath, beforeRaw: file.rawText, afterRaw: null, beforeHash, afterHash },
    ]);
    try {
      await this.workspace.removeFile(file.relPath);
    } catch (err) {
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }
    return { path: file.relPath, beforeHash, afterHash, hunks };
  }

  /** 拒绝单个 diff hunk：将其反向应用回当前文件；当前文件与 hunk 不匹配时拒绝并给出现状错误。 */
  async rejectHunk(inputPath: string, hunk: FileEditSummary['hunks'][number], meta: PatchMeta = {}): Promise<FileEditSummary> {
    const rel = this.workspace.normalizeInput(inputPath);
    if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
    let fileText = '';
    let originalEol: '\n' | '\r\n' = '\n';
    let rawText: string | null = null;
    const relPath = rel;
    try {
      const file = await this.workspace.readText(rel);
      fileText = file.text;
      originalEol = file.originalEol;
      rawText = file.rawText;
    } catch (err) {
      // 文件已被 delete_file 删除时，从删除 hunk 反向恢复；其他读取错误继续抛出。
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const reversed: FileEditSummary['hunks'][number] = {
      oldStart: hunk.newStart,
      oldLines: hunk.newLines,
      newStart: hunk.oldStart,
      newLines: hunk.oldLines,
      lines: hunk.lines.map((line) => ({
        kind: line.kind === 'add' ? 'del' : line.kind === 'del' ? 'add' : 'context',
        text: line.text,
      })),
    };
    let applied: ReturnType<typeof applyHunksToContent>;
    try {
      applied = applyHunksToContent(fileText, [reversed]);
    } catch (err) {
      throw new PatchError(`无法拒绝该 hunk：${err instanceof Error ? err.message : String(err)}`);
    }
    await this.assertSyntax(relPath, applied.content);
    const beforeHash = this.hash(fileText);
    const afterHash = this.hash(applied.content);
    const outRaw = toOriginalEol(applied.content, originalEol);
    const hunks = computeHunks(fileText, applied.content);
    const checkpointId = this.recordShadow(meta, meta.toolCallId ?? 'reject_hunk', [
      { path: relPath, beforeRaw: rawText, afterRaw: outRaw, beforeHash, afterHash },
    ]);
    const absPath = path.join(this.workspace.root, ...relPath.split('/'));
    try {
      this.writeAtomic(absPath, outRaw);
    } catch (err) {
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }
    return { path: relPath, beforeHash, afterHash, hunks };
  }

  async editFile(inputPath: string, edits: TextEdit[], meta: PatchMeta = {}): Promise<FileEditSummary> {
    const rel = this.workspace.normalizeInput(inputPath);
    if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
    const file = await this.workspace.readText(rel);
    const result = applyTextEdits(file.text, edits);
    if (result.content === file.text) {
      const hash = this.hash(file.text);
      return { path: file.relPath, beforeHash: hash, afterHash: hash, hunks: [] };
    }
    await this.assertSyntax(file.relPath, result.content);
    const beforeHash = this.hash(file.text);
    const afterHash = this.hash(result.content);
    const outRaw = toOriginalEol(result.content, file.originalEol);
    const hunks = computeHunks(file.text, result.content);
    const checkpointId = this.recordShadow(meta, meta.toolCallId ?? 'edit_file', [
      { path: file.relPath, beforeRaw: file.rawText, afterRaw: outRaw, beforeHash, afterHash },
    ]);
    try {
      this.writeAtomic(file.absPath, outRaw);
    } catch (err) {
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }
    return { path: file.relPath, beforeHash, afterHash, hunks };
  }

  async applyPatch(patchText: string, meta: PatchMeta = {}): Promise<FileEditSummary[]> {
    const parsed = parseUnifiedDiff(patchText);
    const prepared: PreparedFile[] = [];
    const seen = new Set<string>();
    for (const entry of parsed) {
      const rel = this.workspace.normalizeInput(entry.path);
      if (this.denyPaths?.(rel)) throw new PatchError(`策略拒绝修改敏感文件: ${rel}`);
      if (seen.has(rel)) throw new PatchError(`同一补丁中重复修改文件: ${rel}`);
      seen.add(rel);
      const file = await this.workspace.readText(rel);
      const applied = applyHunksToContent(file.text, entry.hunks);
      await this.assertSyntax(file.relPath, applied.content);
      prepared.push({
        file,
        outRaw: toOriginalEol(applied.content, file.originalEol),
        beforeHash: this.hash(file.text),
        afterHash: this.hash(applied.content),
        hunks: computeHunks(file.text, applied.content),
      });
    }

    const checkpointId = this.recordShadow(
      meta,
      meta.toolCallId ?? 'apply_patch',
      prepared.map((item) => ({
        path: item.file.relPath,
        beforeRaw: item.file.rawText,
        afterRaw: item.outRaw,
        beforeHash: item.beforeHash,
        afterHash: item.afterHash,
      })),
    );

    const written: PreparedFile[] = [];
    try {
      for (const item of prepared) {
        this.writeAtomic(item.file.absPath, item.outRaw);
        written.push(item);
      }
    } catch (err) {
      for (const item of written.reverse()) {
        try {
          this.writeAtomic(item.file.absPath, item.file.rawText);
        } catch {
          // 回滚尽力而为，保留原始异常。
        }
      }
      if (checkpointId) this.shadow.remove(checkpointId);
      throw err;
    }

    return prepared.map((item) => ({
      path: item.file.relPath,
      beforeHash: item.beforeHash,
      afterHash: item.afterHash,
      hunks: item.hunks,
    }));
  }

  undoLast(): UndoResult {
    return this.shadow.undoLast();
  }

  undoAll(): UndoAllResult {
    return this.shadow.undoAll();
  }

  /** 按归因标签（如 `runId:nodeId:attempt`）查找检查点 id。 */
  findByTag(tag: string): string[] {
    return this.shadow.findByTag(tag);
  }

  /** 预演批量撤销：不写文件，报告将恢复文件和冲突文件。 */
  previewUndo(checkpointIds: readonly string[]): UndoPreview {
    return this.shadow.previewUndo(checkpointIds);
  }

  /** 批量撤销给定检查点集合：任一冲突则原子失败，不写任何文件。 */
  undoSet(checkpointIds: readonly string[]): UndoSetResult {
    return this.shadow.undoSet(checkpointIds);
  }

  /** 当前已记录的最大检查点序号。 */
  currentSnapshotSeq(): number {
    return this.shadow.currentSeq();
  }

  snapshotAt(seq: number): ShadowSnapshot {
    return this.shadow.snapshotAt(seq);
  }

  previewRestoreSnapshot(seq: number): UndoPreview {
    return this.shadow.previewRestoreSnapshot(seq);
  }

  restoreSnapshot(seq: number): UndoSetResult {
    return this.shadow.restoreSnapshot(seq);
  }

  private recordShadow(meta: PatchMeta, toolCallId: string, changes: RawFileChange[]): string | null {
    return this.shadow.record(toolCallId, changes, {
      ...(meta.tags ? { tags: meta.tags } : {}),
      ...(meta.label ? { label: meta.label } : {}),
    });
  }

  private async assertSyntax(relPath: string, content: string): Promise<void> {
    if (!this.validateSyntax) return;
    const error = await this.validator.validate(relPath, content);
    if (error) throw new PatchError(error);
  }
}
