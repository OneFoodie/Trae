import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MemoryRepository } from '../application/ports.ts';

/** 项目记忆文件仓储：读写工作区 `.loom/memory.md`，写入采用临时文件原子替换。 */
export class MemoryFileRepository implements MemoryRepository {
  private readonly memoryFile: string;

  constructor(workspaceRoot: string) {
    this.memoryFile = path.join(workspaceRoot, '.loom', 'memory.md');
  }

  async read(): Promise<string> {
    return existsSync(this.memoryFile) ? readFileSync(this.memoryFile, 'utf8') : '';
  }

  async write(content: string): Promise<void> {
    mkdirSync(path.dirname(this.memoryFile), { recursive: true });
    const tmp = `${this.memoryFile}.${process.pid}-${Date.now()}.tmp`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, this.memoryFile);
  }

  async remove(): Promise<void> {
    rmSync(this.memoryFile, { force: true });
  }
}
