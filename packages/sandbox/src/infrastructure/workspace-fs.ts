import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { isSensitivePath } from '@loom/protocol';
import {
  WorkspaceBoundaryError,
  type DirEntry,
  type ReadTextResult,
  type RemoveFileResult,
  type Workspace,
  type WorkspaceFsOptions,
  type WriteTextResult,
} from '../domain/workspace.ts';

const DEFAULT_IGNORES = new Set(['.git', 'node_modules', 'dist', '.next', 'coverage']);
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * L2 Workspace FS：所有文件访问的唯一入口。
 * 集中处理跨平台归一（分隔符、行尾、大小写、越界校验），上层只消费归一结果。
 */
export class WorkspaceFS implements Workspace {
  readonly root: string;
  readonly caseInsensitive: boolean;
  readonly maxFileBytes: number;

  constructor(root: string, opts: WorkspaceFsOptions = {}) {
    const resolved = path.resolve(root);
    let real = resolved;
    try {
      // 统一真实路径：避免 macOS /var -> /private/var 等符号链接导致越界误判。
      real = realpathSync(resolved);
    } catch {
      // 根目录尚不存在时保留词法路径，由后续访问报错。
    }
    this.root = real;
    this.caseInsensitive = opts.caseInsensitive ?? (process.platform === 'win32' || process.platform === 'darwin');
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  /** 内部统一使用 posix 分隔符；拒绝 NUL 与绝对路径越界。 */
  normalizeInput(input: string): string {
    if (typeof input !== 'string' || input.length === 0) throw new WorkspaceBoundaryError('路径不能为空');
    if (input.includes('\0')) throw new WorkspaceBoundaryError('路径包含非法字符');
    const posix = input.replace(/\\/g, '/');
    if (path.isAbsolute(input) || /^[a-zA-Z]:\//.test(posix)) {
      const resolved = path.resolve(input);
      this.assertWithinRoot(resolved, input);
      return this.toPosixRel(resolved);
    }
    const normalized = path.posix.normalize(posix).replace(/^\.\//, '');
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new WorkspaceBoundaryError(`路径越出工作区: ${input}`);
    }
    return normalized === '.' ? '' : normalized;
  }

  /** 规范化文件标识：大小写不敏感文件系统上做大小写归一，用于哈希与冲突比对。 */
  canonicalId(input: string): string {
    const rel = this.normalizeInput(input);
    return this.caseInsensitive ? rel.toLowerCase() : rel;
  }

  /** 解析为可访问的绝对路径；对已存在路径做 realpath 校验，防符号链接逃逸。 */
  async resolveExisting(input: string): Promise<string> {
    const rel = this.normalizeInput(input);
    let abs = path.resolve(this.root, rel);
    if (await this.exists(abs)) {
      const real = await fs.realpath(abs);
      this.assertWithinRoot(real, input);
      return real;
    }
    if (!this.caseInsensitive) throw this.notFoundError(input);
    const matched = await this.findCaseInsensitive(abs);
    if (!matched) throw this.notFoundError(input);
    const real = await fs.realpath(matched);
    this.assertWithinRoot(real, input);
    return real;
  }

  async readText(input: string): Promise<ReadTextResult> {
    const absPath = await this.resolveExisting(input);
    const relPath = this.toPosixRel(path.relative(this.root, absPath));
    const stat = await fs.stat(absPath);
    if (stat.size > this.maxFileBytes) {
      throw new Error(`文件过大: ${relPath}（${stat.size} bytes 超过上限 ${this.maxFileBytes} bytes）`);
    }
    const raw = await fs.readFile(absPath, 'utf8');
    const originalEol: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n';
    const text = raw.replace(/\r\n/g, '\n');
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    const lines = text.length === 0 ? [] : body.split('\n');
    return {
      absPath,
      relPath,
      rawText: raw,
      text,
      originalEol,
      lines,
      eolNormalized: originalEol === '\r\n',
    };
  }

  /** 原子写回已存在的文本文件：归一输入换行后按原文件行尾写回，避免破坏 CRLF。 */
  async writeText(input: string, text: string): Promise<WriteTextResult> {
    if (typeof text !== 'string') throw new TypeError('文件内容必须是字符串');
    if (text.includes('\0')) throw new WorkspaceBoundaryError('文件内容包含非法字符');
    const current = await this.readText(input);
    const normalized = text.replace(/\r\n/g, '\n');
    const output = normalized.replace(/\n/g, current.originalEol);
    const finalBytes = Buffer.byteLength(output, 'utf8');
    if (finalBytes > this.maxFileBytes) {
      throw new Error(`文件过大: ${current.relPath}（${finalBytes} bytes 超过上限 ${this.maxFileBytes} bytes）`);
    }
    const dir = path.dirname(current.absPath);
    const tmp = path.join(
      dir,
      `.${path.basename(current.absPath)}.loom-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
    );
    try {
      await fs.writeFile(tmp, output, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(tmp, current.absPath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
    return { absPath: current.absPath, relPath: current.relPath, bytes: finalBytes };
  }

  /** 删除普通文件；符号链接与目录拒绝删除，避免越界或误删目录树。 */
  async removeFile(input: string): Promise<RemoveFileResult> {
    const rel = this.normalizeInput(input);
    const abs = path.resolve(this.root, ...rel.split('/'));
    this.assertWithinRoot(abs, input);
    const stat = await fs.lstat(abs);
    if (stat.isSymbolicLink()) throw new WorkspaceBoundaryError(`拒绝删除符号链接: ${input}`);
    if (stat.isDirectory()) throw new Error(`仅支持删除文件，不能删除目录: ${rel}`);
    if (!stat.isFile()) throw new Error(`仅支持删除普通文件: ${rel}`);
    const real = await fs.realpath(abs);
    this.assertWithinRoot(real, input);
    await fs.unlink(abs);
    return { relPath: this.toPosixRel(path.relative(this.root, abs)) };
  }

  async listDir(input = ''): Promise<DirEntry[]> {
    const absDir = input === '' ? this.root : await this.resolveExisting(input);
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    return entries
      .filter((e) => !DEFAULT_IGNORES.has(e.name))
      .map((e) => ({
        name: e.name,
        kind: e.isDirectory() ? ('dir' as const) : ('file' as const),
        relPath: this.toPosixRel(path.relative(this.root, path.join(absDir, e.name))),
      }))
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  }

  /** 递归枚举文件；不跟随符号链接，跳过默认忽略目录与敏感路径（.env/密钥等）。 */
  async *walkFiles(input = ''): AsyncGenerator<string> {
    const start = input === '' ? this.root : await this.resolveExisting(input);
    const stack: string[] = [start];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (DEFAULT_IGNORES.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        const rel = this.toPosixRel(path.relative(this.root, full));
        if (isSensitivePath(rel)) continue;
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) yield rel;
      }
    }
  }

  private async findCaseInsensitive(abs: string): Promise<string | null> {
    const base = this.root;
    const rel = path.relative(base, abs);
    if (this.isOutsideRelative(rel)) return null;
    let current = base;
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      let entries: string[];
      try {
        entries = await fs.readdir(current);
      } catch {
        return null;
      }
      const actual = entries.find((name) => name.toLowerCase() === segment.toLowerCase());
      if (!actual) return null;
      current = path.join(current, actual);
    }
    return current;
  }

  private async exists(abs: string): Promise<boolean> {
    try {
      await fs.access(abs);
      return true;
    } catch {
      return false;
    }
  }

  private notFoundError(input: string): Error {
    const err = new Error(`文件或目录不存在: ${input}`);
    (err as NodeJS.ErrnoException).code = 'ENOENT';
    return err;
  }

  private toPosixRel(rel: string): string {
    return rel.split(path.sep).join('/');
  }

  private assertWithinRoot(abs: string, original: string): void {
    const rel = path.relative(this.root, abs);
    if (this.isOutsideRelative(rel)) throw new WorkspaceBoundaryError(`路径越出工作区: ${original}`);
    if (!this.caseInsensitive) return;
    // Windows/macOS 大小写不敏感：path.relative 在盘符大小写不同时可能给出绝对路径，这里再做一次归一校验。
    const rootLower = this.root.toLowerCase();
    const absLower = abs.toLowerCase();
    const inside = absLower === rootLower || absLower.startsWith(rootLower + path.sep.toLowerCase());
    if (!inside) throw new WorkspaceBoundaryError(`路径越出工作区: ${original}`);
  }

  private isOutsideRelative(rel: string): boolean {
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  }
}
