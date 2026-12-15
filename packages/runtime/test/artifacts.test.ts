import test from 'node:test';
import assert from 'node:assert/strict';
import { ArtifactStore } from '../src/infrastructure/artifacts.ts';

test('ArtifactStore 存取、摘要与超过总字节上限时淘汰最旧', () => {
  const store = new ArtifactStore({ maxBytes: 20 });
  const first = store.put('aaaa', 'tool');
  assert.equal(store.get(first.id), 'aaaa');
  assert.match(first.summary, /4 bytes/);
  const second = store.put('b'.repeat(18), 'tool');
  assert.equal(store.has(first.id), false);
  assert.equal(store.has(second.id), true);
  assert.ok(store.bytes <= 20);
  assert.equal(store.get('missing'), undefined);

  const large = store.put('z'.repeat(50), 'tool');
  assert.equal(store.has(large.id), true, '单个超限 artifact 仍保留，避免丢失当前结果');
});
