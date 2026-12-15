import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFS } from '@loom/sandbox';
import { CodeIndex } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-index-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'auth.ts'),
      [
        'export interface UserRecord { id: string; email: string; passwordHash: string; }',
        '// 登录校验：比较明文密码与存储哈希',
        'export function verifyPassword(input: string, storedHash: string): boolean {',
        '  // 登录校验逻辑：比较明文密码与存储哈希',
        '  if (!input) return false;',
        '  return input === storedHash;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'session.ts'),
      [
        "import { verifyPassword } from './auth.ts';",
        'export function login(email: string, password: string, hash: string): boolean {',
        '  return verifyPassword(password, hash);',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(path.join(root, 'README.md'), '项目说明：登录校验与用户会话。\n', 'utf8');
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'function ignored() {}\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('search_code 漏斗：符号命中、调用图扩一跳并按依赖顺序打包', async () => {
  await withRepo(async (root) => {
    const index = new CodeIndex(new WorkspaceFS(root));
    const bySymbol = await index.search('verifyPassword');
    assert.ok(bySymbol.length > 0);
    assert.equal(bySymbol[0]!.path, 'src/auth.ts');
    assert.equal(bySymbol[0]!.symbol, 'verifyPassword');
    assert.ok(bySymbol.every((item) => !item.path.includes('node_modules')));

    const byLogin = await index.search('login 登录校验');
    assert.ok(byLogin.some((item) => item.symbol === 'login'));
    assert.ok(
      byLogin.some((item) => item.symbol === 'verifyPassword' && item.reason.includes('call-graph')),
      '应通过调用图带出 verifyPassword',
    );
    const loginIdx = byLogin.findIndex((item) => item.symbol === 'login');
    const verifyIdx = byLogin.findIndex((item) => item.symbol === 'verifyPassword');
    if (loginIdx >= 0 && verifyIdx >= 0) {
      assert.ok(verifyIdx < loginIdx, '被调用者应排在调用者之前');
    }
  });
});

test('search_code：中文语义近似、limit 与 path 过滤', async () => {
  await withRepo(async (root) => {
    const index = new CodeIndex(new WorkspaceFS(root));
    const chinese = await index.search('登录校验');
    assert.ok(chinese.some((item) => item.path === 'src/auth.ts'));
    const limited = await index.search('verifyPassword', { limit: 1 });
    assert.equal(limited.length, 1);
    const scoped = await index.search('verifyPassword', { path: 'src/session.ts' });
    assert.ok(scoped.length > 0);
    assert.ok(scoped.every((item) => item.path === 'src/session.ts'));
  });
});

test('search_code：敏感文件不进入索引与检索结果', async () => {
  await withRepo(async (root) => {
    await fs.writeFile(path.join(root, '.env'), 'ZEBRA_SECRET_TOKEN=top-secret\n', 'utf8');
    await fs.mkdir(path.join(root, '.ssh'), { recursive: true });
    await fs.writeFile(path.join(root, '.ssh', 'id_rsa'), 'ZEBRA_PRIVATE_KEY=top-secret\n', 'utf8');
    const index = new CodeIndex(new WorkspaceFS(root));
    const secretHits = await index.search('ZEBRA_SECRET_TOKEN');
    assert.deepEqual(secretHits, []);
    const keyHits = await index.search('ZEBRA_PRIVATE_KEY');
    assert.deepEqual(keyHits, []);
  });
});

test('search_code：增量刷新、fallback 文件与 reranker 钩子', async () => {
  await withRepo(async (root) => {
    let rerankCalls = 0;
    const index = new CodeIndex(new WorkspaceFS(root), {
      reranker: async (_query, candidates) => {
        rerankCalls++;
        return [...candidates].reverse();
      },
    });
    const doc = await index.search('登录校验');
    assert.ok(doc.some((item) => item.path === 'README.md'));

    const before = await index.search('logout');
    assert.equal(before.length, 0);
    await fs.appendFile(
      path.join(root, 'src', 'auth.ts'),
      '\nexport function logout(): void {}\n',
      'utf8',
    );
    const after = await index.search('logout');
    assert.ok(after.some((item) => item.symbol === 'logout'));
    assert.ok(rerankCalls > 0);
  });
});
