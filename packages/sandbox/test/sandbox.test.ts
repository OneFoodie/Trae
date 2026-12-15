import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AProcessSandbox, WorkspaceBoundaryError } from '../src/index.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sb-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('A 档执行只读命令并返回输出', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    const res = await sandbox.exec('node -p "1+1"');
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.trim(), '2');
    assert.equal(res.timedOut, false);
  });
});

test('环境变量白名单：敏感变量不泄漏，显式注入生效', async () => {
  await withTempDir(async (root) => {
    const previous = process.env.LOOM_TEST_SECRET;
    process.env.LOOM_TEST_SECRET = 'do-not-leak';
    try {
      const sandbox = new AProcessSandbox(root);
      const res = await sandbox.exec(
        'node -p "JSON.stringify({secret: process.env.LOOM_TEST_SECRET ?? null, injected: process.env.LOOM_INJECTED ?? null})"',
        { env: { LOOM_INJECTED: 'ok' } },
      );
      assert.equal(res.ok, true, res.stderr);
      const parsed = JSON.parse(res.stdout.trim()) as { secret: string | null; injected: string | null };
      assert.equal(parsed.secret, null);
      assert.equal(parsed.injected, 'ok');
    } finally {
      if (previous === undefined) delete process.env.LOOM_TEST_SECRET;
      else process.env.LOOM_TEST_SECRET = previous;
    }
  });
});

test('超时终止进程组并返回 timedOut', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    const res = await sandbox.exec('node -e "setTimeout(() => {}, 5000)"', { timeoutMs: 200 });
    assert.equal(res.timedOut, true);
    assert.equal(res.ok, false);
    assert.ok(res.durationMs < 4500, `duration=${res.durationMs}`);
  });
});

test('输出超过上限时截断并标记 truncated', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    const res = await sandbox.exec('node -e "process.stdout.write(\'x\'.repeat(5000))"', { maxOutputBytes: 128 });
    assert.equal(res.ok, true);
    assert.equal(res.truncated, true);
    assert.equal(res.stdout.length, 128);
  });
});

test('已中断信号不启动进程', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    const controller = new AbortController();
    controller.abort();
    const res = await sandbox.exec('node -p "1"', { signal: controller.signal });
    assert.equal(res.aborted, true);
    assert.equal(res.ok, false);
    assert.equal(res.stdout, '');
  });
});

test('cwd 越界被拒绝', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    await assert.rejects(() => sandbox.exec('node -p "1"', { cwd: '..' }), WorkspaceBoundaryError);
  });
});
