import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AuditLogPort, AuditRecord } from '../domain/audit.ts';

/** 审计日志：每次任务一行不可变 JSONL 记录，字段固定，便于排障与合规追溯。 */
export class JsonlAuditLog implements AuditLogPort {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  append(record: AuditRecord): void {
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
  }
}
