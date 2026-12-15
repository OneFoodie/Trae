import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export interface VectorItem {
  id: string;
  vector: number[];
  metadata?: Record<string, string>;
}

export interface VectorHit {
  id: string;
  score: number;
  metadata?: Record<string, string>;
}

export interface VectorSearchOptions {
  limit?: number;
}

export interface VectorStore {
  upsert(items: VectorItem[]): Promise<void>;
  search(vector: number[], opts?: VectorSearchOptions): Promise<VectorHit[]>;
  delete(ids: string[]): Promise<void>;
  size(): number;
  close?(): void;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

interface StoredVector {
  vector: number[];
  metadata?: Record<string, string>;
}

/** 内存向量库：测试或 sqlite 不可用时的回退实现。 */
export class MemoryVectorStore implements VectorStore {
  private readonly items = new Map<string, StoredVector>();

  async upsert(items: VectorItem[]): Promise<void> {
    for (const item of items) {
      this.items.set(item.id, { vector: item.vector, ...(item.metadata ? { metadata: item.metadata } : {}) });
    }
  }

  async search(vector: number[], opts: VectorSearchOptions = {}): Promise<VectorHit[]> {
    const limit = opts.limit ?? 20;
    const hits: VectorHit[] = [];
    for (const [id, stored] of this.items) {
      hits.push({
        id,
        score: cosineSimilarity(vector, stored.vector),
        ...(stored.metadata ? { metadata: stored.metadata } : {}),
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.items.delete(id);
  }

  size(): number {
    return this.items.size;
  }
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

const require = createRequire(import.meta.url);

/** 基于 Node 内置 SQLite 的持久化向量库（向量 JSON 存储 + 余弦检索）。 */
export class SqliteVectorStore implements VectorStore {
  readonly filePath: string;
  private readonly db: SqliteDatabase;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      this.filePath = path.resolve(filePath);
      mkdirSync(path.dirname(this.filePath), { recursive: true });
    } else {
      this.filePath = ':memory:';
    }
    const sqlite = require('node:sqlite') as NodeSqliteModule;
    this.db = new sqlite.DatabaseSync(this.filePath);
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, vector TEXT NOT NULL, metadata TEXT)',
    );
  }

  async upsert(items: VectorItem[]): Promise<void> {
    if (items.length === 0) return;
    const stmt = this.db.prepare(
      'INSERT INTO vectors (id, vector, metadata) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET vector=excluded.vector, metadata=excluded.metadata',
    );
    for (const item of items) {
      stmt.run(item.id, JSON.stringify(item.vector), item.metadata ? JSON.stringify(item.metadata) : null);
    }
  }

  async search(vector: number[], opts: VectorSearchOptions = {}): Promise<VectorHit[]> {
    const limit = opts.limit ?? 20;
    const rows = this.db.prepare('SELECT id, vector, metadata FROM vectors').all();
    const hits: VectorHit[] = [];
    for (const row of rows) {
      const id = String(row.id);
      let stored: number[];
      try {
        stored = JSON.parse(String(row.vector)) as number[];
      } catch {
        continue;
      }
      let metadata: Record<string, string> | undefined;
      if (typeof row.metadata === 'string') {
        try {
          metadata = JSON.parse(row.metadata) as Record<string, string>;
        } catch {
          metadata = undefined;
        }
      }
      hits.push({
        id,
        score: cosineSimilarity(vector, stored),
        ...(metadata ? { metadata } : {}),
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  async delete(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const stmt = this.db.prepare('DELETE FROM vectors WHERE id = ?');
    for (const id of ids) stmt.run(id);
  }

  size(): number {
    const rows = this.db.prepare('SELECT COUNT(*) AS count FROM vectors').all();
    return Number(rows[0]?.count ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
