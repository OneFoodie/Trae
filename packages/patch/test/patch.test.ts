import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFS } from '@loom/sandbox';
import {
  PatchEngine,
  PatchError,
  SyntaxValidator,
  applyHunksToContent,
  applyTextEdits,
  computeHunks,
  parseUnifiedDiff,
} from '../src/index.ts';

async function withTempRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-patch-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('applyTextEdits：唯一替换、replaceAll 与歧义/未命中错误', () => {
  assert.equal(
    applyTextEdits('const a = 1;\nconst b = 2;\n', [{ oldText: 'a = 1', newText: 'a = 10' }]).content,
    'const a = 10;\nconst b = 2;\n',
  );
  assert.equal(
    applyTextEdits('x x x', [{ oldText: 'x', newText: 'y', replaceAll: true }]).content,
    'y y y',
  );
  assert.throws(() => applyTextEdits('x x', [{ oldText: 'x', newText: 'y' }]), /歧义/);
  assert.throws(() => applyTextEdits('abc', [{ oldText: 'zzz', newText: 'y' }]), /未找到匹配/);
  assert.throws(() => applyTextEdits('abc', []), /至少需要一个/);
});

test('computeHunks 生成结构化增删行', () => {
  const hunks = computeHunks('a\nb\nc\n', 'a\nB\nc\n');
  assert.equal(hunks.length, 1);
  assert.deepEqual(
    hunks[0]!.lines.filter((l) => l.kind !== 'context').map((l) => `${l.kind}:${l.text}`),
    ['del:b', 'add:B'],
  );
  assert.deepEqual(computeHunks('same', 'same'), []);
});

test('parseUnifiedDiff + applyHunksToContent：偏移与行尾空白容错', () => {
  const patch = [
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,3 @@',
    ' const x = 1;',
    '-const y = 2;   ',
    '+const y = 3;',
    ' const z = 3;',
  ].join('\n');
  const parsed = parseUnifiedDiff(patch);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.path, 'src/a.ts');
  const content = '// header\nconst x = 1;\nconst y = 2;\nconst z = 3;\n';
  const result = applyHunksToContent(content, parsed[0]!.hunks);
  assert.equal(result.content, '// header\nconst x = 1;\nconst y = 3;\nconst z = 3;\n');
  // 上下文不匹配时抛错且不返回半成品。
  assert.throws(() => applyHunksToContent('nothing here\n', parsed[0]!.hunks), /上下文不匹配/);
  assert.throws(
    () => parseUnifiedDiff('--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+hi'),
    /暂不支持/,
  );

  // 内容行本身以 `--` / `++` 开头时不应被误判为文件头。
  const tricky = [
    '--- a/x.md',
    '+++ b/x.md',
    '@@ -1,2 +1,2 @@',
    ' title',
    '--- old heading',
    '+++ new heading',
  ].join('\n');
  const parsedTricky = parseUnifiedDiff(tricky);
  assert.equal(parsedTricky[0]!.path, 'x.md');
  assert.deepEqual(
    parsedTricky[0]!.hunks[0]!.lines.map((l) => `${l.kind}:${l.text}`),
    ['context:title', 'del:-- old heading', 'add:++ new heading'],
  );
  const applied = applyHunksToContent('title\n-- old heading\n', parsedTricky[0]!.hunks);
  assert.equal(applied.content, 'title\n++ new heading\n');
});

test('SyntaxValidator：tree-sitter 识别非法 TypeScript 并跳过未知扩展名', async () => {
  const validator = new SyntaxValidator();
  assert.equal(await validator.validate('src/ok.ts', 'export function f(): number { return 1; }\n'), null);
  const bad = await validator.validate('src/bad.ts', 'export function f( {\n');
  assert.ok(bad?.includes('语法错误'));
  assert.ok(bad?.includes('src/bad.ts:'));
  const brokenJson = await validator.validate('data.json', '{"a": }');
  assert.ok(brokenJson?.includes('语法错误'));
  assert.equal(await validator.validate('README.md', '# hi'), null);
});

test('PatchEngine.editFile：保留 CRLF、生成 diff、语法失败不落盘、影子撤销', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'app.ts');
    const original = 'export function add(a: number, b: number): number {\r\n  return a + b;\r\n}\r\n';
    await fs.writeFile(file, original, 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root));

    const summary = await engine.editFile(
      'src/app.ts',
      [{ oldText: 'return a + b;', newText: 'return a + b + 0;' }],
      { toolCallId: 'c1' },
    );
    assert.equal(summary.path, 'src/app.ts');
    assert.ok(summary.hunks.length > 0);
    assert.notEqual(summary.beforeHash, summary.afterHash);
    const after = await fs.readFile(file, 'utf8');
    assert.equal(after, 'export function add(a: number, b: number): number {\r\n  return a + b + 0;\r\n}\r\n');

    // 非法语法：拒绝写入，原文件保持不变。
    await assert.rejects(
      () => engine.editFile('src/app.ts', [{ oldText: 'return a + b + 0;', newText: 'return ; ; {' }]),
      PatchError,
    );
    assert.equal(await fs.readFile(file, 'utf8'), after);

    // 撤销恢复原始字节。
    const undone = engine.undoLast();
    assert.deepEqual(undone.restored, ['src/app.ts']);
    assert.deepEqual(undone.skipped, []);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    assert.equal(engine.undoLast().checkpointId, undefined);
  });
});

