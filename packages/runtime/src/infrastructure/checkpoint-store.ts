import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '@loom/patch';
import {
  isValidCheckpoint,
  type CheckpointStore,
  type SessionCheckpoint,
} from '../domain/checkpoint.ts';

/** 基于文件的会话检查点存储（原子写；损坏文件按无检查点处理并告警）。 */
export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly dir: string) {}

  load(sessionId: string): SessionCheckpoint | undefined {
    const file = this.pathFor(sessionId);
    if (!existsSync(file)) return undefined;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isValidCheckpoint(parsed, sessionId)) {
        console.error(`[loom] 检查点格式无效: ${file}`);
        return undefined;
      }
      return parsed;
    } catch (err) {
      console.error(`[loom] 检查点读取失败: ${file}`, err);
      return undefined;
    }
  }

  save(checkpoint: SessionCheckpoint): void {
    mkdirSync(this.dir, { recursive: true });
    atomicWriteFile(this.pathFor(checkpoint.sessionId), JSON.stringify(checkpoint, null, 2));
  }

  remove(sessionId: string): void {
    rmSync(this.pathFor(sessionId), { force: true });
  }

  private pathFor(sessionId: string): string {
    const safe =
      /^[A-Za-z0-9._-]+$/.test(sessionId) && !sessionId.includes('..')
        ? sessionId
        : createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
    return path.join(this.dir, `${safe}.json`);
  }
}
