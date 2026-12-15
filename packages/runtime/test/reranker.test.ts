import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SearchResult } from '@loom/indexer';
import { SqliteVectorStore, MemoryVectorStore } from '@loom/indexer';
import { createModelReranker } from '../src/infrastructure/reranker.ts';
import { createSearchStack } from '../src/infrastructure/search-setup.ts';
import type { SummaryCompletionClient } from '../src/infrastructure/summarizer.ts';

const candidates: SearchResult[] = [
  { path: 'src/a.ts', symbol: 'layout', kind: 'function', startLine: 1, endLine: 5, score: 10, reason: 'lexical', text: 'layout grid' },
  { path: 'src/auth.ts', symbol: 'verifyPassword', kind: 'function', startLine: 1, endLine: 8, score: 8, reason: 'lexical', text: 'verify password hash' },
  { path: 'src/b.ts', symbol: 'unrelated', kind: 'function', startLine: 1, endLine: 3, score: 6, reason: 'lexical', text: 'other' },
];

test('createModelReranker：调用模型 JSON 打分并按模型分数重排', async () => {
  let capturedUser = '';
  const client: SummaryCompletionClient = {
    async complete(req) {
      capturedUser = req.messages[1]?.content ?? '';
      return {
        text: '```json\n{"scores":[{"index":0,"score":1,"reason":"无关"},{"index":1,"score":9,"reason":"密码校验"},{"index":2,"score":2}]}\n```',
      };
    },
  };
  const reranker = createModelReranker(client);
  const ranked = await reranker('verify password', candidates);
  assert.ok(ranked);
  assert.deepEqual(
    ranked.map((item) => item.symbol),
    ['verifyPassword', 'unrelated', 'layout'],
  );
  assert.equal(ranked[0]?.score, 9);
  assert.match(ranked[0]?.reason ?? '', /\+rerank$/);
  const payload = JSON.parse(capturedUser) as { query: string; candidates: Array<{ index: number }> };
  assert.equal(payload.query, 'verify password');
  assert.equal(payload.candidates.length, 3);
});

test('createModelReranker：模型失败或输出非法时保留原排序并回调 onError', async () => {
  const errors: unknown[] = [];
  const failing: SummaryCompletionClient = {
    async complete() {
      throw new Error('model down');
    },
  };
  const reranker = createModelReranker(failing, { onError: (err) => errors.push(err) });
  const ranked = await reranker('q', candidates);
  assert.deepEqual(ranked, candidates);
  assert.equal(errors.length, 1);

  const invalid: SummaryCompletionClient = {
    async complete() {
      return { text: 'not json' };
    },
  };
  const reranker2 = createModelReranker(invalid, { onError: (err) => errors.push(err) });
  assert.deepEqual(await reranker2('q', candidates), candidates);
  assert.equal(errors.length, 2);
});

test('createSearchStack：默认 SQLite 向量库、可注入向量库与可选 reranker', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-stack-'));
  try {
    const stack = createSearchStack({ workspaceRoot: dir, indexDir: dir, rerankModel: 'deepseek-chat' });
    assert.equal(stack.embeddingProvider.name, 'hashing');
    assert.ok(stack.vectorStore instanceof SqliteVectorStore);
    assert.equal(stack.searchReranker, undefined);
    stack.vectorStore.close?.();

    const memory = new MemoryVectorStore();
    const withRerank = createSearchStack({
      workspaceRoot: dir,
      vectorStore: memory,
      completionClient: { async complete() { return { text: '{"scores":[]}' }; } },
      rerankModel: 'deepseek-chat',
    });
    assert.equal(withRerank.vectorStore, memory);
    assert.equal(withRerank.rerankLabel, 'deepseek-chat');
    assert.ok(typeof withRerank.searchReranker === 'function');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
