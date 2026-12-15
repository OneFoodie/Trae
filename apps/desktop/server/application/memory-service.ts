import { MAX_MEMORY_BYTES, normalizeMemoryContent } from '../domain/edit-review.ts';
import type { MemoryRepository } from './ports.ts';

/** 项目记忆校验失败（由 HTTP 层映射 400）。 */
export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryValidationError';
  }
}

/** 项目记忆用例：校验长度、规范化换行并委托仓储读写。 */
export class MemoryService {
  constructor(private readonly repository: MemoryRepository) {}

  async get(): Promise<string> {
    return this.repository.read();
  }

  async save(raw: unknown): Promise<void> {
    if (typeof raw !== 'string') throw new MemoryValidationError('content 必须是字符串');
    if (new TextEncoder().encode(raw).length > MAX_MEMORY_BYTES) {
      throw new MemoryValidationError('项目记忆过长（最多 64KB）');
    }
    await this.repository.write(normalizeMemoryContent(raw));
  }

  async remove(): Promise<void> {
    await this.repository.remove();
  }
}
