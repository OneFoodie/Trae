import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import { EventBus } from '../src/infrastructure/event-bus.ts';
import { JsonlEventStore } from '../src/infrastructure/event-store.ts';
import type { EventStore } from '../src/domain/ports.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ev-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('JSONL 事件存储：落盘、按 seq 回放、跨实例续写', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'nested', 'events.jsonl');
    const store = new JsonlEventStore(file);
    const bus = new EventBus({ store });
    bus.append('s1', 'model.delta', { text: 'a' });
    bus.append('s1', 'model.delta', { text: 'b' });
    bus.append('s1', 'model.delta', { text: 'c' });
    assert.deepEqual(
      store.replay().map((e) => e.seq),
      [1, 2, 3],
    );
    assert.deepEqual(
      store.replay(1).map((e) => e.seq),
      [2, 3],
    );
    await bus.close();

    const store2 = new JsonlEventStore(file);
    const bus2 = new EventBus({ store: store2 });
    const fourth = bus2.append('s1', 'model.delta', { text: 'd' });
    assert.equal(fourth.seq, 4);
    assert.deepEqual(
      bus2.replay(2).map((e) => e.seq),
      [3, 4],
    );
    await bus2.close();
  });
});

test('JSONL 日志超过 maxBytes 轮转为 .1，仍可回放两段', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'events.jsonl');
    const store = new JsonlEventStore(file, { maxBytes: 300 });
    const bus = new EventBus({ store });
    for (let i = 0; i < 3; i++) bus.append('s1', 'model.delta', { text: 'x'.repeat(40) });
    assert.equal(await fs.stat(`${file}.1`).then(() => true), true);
    assert.deepEqual(
      bus.replay().map((e) => e.seq),
      [1, 2, 3],
    );
    await bus.close();
  });
});

test('EventBus 内存保留有上限，store 回放不受影响', async () => {
  await withTempDir(async (root) => {
    const store = new JsonlEventStore(path.join(root, 'events.jsonl'));
    const bus = new EventBus({ store, maxEvents: 3 });
    for (let i = 1; i <= 5; i++) bus.append('s1', 'model.delta', { text: `m${i}` });
    assert.deepEqual(
      bus.all().map((e) => e.seq),
      [3, 4, 5],
    );
    assert.deepEqual(
      bus.replay().map((e) => e.seq),
      [1, 2, 3, 4, 5],
    );
    await bus.close();

    const memBus = new EventBus({ maxEvents: 2 });
    memBus.append('s1', 'model.delta', { text: 'a' });
    memBus.append('s1', 'model.delta', { text: 'b' });
    memBus.append('s1', 'model.delta', { text: 'c' });
    assert.deepEqual(
      memBus.replay().map((e) => e.seq),
      [2, 3],
    );
  });
});

test('EventBus 重新打开事件日志时恢复最近事件到内存', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'events.jsonl');
    const bus = new EventBus({ store: new JsonlEventStore(file) });
    for (let i = 1; i <= 4; i++) bus.append('s1', 'model.delta', { text: `m${i}` });
    await bus.close();

    const reopened = new EventBus({ store: new JsonlEventStore(file), maxEvents: 2 });
    assert.deepEqual(
      reopened.all().map((event) => event.seq),
      [3, 4],
    );
    const next = reopened.append('s1', 'model.delta', { text: 'm5' });
    assert.equal(next.seq, 5);
    await reopened.close();
  });
});

test('store 写入失败可观测，且不破坏事件分发', () => {
  const errors: unknown[] = [];
  const failingStore: EventStore = {
    append() {
      throw new Error('disk full');
    },
    replay(): AnyLoomEvent[] {
      return [];
    },
    close() {},
  };
  const bus = new EventBus({
    store: failingStore,
    onStoreError: (err) => errors.push(err),
  });
  const seen: number[] = [];
  bus.subscribe((event) => seen.push(event.seq));
  const event = bus.append('s1', 'model.delta', { text: 'ok' });
  assert.equal(event.seq, 1);
  assert.deepEqual(seen, [1]);
  assert.equal(errors.length, 1);
  assert.match(String((errors[0] as Error).message), /disk full/);
});
