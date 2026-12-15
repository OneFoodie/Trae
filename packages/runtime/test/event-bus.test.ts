import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../src/infrastructure/event-bus.ts';

test('EventBus 递增 seq、订阅/退订与按 seq 重放', () => {
  const bus = new EventBus();
  const received: number[] = [];
  const unsubscribe = bus.subscribe((event) => received.push(event.seq));
  const first = bus.append('s1', 'model.delta', { text: 'a' });
  const second = bus.append('s1', 'model.delta', { text: 'b' });
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  unsubscribe();
  bus.append('s1', 'model.delta', { text: 'c' });
  assert.deepEqual(received, [1, 2]);

  const replayed = bus.replay(1);
  assert.deepEqual(replayed.map((e) => e.seq), [2, 3]);
  assert.deepEqual(bus.all().map((e) => e.seq), [1, 2, 3]);
});

test('监听器抛错不破坏 append 与后续监听器', () => {
  const bus = new EventBus();
  const originalError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    let called = false;
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe(() => {
      called = true;
    });
    const event = bus.append('s1', 'error', { code: 'X', message: 'm', retryable: false });
    assert.equal(event.seq, 1);
    assert.equal(called, true);
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
  }
});
