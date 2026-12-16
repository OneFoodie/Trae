import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { isSensitivePath } from '@loom/protocol';
import type { Workspace } from '@loom/sandbox';
import {
  chunkKey,
  clip,
  identifierSet,
  tokenizeQuery,
  type CodeChunk,
  type SearchOptions,
  type SearchResult,
  type SearchReranker,
} from '../domain/search.ts';
import { HashingEmbeddingProvider, type EmbeddingProvider } from './embeddings.ts';
import { MemoryVectorStore, type VectorStore } from './vector-store.ts';
import { parseCode } from './parser.ts';

interface IndexFile {
  stamp: string;
  chunks: CodeChunk[];
}
/**
 * M3 代码索引与检索漏斗：
 * L1 词法（符号/路径/文本命中）+ L2 结构（tree-sitter 符号块 + 调用图扩一跳）+ L3 语义近似（标识符集合余弦）；
 * 重排支持注入小模型 reranker，默认按综合分排序；打包按依赖关系让被调用者在前。
 */
export interface CodeIndexOptions {
  reranker?: SearchReranker;
  embeddingProvider?: EmbeddingProvider;
  vectorStore?: VectorStore;
}

export class CodeIndex {
  private readonly files = new Map<string, IndexFile>();
  private readonly reranker: SearchReranker | undefined;
  private readonly embeddingProvider: EmbeddingProvider;
  private readonly vectorStore: VectorStore;
  private readonly fileVectorIds = new Map<string, string[]>();

  constructor(
    private readonly workspace: Workspace,
    opts: CodeIndexOptions = {},
  ) {
    this.reranker = opts.reranker;
    this.embeddingProvider = opts.embeddingProvider ?? new HashingEmbeddingProvider();
    this.vectorStore = opts.vectorStore ?? new MemoryVectorStore();
  }