test('PatchEngine.createFile：新建、拒绝覆盖与语法失败、撤销删除文件', async () => {
  await withTempRepo(async (root) => {
    const engine = new PatchEngine(new WorkspaceFS(root));
    const summary = await engine.createFile('src/new.ts', 'export const n = 1;\n', { toolCallId: 'c-new' });
    assert.equal(summary.path, 'src/new.ts');
    assert.ok(summary.hunks.length > 0);
    assert.equal(await fs.readFile(path.join(root, 'src', 'new.ts'), 'utf8'), 'export const n = 1;\n');

    await assert.rejects(
      () => engine.createFile('src/new.ts', 'export const n = 2;\n'),
      /已存在/,
    );
    await assert.rejects(
      () => engine.createFile('src/bad.ts', 'export function broken( {\n'),
      /语法错误/,
    );
    await assert.rejects(
      () => engine.createFile('src/empty/', 'x'),
      /非法文件路径/,
    );
    // writeFile 支持覆盖已有文件，并可撤销恢复原内容。
    const rewritten = await engine.writeFile('src/new.ts', 'export const n = 2;\n', { toolCallId: 'w-over' });
    assert.equal(rewritten.created, false);
    assert.equal(await fs.readFile(path.join(root, 'src', 'new.ts'), 'utf8'), 'export const n = 2;\n');
    const undoneOverwrite = engine.undoLast();
    assert.deepEqual(undoneOverwrite.restored, ['src/new.ts']);
    assert.equal(await fs.readFile(path.join(root, 'src', 'new.ts'), 'utf8'), 'export const n = 1;\n');
    const undone = engine.undoLast();
    assert.deepEqual(undone.restored, ['src/new.ts']);
    assert.equal(await fs.access(path.join(root, 'src', 'new.ts')).then(() => true).catch(() => false), false);
  });
});

test('PatchEngine.rejectHunk：按 hunk 反向回滚，冲突或重复拒绝时报错', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'a.ts');
    const original = 'export function f(): number {\n  const a = 1;\n  return a;\n}\n';
    await fs.writeFile(file, original, 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root));
    const edit = await engine.editFile('src/a.ts', [{ oldText: 'const a = 1;', newText: 'const a = 2;' }]);
    assert.equal(edit.hunks.length, 1);
    const rejected = await engine.rejectHunk('src/a.ts', edit.hunks[0]!);
    assert.equal(rejected.path, 'src/a.ts');
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await assert.rejects(() => engine.rejectHunk('src/a.ts', edit.hunks[0]!), /无法拒绝/);

    // 文件被用户改动后拒绝 hunk 不应覆盖用户内容。
    const edit2 = await engine.editFile('src/a.ts', [{ oldText: 'const a = 1;', newText: 'const a = 3;' }]);
    await fs.writeFile(file, 'export function f(): number {\n  const a = 1;\n  return a;\n}\n// user edit\n', 'utf8');
    await assert.rejects(
      () => engine.rejectHunk('src/a.ts', edit2.hunks[0]!),
      /无法拒绝|上下文不匹配/,
    );
  });
});

test('影子撤销：用户手改后的文件冲突跳过，不覆盖用户改动', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const file = path.join(root, 'src', 'a.ts');
    await fs.writeFile(file, 'export const a = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    await engine.editFile('src/a.ts', [{ oldText: 'a = 1', newText: 'a = 2' }]);
    await fs.writeFile(file, 'export const a = 999;\n', 'utf8');
    const undone = engine.undoLast();
    assert.deepEqual(undone.restored, []);
    assert.deepEqual(undone.skipped, ['src/a.ts']);
    assert.equal(await fs.readFile(file, 'utf8'), 'export const a = 999;\n');
  });
});

test('PatchEngine.applyPatch：批量原子应用、undoAll 逆序撤销', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const a = path.join(root, 'src', 'a.ts');
    const b = path.join(root, 'src', 'b.ts');
    await fs.writeFile(a, 'export const a = 1;\nexport const a2 = 2;\n', 'utf8');
    await fs.writeFile(b, 'export const b = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root));

    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' export const a = 1;',
      '-export const a2 = 2;',
      '+export const a2 = 3;',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,1 +1,1 @@',
      '-export const b = 1;',
      '+export const b = 2;',
    ].join('\n');
    const summaries = await engine.applyPatch(patch);
    assert.deepEqual(
      summaries.map((s) => s.path),
      ['src/a.ts', 'src/b.ts'],
    );
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\nexport const a2 = 3;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 2;\n');

    await engine.editFile('src/b.ts', [{ oldText: 'b = 2', newText: 'b = 3' }]);
    const all = engine.undoAll();
    assert.deepEqual(all.restored.sort(), ['src/a.ts', 'src/b.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\nexport const a2 = 2;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 1;\n');
  });
});

