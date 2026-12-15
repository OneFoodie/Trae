import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_UNTRACKED_LINES,
  parsePorcelainStatus,
  type GitDiffWorkspace,
} from '../server/domain/git.ts';
import { readGitDiff, readGitStatus } from '../server/infrastructure/git.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-git-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function createWorkspace(root: string): GitDiffWorkspace {
  return {
    normalizeInput(input: string): string {
      const normalized = path.posix.normalize(input.replace(/\\/g, '/'));
      if (normalized === '..' || normalized.startsWith('../')) throw new Error(`越出工作区: ${input}`);
      return normalized.replace(/^\.\//, '');
    },
    async readText(input: string) {
      return { relPath: input, text: await fs.readFile(path.join(root, input), 'utf8') };
    },
  };
}

test('parsePorcelainStatus 解析分支、重命名、暂存/未暂存与冲突', () => {
  const raw = [
    '## main...origin/main [ahead 1]',
    ' M src/a.ts',
    'A  staged.ts',
    'R  new.ts',
    'old.ts',
    '?? new-file.txt',
    'UU conflict.ts',
    '',
  ].join('\0');
  const { branch, files } = parsePorcelainStatus(raw);
  assert.equal(branch, 'main');
  assert.deepEqual(
    files.map((f) => [f.path, f.status, f.staged, f.unstaged]),
    [
      ['conflict.ts', 'conflict', true, true],
      ['new-file.txt', 'untracked', false, true],
      ['new.ts', 'renamed', true, false],
      ['src/a.ts', 'modified', false, true],
      ['staged.ts', 'added', true, false],
    ],
  );
  assert.equal(parsePorcelainStatus('## HEAD (no branch)\0').branch, 'HEAD (detached)');
  assert.equal(parsePorcelainStatus('## No commits yet on master\0').branch, 'master');
});

test('Git 仓库：状态分组与工作区/暂存区/未跟踪差异', async () => {
  await withTempDir(async (root) => {
    git(root, 'init');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Loom Test');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const a = 1;\n', 'utf8');
    await fs.writeFile(path.join(root, 'b.ts'), 'export const b = 1;\n', 'utf8');
    git(root, 'add', '.');
    git(root, '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const a = 2;\n', 'utf8');
    await fs.writeFile(path.join(root, 'b.ts'), 'export const b = 2;\n', 'utf8');
    git(root, 'add', 'b.ts');
    await fs.writeFile(path.join(root, 'new.txt'), 'hello\nworld\n', 'utf8');
    await fs.writeFile(path.join(root, 'empty.txt'), '', 'utf8');
    await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02]));

    const branch = git(root, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    const status = await readGitStatus(root);
    assert.equal(status.available, true);
    assert.equal(status.branch, branch);
    const byPath = new Map(status.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('src/a.ts')?.status, 'modified');
    assert.equal(byPath.get('src/a.ts')?.unstaged, true);
    assert.equal(byPath.get('b.ts')?.status, 'modified');
    assert.equal(byPath.get('b.ts')?.staged, true);
    assert.equal(byPath.get('new.txt')?.status, 'untracked');

    const ws = createWorkspace(root);
    const unstaged = await readGitDiff(root, 'src/a.ts', ws);
    assert.match(unstaged.diff, /-const a = 1;/);
    assert.match(unstaged.diff, /\+const a = 2;/);
    assert.equal(unstaged.truncated, false);

    // 仅暂存区有变更时，不传 staged 也回退到 --cached 差异。
    const stagedAuto = await readGitDiff(root, 'b.ts', ws);
    assert.match(stagedAuto.diff, /\+export const b = 2;/);
    const stagedExplicit = await readGitDiff(root, 'b.ts', ws, { staged: true });
    assert.match(stagedExplicit.diff, /\+export const b = 2;/);

    const untracked = await readGitDiff(root, 'new.txt', ws);
    assert.match(untracked.diff, /\+\+\+ b\/new\.txt/);
    assert.match(untracked.diff, /\+hello\n\+world/);
    const empty = await readGitDiff(root, 'empty.txt', ws);
    assert.match(empty.diff, /new file mode 100644/);
    assert.equal(empty.diff.includes('@@ -0,0 +0,0 @@'), false);

    const binary = await readGitDiff(root, 'binary.bin', ws);
    assert.equal(binary.binary, true);
    assert.equal(binary.diff, '');

    const clean = await readGitDiff(root, 'README-missing.ts', ws);
    assert.equal(clean.diff, '');
    assert.equal(clean.binary, false);
    const outside = await readGitDiff(root, '../outside.txt', ws).catch((err: unknown) => err);
    assert.ok(outside instanceof Error);
    assert.match(outside.message, /越出工作区/);
  });
});

test('未跟踪文件差异按行数上限截断', async () => {
  await withTempDir(async (root) => {
    git(root, 'init');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Loom Test');
    await fs.writeFile(path.join(root, '.keep'), '', 'utf8');
    git(root, 'add', '.keep');
    git(root, '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');
    const lines = Array.from({ length: MAX_UNTRACKED_LINES + 10 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(path.join(root, 'big.txt'), `${lines.join('\n')}\n`, 'utf8');
    const result = await readGitDiff(root, 'big.txt', createWorkspace(root));
    assert.equal(result.truncated, true);
    assert.equal(result.diff.includes(`+line ${MAX_UNTRACKED_LINES}\n`), true);
    assert.equal(result.diff.includes(`+line ${MAX_UNTRACKED_LINES + 1}`), false);
  });
});

test('工作区为 Git 仓库子目录时路径还原为工作区相对路径', async () => {
  await withTempDir(async (repo) => {
    git(repo, 'init');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Loom Test');
    const sub = path.join(repo, 'packages', 'app');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, 'a.ts'), 'const a = 1;\n', 'utf8');
    await fs.writeFile(path.join(repo, 'root.txt'), 'root\n', 'utf8');
    git(repo, 'add', '.');
    git(repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

    await fs.writeFile(path.join(sub, 'a.ts'), 'const a = 2;\n', 'utf8');
    await fs.writeFile(path.join(repo, 'root.txt'), 'root2\n', 'utf8');
    await fs.writeFile(path.join(sub, 'new.ts'), 'export {};\n', 'utf8');

    const status = await readGitStatus(sub);
    assert.equal(status.available, true);
    assert.deepEqual(
      status.files.map((f) => f.path),
      ['a.ts', 'new.ts'],
    );
    const diff = await readGitDiff(sub, 'a.ts', createWorkspace(sub));
    assert.match(diff.diff, /\+const a = 2;/);
    assert.match(diff.diff, /\+\+\+ b\/a\.ts/);
    const untracked = await readGitDiff(sub, 'new.ts', createWorkspace(sub));
    assert.match(untracked.diff, /\+export \{\};/);
  });
});

test('非 Git 工作区返回 available=false，且不暴露内部错误细节', async () => {
  await withTempDir(async (root) => {
    const status = await readGitStatus(root);
    assert.equal(status.available, false);
    assert.equal(status.branch, null);
    assert.deepEqual(status.files, []);
    assert.match(status.error ?? '', /不是 Git 仓库|未找到 git/);
    await assert.rejects(
      () => readGitDiff(root, 'a.txt', createWorkspace(root)),
      /不是 Git 仓库|未找到 git/,
    );
  });
});
