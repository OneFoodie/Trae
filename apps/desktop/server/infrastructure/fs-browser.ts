import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FsAccessError,
  type FsDirectoryEntry,
  type FsListing,
} from '../domain/fs-browser.ts';

/** 目录浏览能力：只暴露允许根目录（LOOM_FS_ROOTS）内部的子树。 */

const MAX_ENTRIES = 500;

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function realpathOrSelf(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * 解析允许浏览的根：显式配置优先（path.delimiter 分隔）；
 * 默认用户目录 + 本机所有盘符根目录（Windows）或根目录（POSIX），便于选择任意本地工程目录。
 */
export function resolveFsRoots(explicit: string | undefined, workspaceRoot?: string): string[] {
  const raw = (explicit ?? '').trim();
  let candidates: string[];
  if (raw.length > 0) {
    candidates = raw.split(path.delimiter);
  } else {
    candidates = [os.homedir()];
    if (process.platform === 'win32') {
      for (let code = 65; code <= 90; code += 1) {
        const drive = `${String.fromCharCode(code)}:\\`;
        if (existsSync(drive)) candidates.push(drive);
      }
    } else {
      candidates.push('/');
    }
  }
  if (raw.length === 0 && workspaceRoot) {
    const driveRoot = path.parse(path.resolve(workspaceRoot)).root;
    if (!candidates.includes(driveRoot)) candidates.push(driveRoot);
  }
  const roots: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) continue;
    const resolved = path.resolve(trimmed);
    if (!roots.includes(resolved)) roots.push(resolved);
  }
  return roots.length > 0 ? roots : [os.homedir()];
}

async function realRoots(roots: string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const root of roots) {
    resolved.push(await realpathOrSelf(root));
  }
  return resolved;
}

function containingRoot(target: string, roots: string[]): string | undefined {
  return roots.find((root) => isInside(target, root));
}

async function readEntries(dir: string): Promise<FsDirectoryEntry[]> {
  const dirents = await fs.readdir(dir, { withFileTypes: true });
  const entries: FsDirectoryEntry[] = [];
  for (const dirent of dirents) {
    const full = path.join(dir, dirent.name);
    let isDir = dirent.isDirectory();
    if (!isDir && dirent.isSymbolicLink()) {
      try {
        isDir = (await fs.stat(full)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    entries.push({ name: dirent.name, path: full });
    if (entries.length >= MAX_ENTRIES) break;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return entries;
}

/**
 * 列出目录。path 为空时返回允许的根目录列表；
 * 显式路径必须位于某个允许根之内，符号链接指向的外部目录同样会被拒绝。
 */
export async function listDirectories(
  requested: string | undefined,
  roots: string[],
): Promise<FsListing> {
  const allowed = await realRoots(roots);
  const raw = (requested ?? '').trim();
  if (raw.length === 0) {
    return {
      roots: allowed,
      path: null,
      parent: null,
      entries: allowed.map((root) => ({ name: root, path: root })),
    };
  }
  let target: string;
  try {
    target = await fs.realpath(path.resolve(raw));
  } catch {
    throw new FsAccessError('目录不存在或不可访问');
  }
  const root = containingRoot(target, allowed);
  if (!root) throw new FsAccessError('目录不在允许浏览的根目录内', 403);
  const stat = await fs.stat(target);
  if (!stat.isDirectory()) throw new FsAccessError('指定路径不是目录');
  const parent = target === root ? null : path.dirname(target);
  return {
    roots: allowed,
    path: target,
    parent: parent && containingRoot(parent, allowed) ? parent : null,
    entries: await readEntries(target),
  };
}

/** 校验工作区切换目标：必须存在、是目录，且位于允许根目录内。返回真实路径。 */
export async function resolveWorkspaceTarget(
  requested: string | undefined,
  roots: string[],
): Promise<string> {
  const raw = (requested ?? '').trim();
  if (raw.length === 0) throw new FsAccessError('缺少目录路径');
  let target: string;
  try {
    target = await fs.realpath(path.resolve(raw));
  } catch {
    throw new FsAccessError('目录不存在或不可访问');
  }
  const allowed = await realRoots(roots);
  if (!containingRoot(target, allowed)) {
    throw new FsAccessError('目录不在允许浏览的根目录内', 403);
  }
  const stat = await fs.stat(target);
  if (!stat.isDirectory()) throw new FsAccessError('指定路径不是目录');
  return target;
}
