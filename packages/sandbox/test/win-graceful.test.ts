import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AProcessSandbox } from '../src/index.ts';

const isWindows = process.platform === 'win32';

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-win-term-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const GRACE_CHILD = `
import fs from 'node:fs';
const marker = process.argv[2];
process.on('SIGBREAK', () => {
  fs.writeFileSync(marker, 'graceful');
  setTimeout(() => process.exit(0), 50);
});
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);
`;

const GRAND_CHILD = `
import fs from 'node:fs';
const heartbeat = process.argv[2];
setInterval(() => fs.writeFileSync(heartbeat, String(Date.now())), 80);
`;

const IGNORE_CHILD = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [grandScript, heartbeat, pidFile] = process.argv.slice(2);
const grand = spawn(process.execPath, [grandScript, heartbeat], { stdio: 'ignore' });
fs.writeFileSync(pidFile, JSON.stringify({ child: process.pid, grand: grand.pid }));
process.on('SIGBREAK', () => {});
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);
`;

test(
  'Windows 超时：先发 CTRL_BREAK 优雅停止，子进程完成清理',
  { skip: !isWindows, timeout: 15000 },
  async () => {
    await withTempDir(async (root) => {
      const childScript = path.join(root, 'grace-child.mjs');
      const marker = path.join(root, 'marker.txt');
      await fs.writeFile(childScript, GRACE_CHILD, 'utf8');
      const sandbox = new AProcessSandbox(root);
      let onReady: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        onReady = resolve;
      });
      const command = `& ${psQuote(process.execPath)} ${psQuote(childScript)} ${psQuote(marker)}`;
      const running = sandbox.exec(command, {
        timeoutMs: 2500,
        onChunk: (chunk) => {
          if (chunk.stream === 'stdout' && chunk.text.includes('READY')) onReady?.();
        },
      });
      await ready;
      const res = await running;
      assert.equal(res.timedOut, true);
      assert.equal(res.ok, false);
      assert.equal(await fs.readFile(marker, 'utf8'), 'graceful');
    });
  },
);

test(
  'Windows 中断：AbortSignal 触发优雅停止而非直接强杀',
  { skip: !isWindows, timeout: 15000 },
  async () => {
    await withTempDir(async (root) => {
      const childScript = path.join(root, 'grace-child.mjs');
      const marker = path.join(root, 'marker.txt');
      await fs.writeFile(childScript, GRACE_CHILD, 'utf8');
      const sandbox = new AProcessSandbox(root);
      const controller = new AbortController();
      let onReady: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        onReady = resolve;
      });
      const command = `& ${psQuote(process.execPath)} ${psQuote(childScript)} ${psQuote(marker)}`;
      const running = sandbox.exec(command, {
        timeoutMs: 10_000,
        signal: controller.signal,
        onChunk: (chunk) => {
          if (chunk.stream === 'stdout' && chunk.text.includes('READY')) onReady?.();
        },
      });
      await ready;
      controller.abort();
      const res = await running;
      assert.equal(res.aborted, true);
      assert.equal(res.ok, false);
      assert.equal(await fs.readFile(marker, 'utf8'), 'graceful');
    });
  },
);

test(
  'Windows 忽略 CTRL_BREAK：宽限期后 Job Object 整树强杀',
  { skip: !isWindows, timeout: 20000 },
  async () => {
    await withTempDir(async (root) => {
      const childScript = path.join(root, 'ignore-child.mjs');
      const grandScript = path.join(root, 'grand-child.mjs');
      const heartbeat = path.join(root, 'heartbeat.txt');
      const pidFile = path.join(root, 'pids.json');
      await fs.writeFile(childScript, IGNORE_CHILD, 'utf8');
      await fs.writeFile(grandScript, GRAND_CHILD, 'utf8');
      const sandbox = new AProcessSandbox(root);
      let onReady: (() => void) | undefined;
      const ready = new Promise<void>((resolve) => {
        onReady = resolve;
      });
      const command = `& ${psQuote(process.execPath)} ${psQuote(childScript)} ${psQuote(grandScript)} ${psQuote(heartbeat)} ${psQuote(pidFile)}`;
      const running = sandbox.exec(command, {
        timeoutMs: 2000,
        onChunk: (chunk) => {
          if (chunk.stream === 'stdout' && chunk.text.includes('READY')) onReady?.();
        },
      });
      await ready;
      await new Promise((resolve) => setTimeout(resolve, 250));
      const res = await running;
      assert.equal(res.timedOut, true);
      assert.equal(res.ok, false);
      assert.ok(res.durationMs >= 2000, `duration=${res.durationMs}`);

      const before = await fs.readFile(heartbeat, 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 400));
      const after = await fs.readFile(heartbeat, 'utf8');
      assert.equal(after, before, 'grandchild 仍在写心跳，说明整树未被回收');
    });
  },
);
