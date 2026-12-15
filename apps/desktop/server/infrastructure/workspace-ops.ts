import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isSensitivePath } from '@loom/protocol';
import { WorkspaceFS } from '@loom/sandbox';
import { WorkspaceOpError } from '../domain/workspace-ops.ts';

/** 工作区文件操作（新建 / 重命名 / 删除 / 在资源管理器中显示），全部限制在工作区内。 */

export { WorkspaceOpError };

function ensureNotSensitive(rel: string): void {
  if (isSensitivePath(rel)) throw new WorkspaceOpError('禁止操作敏感文件', 403);
}

function ensureNotReserved(rel: string): void {
  const first = rel.split('/')[0];
  if (first === '.git') throw new WorkspaceOpError('禁止操作 .git 目录', 403);
}

function validateName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 120) throw new WorkspaceOpError('名称长度无效');
  if (/[\\/:*?"<>|\0]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new WorkspaceOpError('名称包含非法字符');
  }
  return trimmed;
}

export function normalizeWorkspaceRel(root: string, input: string): { ws: WorkspaceFS; rel: string; abs: string } {
  const ws = new WorkspaceFS(root);
  const rel = ws.normalizeInput(input);
  if (rel.length === 0) throw new WorkspaceOpError('路径不能为空');
  ensureNotReserved(rel);
  ensureNotSensitive(rel);
  const abs = path.resolve(ws.root, rel);
  return { ws, rel, abs };
}

export async function createEntry(
  root: string,
  input: string,
  kind: 'file' | 'dir',
): Promise<{ path: string; kind: 'file' | 'dir' }> {
  const { rel, abs } = normalizeWorkspaceRel(root, input);
  const parentDir = path.dirname(abs);
  try {
    const parentRel = path.relative(new WorkspaceFS(root).root, parentDir);
    if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) throw new WorkspaceOpError('路径越出工作区', 403);
    const stat = await fs.stat(parentDir);
    if (!stat.isDirectory()) throw new WorkspaceOpError('父路径不是目录');
  } catch (err) {
    if (err instanceof WorkspaceOpError) throw err;
    throw new WorkspaceOpError('父目录不存在', 404);
  }
  try {
    await fs.access(abs);
    throw new WorkspaceOpError('同名文件或目录已存在', 409);
  } catch (err) {
    if (err instanceof WorkspaceOpError) throw err;
  }
  if (kind === 'dir') await fs.mkdir(abs);
  else await fs.writeFile(abs, '', { encoding: 'utf8', flag: 'wx' });
  return { path: rel, kind };
}

export async function renameEntry(
  root: string,
  input: string,
  newName: string,
): Promise<{ from: string; to: string }> {
  const { ws, rel, abs } = normalizeWorkspaceRel(root, input);
  const name = validateName(newName);
  const existing = await ws.resolveExisting(rel);
  const parentDir = path.dirname(existing);
  const destAbs = path.join(parentDir, name);
  const destRel = path.relative(ws.root, destAbs).split(path.sep).join('/');
  ensureNotReserved(destRel);
  ensureNotSensitive(destRel);
  try {
    await fs.access(destAbs);
    if (destAbs !== existing) throw new WorkspaceOpError('目标名称已存在', 409);
  } catch (err) {
    if (err instanceof WorkspaceOpError) throw err;
  }
  await fs.rename(existing, destAbs);
  return { from: rel, to: destRel };
}

export async function deleteEntry(root: string, input: string): Promise<{ path: string }> {
  const { ws, rel } = normalizeWorkspaceRel(root, input);
  const existing = await ws.resolveExisting(rel);
  if (path.resolve(existing) === path.resolve(ws.root)) throw new WorkspaceOpError('禁止删除工作区根目录', 403);
  await fs.rm(existing, { recursive: true, force: false });
  return { path: rel };
}

export async function revealEntry(root: string, input: string): Promise<{ path: string }> {
  const { ws, rel } = normalizeWorkspaceRel(root, input);
  const existing = await ws.resolveExisting(rel);
  const platform = process.platform;
  let command: string;
  let args: string[];
  if (platform === 'win32') {
    command = 'explorer.exe';
    args = [`/select,${existing}`];
  } else if (platform === 'darwin') {
    command = 'open';
    args = ['-R', existing];
  } else {
    command = 'xdg-open';
    args = [path.dirname(existing)];
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => undefined);
  child.unref();
  return { path: rel };
}