test('applyPatch 任一文件语法错误则整批不落盘', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const a = path.join(root, 'src', 'a.ts');
    await fs.writeFile(a, 'export const a = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root));
    const badPatch = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,1 @@',
      '-export const a = 1;',
      '+export const a = ;',
    ].join('\n');
    await assert.rejects(() => engine.applyPatch(badPatch), /语法错误/);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\n');
  });
});

test('影子归因：按 tag 查找检查点、预演并按子集精确回退且保留其他节点改动', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const a = path.join(root, 'src', 'a.ts');
    const b = path.join(root, 'src', 'b.ts');
    await fs.writeFile(a, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(b, 'export const b = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    await engine.editFile('src/a.ts', [{ oldText: 'a = 1', newText: 'a = 2' }], {
      toolCallId: 'e1',
      tags: ['r1:n1:1', 'r1:n1'],
      label: 'node1 attempt1',
    });
    await engine.editFile('src/b.ts', [{ oldText: 'b = 1', newText: 'b = 2' }], {
      toolCallId: 'e2',
      tags: ['r1:n2:1', 'r1:n2'],
    });
    await engine.editFile('src/a.ts', [{ oldText: 'a = 2', newText: 'a = 3' }], {
      toolCallId: 'e3',
      tags: ['r1:n1:2', 'r1:n1'],
    });
    const node1Ids = engine.findByTag('r1:n1');
    assert.equal(node1Ids.length, 2);
    const preview = engine.previewUndo(node1Ids);
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.files, ['src/a.ts']);
    assert.equal(preview.checkpoints, 2);

    const undone = engine.undoSet(node1Ids);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.restored, ['src/a.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 2;\n');
    assert.deepEqual(engine.findByTag('r1:n1'), []);
    assert.equal(engine.findByTag('r1:n2').length, 1);
  });
});

test('影子子集撤销：任一文件被用户手改则整批原子失败，不写入任何文件', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const a = path.join(root, 'src', 'a.ts');
    const b = path.join(root, 'src', 'b.ts');
    await fs.writeFile(a, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(b, 'export const b = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    await engine.editFile('src/a.ts', [{ oldText: 'a = 1', newText: 'a = 2' }], {
      toolCallId: 'e1',
      tags: ['r1:n1'],
    });
    await engine.editFile('src/b.ts', [{ oldText: 'b = 1', newText: 'b = 2' }], {
      toolCallId: 'e2',
      tags: ['r1:n2'],
    });
    await fs.writeFile(b, 'export const b = 999;\n', 'utf8');
    const ids = [...engine.findByTag('r1:n1'), ...engine.findByTag('r1:n2')];
    const preview = engine.previewUndo(ids);
    assert.equal(preview.ok, false);
    assert.deepEqual(preview.conflicts, ['src/b.ts']);

    const failed = engine.undoSet(ids);
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.restored, []);
    assert.deepEqual(failed.conflicts, ['src/b.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 2;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 999;\n');
    // 检查点未被消耗，单独撤销未冲突节点仍可成功。
    const single = engine.undoSet(engine.findByTag('r1:n1'));
    assert.equal(single.ok, true);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 999;\n');
  });
});

test('影子快照：snapshotAt/restoreSnapshot 恢复指定序号状态并丢弃之后检查点', async () => {
  await withTempRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const a = path.join(root, 'src', 'a.ts');
    const b = path.join(root, 'src', 'b.ts');
    await fs.writeFile(a, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(b, 'export const b = 1;\n', 'utf8');
    const engine = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    assert.equal(engine.currentSnapshotSeq(), 0);
    await engine.editFile('src/a.ts', [{ oldText: 'a = 1', newText: 'a = 2' }], {
      toolCallId: 'e1',
      tags: ['r1:n1'],
    });
    const seq = engine.currentSnapshotSeq();
    assert.equal(seq, 1);
    await engine.editFile('src/b.ts', [{ oldText: 'b = 1', newText: 'b = 2' }], {
      toolCallId: 'e2',
      tags: ['r1:n2'],
    });
    await engine.editFile('src/a.ts', [{ oldText: 'a = 2', newText: 'a = 3' }], {
      toolCallId: 'e3',
      tags: ['r1:n2'],
    });
    const snapshot = engine.snapshotAt(seq);
    assert.deepEqual(
      snapshot.files.map((file) => file.path),
      ['src/a.ts', 'src/b.ts'],
    );

    const restored = engine.restoreSnapshot(seq);
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.restored, ['src/a.ts', 'src/b.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 2;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 1;\n');
    assert.equal(engine.currentSnapshotSeq(), seq);

    // 用户手改后恢复快照：冲突且整批不落盘。
    await engine.editFile('src/a.ts', [{ oldText: 'a = 2', newText: 'a = 3' }], {
      toolCallId: 'e4',
      tags: ['r1:n3'],
    });
    await fs.writeFile(a, 'export const a = 777;\n', 'utf8');
    const conflict = engine.restoreSnapshot(seq);
    assert.equal(conflict.ok, false);
    assert.deepEqual(conflict.conflicts, ['src/a.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 777;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 1;\n');
  });
});
