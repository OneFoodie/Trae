import type { ArtifactRef } from '@loom/protocol';
import type { ArtifactRepository } from '../domain/ports.ts';

export interface ArtifactStoreOptions {
  /** 所有 artifact 的总字节上限；超出后按插入顺序淘汰最旧项。 */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

/** 大块工具输出外置存储；上下文只保留引用与摘要，模型可用 read_artifact 回取。 */
export class ArtifactStore implements ArtifactRepository {
  readonly maxBytes: number;
  private readonly items = new Map<string, { text: string; bytes: number }>();
  private totalBytes = 0;
  private counter = 0;

  constructor(opts: ArtifactStoreOptions = {}) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  put(text: string, kind = 'text'): ArtifactRef {
    const bytes = Buffer.byteLength(text, 'utf8');
    const id = `art-${++this.counter}`;
    this.items.set(id, { text, bytes });
    this.totalBytes += bytes;
    this.evict();
    return { id, bytes, summary: `${kind} · ${bytes} bytes` };
  }

  get(id: string): string | undefined {
    return this.items.get(id)?.text;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  get size(): number {
    return this.items.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  private evict(): void {
    while (this.totalBytes > this.maxBytes && this.items.size > 1) {
      const oldest = this.items.keys().next().value;
      if (oldest === undefined) break;
      const item = this.items.get(oldest);
      if (!item) break;
      this.items.delete(oldest);
      this.totalBytes -= item.bytes;
    }
  }
}
