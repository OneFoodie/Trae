import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceFS } from '@loom/sandbox';
import {
  CodeIndex,
  HashingEmbeddingProvider,
  MemoryVectorStore,
  OpenAiEmbeddingProvider,
  SqliteVectorStore,
  cosineSimilarity,
  type EmbeddingProvider,
} from '../src/index.ts';

test('HashingEmbeddingProvider：确定性、归一化、相关文本相似度更高', async () => {
  const provider = new HashingEmbeddingProvider(64);
  const [a, b, c] = await provider.embed([
    'export function verifyPassword(input, storedHash) { return input === storedHash; }',
    'function verifyPassword(input, hash) { return hash === input; }',
    'class LayoutGrid { renderColumns() {} }',
  ]);
  assert.ok(a && b && c);
  const norm = Math.sqrt(a.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6);
  assert.ok(cosineSimilarity(a, b) > cosineSimilarity(a, c));
  const again = await provider.embed(['export function verifyPassword(input, storedHash) { return input === storedHash; }']);
  assert.deepEqual(again[0], a);
});

test('OpenAiEmbeddingProvider：兼容 /embeddings 协议并按 index 排序还原', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const fakeFetch = (async (url: unknown, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      auth: headers.authorization ?? '',
    });
    return new Response(
      JSON.stringify({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;
  const provider = new OpenAiEmbeddingProvider({
    apiKey: 'k',
    model: 'embed-model',
    baseUrl: 'https://embed.example/v1/',
    fetchImpl: fakeFetch,
  });
  const vectors = await provider.embed(['first', 'second']);
  assert.deepEqual(vectors, [
    [1, 0],
    [0, 1],
  ]);
  assert.equal(calls[0]?.url, 'https://embed.example/v1/embeddings');
  assert.equal(calls[0]?.auth, 'Bearer k');
  assert.equal(calls[0]?.body.model, 'embed-model');
  assert.deepEqual(calls[0]?.body.input, ['first', 'second']);

  const failing = new OpenAiEmbeddingProvider({
    apiKey: 'k',
    fetchImpl: (async () => new Response('secret-detail', { status: 401 })) as unknown as typeof fetch,
  });
  await assert.rejects(
    () => failing.embed(['x']),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 401/);
      assert.doesNotMatch(err.message, /secret-detail/);
      return true;
    },
  );
});

test('MemoryVectorStore 与 SqliteVectorStore：增删查与跨实例持久化', async () => {
  const memory = new MemoryVectorStore();
  await memory.upsert([
    { id: 'a', vector: [1, 0], metadata: { path: 'a.ts' } },
    { id: 'b', vector: [0, 1], metadata: { path: 'b.ts' } },
  ]);
  const hits = await memory.search([1, 0], { limit: 1 });
  assert.equal(hits[0]?.id, 'a');
  assert.equal(hits[0]?.score, 1);
  await memory.delete(['a']);
  assert.equal(memory.size(), 1);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-vec-'));
  try {
    const file = path.join(dir, 'nested', 'vectors.sqlite');
    const store = new SqliteVectorStore(file);
    await store.upsert([
      { id: 'x', vector: [1, 0], metadata: { symbol: 'verify' } },
      { id: 'y', vector: [0, 1], metadata: { symbol: 'layout' } },
    ]);
    const sqliteHits = await store.search([1, 0], { limit: 2 });
    assert.equal(sqliteHits[0]?.id, 'x');
    assert.equal(sqliteHits[0]?.metadata?.symbol, 'verify');
    store.close();

    const reopened = new SqliteVectorStore(file);
    assert.equal(reopened.size(), 2);
    await reopened.delete(['x']);
    assert.equal(reopened.size(), 1);
    reopened.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CodeIndex 向量语义层：补充无词法命中的语义块并随文件变更增量更新', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-vec-index-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'security.ts'),
      'export function checkCredentials(user, pwd) {\n  return user === pwd;\n}\n',
      'utf8',
    );
    const embeddingProvider: EmbeddingProvider = {
      name: 'fake',
      async embed(texts) {
        return texts.map((text) =>
          text.includes('checkCredentials') || text.includes('auth') ? [1, 0] : [0, 1],
        );
      },
    };
    const vectorStore = new MemoryVectorStore();
    const index = new CodeIndex(new WorkspaceFS(root), { embeddingProvider, vectorStore });
    const results = await index.search('auth');
    assert.ok(results.some((item) => item.symbol === 'checkCredentials' && item.reason.includes('vector')));
    assert.equal(vectorStore.size(), 1);

    await fs.appendFile(
      path.join(root, 'src', 'security.ts'),
      '\nexport function verifyToken(token) {\n  return Boolean(token);\n}\n',
      'utf8',
    );
    await index.refresh();
    assert.equal(vectorStore.size(), 2, '文件变更后应替换旧块并写入新块');
    const second = await index.search('auth');
    assert.ok(second.some((item) => item.symbol === 'checkCredentials'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
