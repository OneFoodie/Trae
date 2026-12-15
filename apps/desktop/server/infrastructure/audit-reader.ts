import { promises as fs } from 'node:fs';
import type { AuditRecord } from '@loom/runtime';

/** 读取审计 JSONL（容错：缺失返回空，损坏行跳过）。 */
export async function readAuditRecords(filePath: string): Promise<AuditRecord[]> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const records: AuditRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as AuditRecord;
      if (parsed && typeof parsed === 'object' && parsed.version === 1 && typeof parsed.runId === 'string') {
        records.push(parsed);
      }
    } catch {
      // 跳过损坏行
    }
  }
  return records;
}
