import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  GitCommandError,
  MAX_DIFF_CHARS,
  MAX_UNTRACKED_LINES,
  parsePorcelainStatus,
  type GitDiffResult,
  type GitDiffWorkspace,
  type GitStatusResult,
} from '../domain/git.ts';

export { GitCommandError, MAX_DIFF_CHARS, MAX_UNTRACKED_LINES, parsePorcelainStatus };
export type { GitDiffResult, GitDiffWorkspace, GitStatusResult };

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string;
  timedOut?: boolean;
}

async function runGit(root: string, args: string[]): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C',
      },
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as {
      code?: string | number;
      killed?: boolean;
      signal?: string | null;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const stderr = typeof e.stderr === 'string' && e.stderr.trim().length > 0 ? e.stderr : String(e.message ?? '');
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr,
      errorCode: typeof e.code === 'string' ? e.code : undefined,
      timedOut: e.killed === true || e.signal === 'SIGTERM' || /timed out/i.test(String(e.message ?? '')),
    };
  }
}

function gitFailureMessage(result: GitExecResult): string {
  if (result.errorCode === 'ENOENT') return '未找到 git 命令，请确认已安装 Git 并加入 PATH';
  if (result.timedOut) return 'git 命令执行超时';
  const text = result.stderr.trim();
  if (/not a git repository/i.test(text)) return '当前工作区不是 Git 仓库';
  if (/not found/i.test(text) && result.errorCode === 'ENOENT') return '未找到 git 命令';
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine ? `git 执行失败: ${firstLine.trim()}` : 'git 执行失败';
}

function realPath(input: string): string {
  try {
    return realpathSync.native(input);
  } catch {
    return path.resolve(input);
  }
}

/**
 * 工作区可能是 Git 仓库的子目录：porcelain 输出路径相对仓库根目录，
 * 这里计算工作区相对仓库根的前缀，用于把输出路径还原为工作区相对路径。
 */
async function resolveWorkspacePrefix(root: string): Promise<{ prefix: string } | { error: string }> {
  const result = await runGit(root, ['rev-parse', '--show-toplevel']);
  if (!result.ok) return { error: gitFailureMessage(result) };
  const top = result.stdout.trim();
  if (!top) return { error: '当前工作区不是 Git 仓库' };
  const rel = path.relative(realPath(top), realPath(root)).replace(/\\/g, '/');
  if (rel.length === 0) return { prefix: '' };
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    return { error: '当前工作区不在 Git 仓库内' };
  }
  return { prefix: rel };
}

function toWorkspaceRelative(filePath: string, prefix: string): string | null {
  if (prefix.length === 0) return filePath;
  const marker = `${prefix}/`;
  return filePath.startsWith(marker) ? filePath.slice(marker.length) : null;
}

export async function readGitStatus(root: string): Promise<GitStatusResult> {
  const [result, context] = await Promise.all([
    runGit(root, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '--branch',
      '-z',
      '--untracked-files=all',
    ]),
    resolveWorkspacePrefix(root),
  ]);
  if (!result.ok) {
    return { available: false, branch: null, files: [], error: gitFailureMessage(result) };
  }
  if ('error' in context) {
    return { available: false, branch: null, files: [], error: context.error };
  }
  const parsed = parsePorcelainStatus(result.stdout);
  const files = parsed.files.flatMap((file) => {
    const rel = toWorkspaceRelative(file.path, context.prefix);
    return rel === null ? [] : [{ ...file, path: rel }];
  });
  return { available: true, branch: parsed.branch, files };
}

async function readUntrackedDiff(relPath: string, workspace: GitDiffWorkspace): Promise<GitDiffResult> {
  const file = await workspace.readText(relPath);
  const text = file.text;
  if (text.includes('\u0000')) {
    return { path: file.relPath, diff: '', binary: true, truncated: false };
  }
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const allLines = body.length === 0 ? [] : body.split('\n');
  const truncated = allLines.length > MAX_UNTRACKED_LINES;
  const lines = allLines.slice(0, MAX_UNTRACKED_LINES);
  const header = [
    `diff --git a/${file.relPath} b/${file.relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${file.relPath}`,
  ];
  if (lines.length > 0) {
    header.push(`@@ -0,0 +1,${lines.length} @@`);
  }
  const diff = [...header, ...lines.map((line) => `+${line}`)].join('\n') + '\n';
  return { path: file.relPath, diff, binary: false, truncated };
}

function truncateDiff(diff: string): { diff: string; truncated: boolean } {
  if (diff.length <= MAX_DIFF_CHARS) return { diff, truncated: false };
  const cut = diff.slice(0, MAX_DIFF_CHARS);
  const lastNewline = cut.lastIndexOf('\n');
  // 截断到行边界，避免切断 UTF-8 字符或半行。
  return { diff: lastNewline > 0 ? cut.slice(0, lastNewline + 1) : cut, truncated: true };
}

/**
 * 读取单个工作区文件的 Git 差异。
 * - 未跟踪文件：由工作区内容合成全新增 diff（不调用 git，天然受大小/边界限制）。
 * - 其他文件：默认取工作区相对暂存区的 diff；无未暂存改动或显式 staged 时取暂存区 diff。
 */
export async function readGitDiff(
  root: string,
  input: string,
  workspace: GitDiffWorkspace,
  options: { staged?: boolean } = {},
): Promise<GitDiffResult> {
  const relPath = workspace.normalizeInput(input);
  if (relPath.length === 0) throw new Error('路径不能为空');

  const [context, status] = await Promise.all([
    resolveWorkspacePrefix(root),
    runGit(root, [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      relPath,
    ]),
  ]);
  if ('error' in context) throw new GitCommandError(context.error);
  if (!status.ok) throw new GitCommandError(gitFailureMessage(status));
  const parsed = parsePorcelainStatus(`## x\0${status.stdout}`).files.find(
    (file) => toWorkspaceRelative(file.path, context.prefix) === relPath,
  );
  if (!parsed) {
    return { path: relPath, diff: '', binary: false, truncated: false };
  }
  if (parsed.status === 'untracked') {
    return readUntrackedDiff(relPath, workspace);
  }

  const useStaged = options.staged === true || !parsed.unstaged;
  const baseArgs = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  // 工作区为仓库子目录时，--relative 让 diff 头路径相对工作区展示。
  if (context.prefix.length > 0) baseArgs.push('--relative');
  const diffArgs = [...baseArgs];
  if (useStaged) diffArgs.push('--cached');
  diffArgs.push('--', relPath);

  const result = await runGit(root, diffArgs);
  if (!result.ok) throw new GitCommandError(gitFailureMessage(result));
  if (/^Binary files .* differ$/m.test(result.stdout)) {
    return { path: relPath, diff: '', binary: true, truncated: false };
  }
  // 已暂存+未暂存并存时优先展示未暂存；若为空回退到暂存区差异。
  let raw = result.stdout;
  if (raw.length === 0 && !useStaged) {
    const stagedResult = await runGit(root, [...baseArgs, '--cached', '--', relPath]);
    if (!stagedResult.ok) throw new GitCommandError(gitFailureMessage(stagedResult));
    raw = stagedResult.stdout;
  }
  const { diff, truncated } = truncateDiff(raw);
  return { path: relPath, diff, binary: false, truncated };
}
