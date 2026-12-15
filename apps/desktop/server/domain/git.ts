export const MAX_DIFF_CHARS = 200_000;
export const MAX_UNTRACKED_LINES = 2000;

export type GitChangeStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflict';

export interface GitFileChange {
  path: string;
  code: string;
  status: GitChangeStatus;
  staged: boolean;
  unstaged: boolean;
}

export interface GitStatusResult {
  available: boolean;
  branch: string | null;
  files: GitFileChange[];
  error?: string;
}

export interface GitDiffResult {
  path: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
}

/** 仅声明 diff 需要的 WorkspaceFS 能力，便于测试注入与解耦。 */
export interface GitDiffWorkspace {
  normalizeInput(input: string): string;
  readText(input: string): Promise<{ relPath: string; text: string }>;
}

/** git 命令自身失败（未安装、非仓库、超时等），与文件系统错误区分以便 HTTP 层映射状态码。 */
export class GitCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitCommandError';
  }
}

function parseBranchHeader(header: string): string {
  const value = header.trim();
  if (value.startsWith('No commits yet on ')) return value.slice('No commits yet on '.length).trim();
  if (value.startsWith('Initial commit on ')) return value.slice('Initial commit on '.length).trim();
  if (value.startsWith('HEAD (no branch)')) return 'HEAD (detached)';
  const dots = value.indexOf('...');
  return (dots >= 0 ? value.slice(0, dots) : value).trim();
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function classify(x: string, y: string): { status: GitChangeStatus; staged: boolean; unstaged: boolean } {
  const code = `${x}${y}`;
  if (code === '??') return { status: 'untracked', staged: false, unstaged: true };
  if (CONFLICT_CODES.has(code)) return { status: 'conflict', staged: true, unstaged: true };
  const staged = x !== ' ';
  const unstaged = y !== ' ';
  const primary = staged ? x : y;
  switch (primary) {
    case 'A':
      return { status: 'added', staged, unstaged };
    case 'D':
      return { status: 'deleted', staged, unstaged };
    case 'R':
    case 'C':
      return { status: 'renamed', staged, unstaged };
    default:
      return { status: 'modified', staged, unstaged };
  }
}

/** 解析 `git status --porcelain=v1 --branch -z` 输出，重命名条目会额外消费一个原始路径字段。 */
export function parsePorcelainStatus(stdout: string): { branch: string | null; files: GitFileChange[] } {
  let branch: string | null = null;
  const files: GitFileChange[] = [];
  const entries = stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      branch = parseBranchHeader(entry.slice(3));
      continue;
    }
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const y = entry[1]!;
    const filePath = entry.slice(3);
    const renamed = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    if (renamed) i += 1;
    if (x === '!' && y === '!') continue;
    const { status, staged, unstaged } = classify(x, y);
    files.push({ path: filePath, code: `${x}${y}`, status, staged, unstaged });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { branch, files };
}
