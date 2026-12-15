import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SESSION_TITLE,
  deriveSessionTitle,
  isValidSessionId,
  reconstructHistory,
  validateSessionTitle,
} from '../server/domain/sessions.ts';
import { SessionStore } from '../server/infrastructure/session-store.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sessions-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('deriveSessionTitle 与 validateSessionTitle', () => {
  assert.equal(deriveSessionTitle('   '), DEFAULT_SESSION_TITLE);
  assert.equal(deriveSessionTitle('  列出\n  项目   结构  '), '列出 项目 结构');
  const long = deriveSessionTitle('a'.repeat(100));
  assert.equal(long.length, 48);
  assert.equal(long.endsWith('…'), true);
  assert.equal(validateSessionTitle('  新标题  '), '新标题');
  assert.throws(() => validateSessionTitle(''), /不能为空/);
  assert.throws(() => validateSessionTitle(123), /字符串/);
  assert.throws(() => validateSessionTitle('a'.repeat(81)), /80/);
  assert.throws(() => validateSessionTitle('bad\nline'), /控制字符/);
});

test('isValidSessionId 拒绝越界与非法字符', () => {
  assert.equal(isValidSessionId('ui-abc_123'), true);
  assert.equal(isValidSessionId('../evil'), false);
  assert.equal(isValidSessionId('a/b'), false);
  assert.equal(isValidSessionId('.hidden'), false);
  assert.equal(isValidSessionId(''), false);
  assert.equal(isValidSessionId('a'.repeat(65)), false);
});

test('SessionStore：创建、过滤、排序、重命名保存、删除与损坏元数据容错', async () => {
  await withTempDir(async (root) => {
    const dir = path.join(root, 'sessions');
    const store = new SessionStore(dir);
    const workspaceA = path.join(root, 'ws-a');
    const workspaceB = path.join(root, 'ws-b');
    const a1 = await store.create({ workspaceRoot: workspaceA });
    assert.equal(a1.title, DEFAULT_SESSION_TITLE);
    assert.equal(a1.titleSource, 'default');
    assert.equal(isValidSessionId(a1.id), true);
    assert.equal(store.eventsPathFor(a1.id), path.join(dir, `${a1.id}.jsonl`));

    const a2 = await store.create({ workspaceRoot: workspaceA, title: '自定义会话' });
    assert.equal(a2.titleSource, 'custom');
    const b1 = await store.create({ workspaceRoot: workspaceB, title: '其他工作区' });

    const listedA = await store.list(workspaceA);
    assert.equal(listedA.length, 2);
    assert.ok(listedA.every((item) => path.resolve(item.workspaceRoot) === path.resolve(workspaceA)));
    assert.ok(!listedA.some((item) => item.id === b1.id));

    a1.title = '重命名后';
    a1.titleSource = 'custom';
    a1.updatedAt = Date.now() + 1000;
    await store.save(a1);
    const reloaded = await store.get(a1.id);
    assert.equal(reloaded?.title, '重命名后');
    assert.equal((await store.list(workspaceA))[0]?.id, a1.id);

    await fs.writeFile(path.join(dir, 'corrupt.json'), '{bad json', 'utf8');
    await fs.writeFile(path.join(dir, '..bad.json'), '{"id":"..bad"}', 'utf8');
    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const stillListed = await store.list(workspaceA);
      assert.equal(stillListed.length, 2);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.length >= 1);

    await fs.writeFile(store.eventsPathFor(a2.id), '{"seq":1}\n', 'utf8');
    await fs.writeFile(`${store.eventsPathFor(a2.id)}.1`, '{"seq":0}\n', 'utf8');
    assert.equal(await store.remove(a2.id), true);
    assert.equal(await store.remove(a2.id), false);
    assert.equal(await store.get(a2.id), null);
    assert.equal(await fs.access(store.metaPath(a2.id)).then(() => true, () => false), false);
    assert.equal(await fs.access(store.eventsPathFor(a2.id)).then(() => true, () => false), false);
    assert.equal(
      await fs.access(`${store.eventsPathFor(a2.id)}.1`).then(() => true, () => false),
      false,
    );
    assert.deepEqual(await store.list(workspaceA).then((list) => list.map((item) => item.id)), [a1.id]);
    assert.deepEqual(await store.list(path.join(root, 'empty-ws')), []);
  });
});

test('reconstructHistory 从事件流重建对话上下文并截断', () => {
  const events = [
    { seq: 1, sessionId: 's', type: 'user.message', data: { text: '第一问' }, ts: 1 },
    { seq: 2, sessionId: 's', type: 'model.delta', data: { text: '第一' }, ts: 2 },
    { seq: 3, sessionId: 's', type: 'tool.call', data: { callId: 'c1', tool: 'read_file', input: {} }, ts: 3 },
    { seq: 4, sessionId: 's', type: 'tool.result', data: { callId: 'c1', ok: true, summary: 'ok' }, ts: 4 },
    { seq: 5, sessionId: 's', type: 'model.delta', data: { text: '答' }, ts: 5 },
    { seq: 6, sessionId: 's', type: 'turn.finished', data: { outcome: 'completed' }, ts: 6 },
    { seq: 7, sessionId: 's', type: 'user.message', data: { text: '第二问' }, ts: 7 },
    { seq: 8, sessionId: 's', type: 'model.delta', data: { text: '第二答' }, ts: 8 },
    { seq: 9, sessionId: 's', type: 'turn.finished', data: { outcome: 'completed' }, ts: 9 },
  ] as unknown as Parameters<typeof reconstructHistory>[0];
  assert.deepEqual(reconstructHistory(events), [
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '第二答' },
  ]);
  // 截断后不保留孤立的 assistant 开头消息。
  assert.deepEqual(reconstructHistory(events, 3), [
    { role: 'user', content: '第二问' },
    { role: 'assistant', content: '第二答' },
  ]);
});

test('SessionStore.create 拒绝重复 ID 并生成唯一 ID', async () => {
  await withTempDir(async (root) => {
    const store = new SessionStore(path.join(root, 'sessions'));
    const first = await store.create({ workspaceRoot: root, id: 'ui-fixed' });
    assert.equal(first.id, 'ui-fixed');
    await assert.rejects(() => store.create({ workspaceRoot: root, id: 'ui-fixed' }), /已存在/);
    const second = await store.create({ workspaceRoot: root });
    assert.notEqual(second.id, first.id);
    const tmp = (await fs.readdir(path.join(root, 'sessions'))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(tmp, []);
  });
});