  async refresh(): Promise<void> {
    await this.sync();
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchResult[]> {
    await this.sync();
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return [];
    const pathPrefix = opts.path ? this.workspace.normalizeInput(opts.path) : '';
    const allChunks = [...this.files.values()].flatMap((file) => file.chunks);
    const filtered = pathPrefix
      ? allChunks.filter((chunk) => chunk.path === pathPrefix || chunk.path.startsWith(`${pathPrefix}/`))
      : allChunks;
    if (filtered.length === 0) return [];
    const chunkByKey = new Map(filtered.map((chunk) => [chunkKey(chunk), chunk]));

    const bySymbol = new Map<string, CodeChunk[]>();
    const callees = new Map<string, Set<string>>();
    const callers = new Map<string, Set<string>>();
    for (const chunk of allChunks) {
      const sym = chunk.symbol.toLowerCase();
      const list = bySymbol.get(sym) ?? [];
      list.push(chunk);
      bySymbol.set(sym, list);
      const out = callees.get(sym) ?? new Set<string>();
      for (const call of chunk.calls) {
        const callee = call.toLowerCase();
        out.add(callee);
        const incoming = callers.get(callee) ?? new Set<string>();
        incoming.add(sym);
        callers.set(callee, incoming);
      }
      callees.set(sym, out);
    }

    const scoreMap = new Map<string, { chunk: CodeChunk; score: number; reasons: Set<string> }>();
    const ensure = (chunk: CodeChunk): { chunk: CodeChunk; score: number; reasons: Set<string> } => {
      const key = chunkKey(chunk);
      let entry = scoreMap.get(key);
      if (!entry) {
        entry = { chunk, score: 0, reasons: new Set() };
        scoreMap.set(key, entry);
      }
      return entry;
    };

    for (const chunk of filtered) {
      const textLower = chunk.text.toLowerCase();
      const symbolLower = chunk.symbol.toLowerCase();
      const pathLower = chunk.path.toLowerCase();
      let lexical = 0;
      for (const token of tokens) {
        if (symbolLower === token) lexical += 12;
        else if (symbolLower.includes(token)) lexical += 6;
        if (pathLower.includes(token)) lexical += 2;
        let count = 0;
        let from = 0;
        while (count < 3) {
          const idx = textLower.indexOf(token, from);
          if (idx < 0) break;
          count++;
          from = idx + token.length;
        }
        lexical += count * 1.5;
      }
      if (lexical <= 0) continue;
      const chunkIds = identifierSet(chunk.text);
      let overlap = 0;
      for (const token of tokens) if (chunkIds.has(token)) overlap++;
      const semantic = chunkIds.size > 0 ? (overlap / Math.max(1, Math.sqrt(chunkIds.size * tokens.length))) * 4 : 0;
      const entry = ensure(chunk);
      entry.score += lexical + semantic;
      entry.reasons.add('lexical');
      if (semantic > 0.5) entry.reasons.add('semantic');
    }

    // L3 向量语义层：查询嵌入后走向量库余弦检索，补充词法未命中的语义相关块。
    try {
      const [queryVector] = await this.embeddingProvider.embed([query]);
      if (queryVector && queryVector.length > 0) {
        const hits = await this.vectorStore.search(queryVector, {
          limit: Math.max(20, (opts.limit ?? 8) * 3),
        });
        for (const hit of hits) {
          if (hit.score < 0.15) continue;
          const chunk = chunkByKey.get(hit.id);
          if (!chunk) continue;
          const entry = ensure(chunk);
          entry.score += hit.score * 8;
          entry.reasons.add('vector');
        }
      }
    } catch (err) {
      console.error(
        '[loom] 向量检索失败，回退词法/结构检索:',
        err instanceof Error ? err.message : err,
      );
    }

    const seeds = [...scoreMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((entry) => entry.chunk.symbol.toLowerCase());
    for (const seed of seeds) {
      for (const callee of callees.get(seed) ?? []) {
        for (const related of bySymbol.get(callee) ?? []) {
          if (pathPrefix && related.path !== pathPrefix && !related.path.startsWith(`${pathPrefix}/`)) continue;
          const entry = ensure(related);
          entry.score += 3;
          entry.reasons.add('call-graph');
        }
      }
      for (const caller of callers.get(seed) ?? []) {
        for (const related of bySymbol.get(caller) ?? []) {
          if (pathPrefix && related.path !== pathPrefix && !related.path.startsWith(`${pathPrefix}/`)) continue;
          const entry = ensure(related);
          entry.score += 2;
          entry.reasons.add('call-graph');
        }
      }
    }

    const candidates: SearchResult[] = [...scoreMap.values()]
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 40)
      .map((entry) => ({
        path: entry.chunk.path,
        symbol: entry.chunk.symbol,
        kind: entry.chunk.kind,
        startLine: entry.chunk.startLine,
        endLine: entry.chunk.endLine,
        score: Math.round(entry.score * 100) / 100,
        reason: [...entry.reasons].join('+'),
        text: entry.chunk.text,
      }));

    let reranked = candidates;
    if (this.reranker) {
      try {
        const result = await this.reranker(query, candidates);
        if (result && result.length > 0) reranked = result;
      } catch {
        // 重排失败不影响主检索结果。
      }
    }

    const limit = Math.min(20, Math.max(1, opts.limit ?? 8));
    const selected = reranked.slice(0, limit);
    return this.orderByDependencies(selected, callees);
  }

  /** 列出工作区已索引符号（用于 `#符号` 补全），按名称排序。 */
  async listSymbols(
    limit = 500,
  ): Promise<Array<{ name: string; path: string; kind: string; startLine: number }>> {
    await this.sync();
    const names = new Set<string>();
    const out: Array<{ name: string; path: string; kind: string; startLine: number }> = [];
    const sortedFiles = [...this.files.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [filePath, file] of sortedFiles) {
      for (const chunk of file.chunks) {
        const name = chunk.symbol?.trim() ?? '';
        if (!name || names.has(name) || !/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(name)) continue;
        names.add(name);
        out.push({ name, path: filePath, kind: chunk.kind, startLine: chunk.startLine });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, Math.max(1, limit));
  }

  /** 被依赖者（callee）排在调用者（caller）之前。 */
  private orderByDependencies(
    selected: SearchResult[],
    callees: Map<string, Set<string>>,
  ): SearchResult[] {
    const bySymbol = new Map<string, SearchResult>();
    for (const item of selected) {
      const key = item.symbol.toLowerCase();
      if (!bySymbol.has(key)) bySymbol.set(key, item);
    }
    const visited = new Set<string>();
    const ordered: SearchResult[] = [];
    const visit = (item: SearchResult): void => {
      const key = item.symbol.toLowerCase();
      if (visited.has(key)) return;
      visited.add(key);
      for (const callee of callees.get(key) ?? []) {
        const dep = bySymbol.get(callee);
        if (dep) visit(dep);
      }
      ordered.push(item);
    };
    for (const item of selected) visit(item);
    for (const item of selected) if (!ordered.includes(item)) ordered.push(item);
    return ordered;
  }

  private async sync(): Promise<void> {
    const seen = new Set<string>();
    const toDelete: string[] = [];
    const toEmbed: Array<{ id: string; text: string; metadata: Record<string, string> }> = [];
    for await (const rel of this.workspace.walkFiles()) {
      if (isSensitivePath(rel)) continue;
      let stamp: string;
      try {
        const stat = statSync(path.join(this.workspace.root, ...rel.split('/')));
        stamp = `${stat.mtimeMs}:${stat.size}`;
      } catch {
        continue;
      }
      seen.add(rel);
      const prev = this.files.get(rel);
      if (prev && prev.stamp === stamp) continue;
      let file;
      try {
        file = await this.workspace.readText(rel);
      } catch {
        continue;
      }
      if (file.text.includes('\0')) continue;
      const chunks = await parseCode(rel, file.text);
      const hash = createHash('sha256').update(file.text).digest('hex');
      this.files.set(rel, { stamp: `${stamp}:${hash.slice(0, 8)}`, chunks });

      const previousIds = this.fileVectorIds.get(rel) ?? [];
      if (previousIds.length > 0) toDelete.push(...previousIds);
      const newIds: string[] = [];
      for (const chunk of chunks) {
        const id = chunkKey(chunk);
        newIds.push(id);
        toEmbed.push({
          id,
          text: clip(`${chunk.symbol} ${chunk.signature}\n${chunk.text}`, 3000),
          metadata: {
            path: chunk.path,
            symbol: chunk.symbol,
            kind: chunk.kind,
            startLine: String(chunk.startLine),
            endLine: String(chunk.endLine),
          },
        });
      }
      this.fileVectorIds.set(rel, newIds);
    }
    for (const key of [...this.files.keys()]) {
      if (seen.has(key)) continue;
      this.files.delete(key);
      const ids = this.fileVectorIds.get(key) ?? [];
      if (ids.length > 0) toDelete.push(...ids);
      this.fileVectorIds.delete(key);
    }
    if (toDelete.length > 0) {
      try {
        await this.vectorStore.delete(toDelete);
      } catch (err) {
        console.error('[loom] 向量删除失败:', err instanceof Error ? err.message : err);
      }
    }
    if (toEmbed.length > 0) {
      try {
        const vectors = await this.embeddingProvider.embed(toEmbed.map((item) => item.text));
        await this.vectorStore.upsert(
          toEmbed.map((item, index) => ({
            id: item.id,
            vector: vectors[index] ?? [],
            metadata: item.metadata,
          })),
        );
      } catch (err) {
        console.error('[loom] 向量索引更新失败:', err instanceof Error ? err.message : err);
      }
    }
  }
}
