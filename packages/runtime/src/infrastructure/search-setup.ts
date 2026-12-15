import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  HashingEmbeddingProvider,
  MemoryVectorStore,
  SqliteVectorStore,
  type EmbeddingProvider,
  type SearchReranker,
  type VectorStore,
} from '@loom/indexer';
import { createModelReranker } from './reranker.ts';
import type { SummaryCompletionClient } from './summarizer.ts';

export interface SearchStackOptions {
  workspaceRoot: string;
  indexDir?: string;
  completionClient?: SummaryCompletionClient;
  rerankModel?: string;
  embeddingProvider?: EmbeddingProvider;
  vectorStore?: VectorStore;
  onRerankError?: (err: unknown) => void;
}

export interface SearchStack {
  embeddingProvider: EmbeddingProvider;
  vectorStore: VectorStore;
  searchReranker?: SearchReranker;
  vectorLabel: string;
  rerankLabel?: string;
}

/** 统一装配检索增强栈：向量库（默认 SQLite 持久化）+ 可选小模型 reranker。 */
export function createSearchStack(opts: SearchStackOptions): SearchStack {
  const embeddingProvider = opts.embeddingProvider ?? new HashingEmbeddingProvider();
  let vectorStore: VectorStore;
  let vectorLabel: string;
  if (opts.vectorStore) {
    vectorStore = opts.vectorStore;
    vectorLabel = 'injected';
  } else {
    try {
      const dir = opts.indexDir ?? path.join(os.homedir(), '.loom', 'index');
      const workspaceHash = createHash('sha256')
        .update(path.resolve(opts.workspaceRoot))
        .digest('hex')
        .slice(0, 12);
      const sqliteStore = new SqliteVectorStore(path.join(dir, `${workspaceHash}.sqlite`));
      vectorStore = sqliteStore;
      vectorLabel = `sqlite:${sqliteStore.filePath}`;
    } catch (err) {
      vectorStore = new MemoryVectorStore();
      vectorLabel = `memory (sqlite unavailable: ${err instanceof Error ? err.message : String(err)})`;
    }
  }

  let searchReranker: SearchReranker | undefined;
  let rerankLabel: string | undefined;
  if (opts.completionClient) {
    searchReranker = createModelReranker(opts.completionClient, {
      ...(opts.onRerankError ? { onError: opts.onRerankError } : {}),
    });
    rerankLabel = opts.rerankModel ?? 'model';
  }
  return {
    embeddingProvider,
    vectorStore,
    ...(searchReranker ? { searchReranker } : {}),
    vectorLabel,
    ...(rerankLabel ? { rerankLabel } : {}),
  };
}
