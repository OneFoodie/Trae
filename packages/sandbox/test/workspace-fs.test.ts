import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceBoundaryError } from '../src/domain/workspace.ts';
import { WorkspaceFS } from '../src/infrastructure/workspace-fs.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ws-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('readText 归一化 CRLF、保留原行尾并返回行', async () => {
  await withTempDir(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'Auth.ts'), 'const a = 1;\r\nconst b = 2;\r\n', 'utf8');
    const ws = new WorkspaceFS(root, { caseInsensitive: true });
    const result = await ws.readText('src\\Auth.ts');
    assert.equal(result.relPath, 'src/Auth.ts');
    assert.equal(result.originalEol, '\r\n');
    assert.equal(result.eolNormalized, true);
    assert.equal(result.text, 'const a = 1;\nconst b = 2;\n');
    assert.equal(result.lines.length, 2);
  });
});

test('越界路径与 NUL 被拒绝', async () => {
  await withTempDir(async (root) => {
    const ws = new WorkspaceFS(root);
    assert.throws(() => ws.normalizeInput('../secret.txt'), WorkspaceBoundaryError);
    assert.throws(() => ws.normalizeInput('a\0b'), WorkspaceBoundaryError);
    const outside = path.join(os.tmpdir(), 'loom-outside-test.txt');
    assert.throws(() => ws.normalizeInput(outside), WorkspaceBoundaryError);
    await fs.writeFile(path.join(root, 'ok.txt'), 'ok', 'utf8');
    assert.equal(await ws.resolveExisting('./ok.txt'), path.join(await fs.realpath(root), 'ok.txt'));
    await fs.writeFile(path.join(root, '..dotfile'), 'dot', 'utf8');
    assert.equal(await ws.resolveExisting('..dotfile'), path.join(await fs.realpath(root), '..dotfile'));
  });
});

test('大小写归一文件标识与不区分大小写定位', async () => {
  await withTempDir(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'Auth.ts'), 'ok', 'utf8');
    const ws = new WorkspaceFS(root, { caseInsensitive: true });
    assert.equal(ws.canonicalId('src/./Auth.ts'), 'src/auth.ts');
    assert.equal(ws.canonicalId('SRC\\AUTH.TS'), 'src/auth.ts');
    const resolved = await ws.resolveExisting('SRC/auth.ts');
    assert.equal(path.basename(resolved), 'Auth.ts');
  });
});

test('超过 maxFileBytes 的文件被拒绝读取', async () => {
  await withTempDir(async (root) => {
    await fs.writeFile(path.join(root, 'big.txt'), 'x'.repeat(200), 'utf8');
    const ws = new WorkspaceFS(root, { maxFileBytes: 100 });
    await assert.rejects(() => ws.readText('big.txt'), /文件过大/);
  });
});

test('writeText 原子写回并保留原文件 CRLF 行尾', async () => {
  await withTempDir(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'Auth.ts');
    await fs.writeFile(file, 'const a = 1;\r\nconst b = 2;\r\n', 'utf8');
    const ws = new WorkspaceFS(root, { caseInsensitive: true });
    const result = await ws.writeText('SRC/auth.ts', 'const a = 10;\nconst b = 2;\n');
    assert.equal(result.relPath, 'src/Auth.ts');
    assert.equal(result.bytes, Buffer.byteLength('const a = 10;\r\nconst b = 2;\r\n'));
    assert.equal(await fs.readFile(file, 'utf8'), 'const a = 10;\r\nconst b = 2;\r\n');
    const leftovers = (await fs.readdir(path.join(root, 'src'))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});

test('writeText 拒绝不存在、越界、敏感字符与超限内容', async () => {
  await withTempDir(async (root) => {
    await fs.writeFile(path.join(root, 'small.txt'), 'ok\n', 'utf8');
    const ws = new WorkspaceFS(root, { maxFileBytes: 100 });
    await assert.rejects(() => ws.writeText('missing.txt', 'x'), /不存在/);
    await assert.rejects(() => ws.writeText('../outside.txt', 'x'), WorkspaceBoundaryError);
    await assert.rejects(() => ws.writeText('small.txt', 'a\0b'), WorkspaceBoundaryError);
    await assert.rejects(() => ws.writeText('small.txt', 'x'.repeat(101)), /文件过大/);
    assert.equal(await fs.readFile(path.join(root, 'small.txt'), 'utf8'), 'ok\n');
  });
});

test('walkFiles 跳过敏感路径（.env/私钥/.ssh）', async () => {
  await withTempDir(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, '.ssh'), { recursive: true });
    await fs.mkdir(path.join(root, 'config'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'ok', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'SECRET=1', 'utf8');
    await fs.writeFile(path.join(root, 'config', '.env.local'), 'SECRET=2', 'utf8');
    await fs.writeFile(path.join(root, 'id_rsa'), 'KEY', 'utf8');
    await fs.writeFile(path.join(root, '.ssh', 'config'), 'Host *', 'utf8');
    const ws = new WorkspaceFS(root);
    const files: string[] = [];
    for await (const rel of ws.walkFiles()) files.push(rel);
    assert.deepEqual(files, ['src/a.ts']);
  });
});

test('listDir 忽略生成目录并按目录优先排序', async () => {
  await withTempDir(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(root, 'README.md'), '# hi', 'utf8');
    await fs.writeFile(path.join(root, 'src', 'a.ts'), '', 'utf8');
    const ws = new WorkspaceFS(root);
    const entries = await ws.listDir();
    assert.deepEqual(
      entries.map((e) => `${e.kind}:${e.name}`),
      ['dir:src', 'file:README.md'],
    );
  });
});
