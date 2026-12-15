import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import type { EventStore } from '../domain/ports.ts';

export interface JsonlEventStoreOptions {
  /** 单个日志段大小上限；超过后轮转为 .1，磁盘保留至多两段。0 表示不轮转。 */
  maxBytes?: number;
}

/**
 * 追加写 JSONL 事件日志。
 * 同步写保证崩溃前已 append 的事件可回放；活动日志 + .1 轮转段有界。
 */
export class JsonlEventStore implements EventStore {
  readonly filePath: string;
  private readonly rotatedPath: string;
  private readonly maxBytes: number;
  private fd = -1;
  private bytes = 0;

  constructor(filePath: string, opts: JsonlEventStoreOptions = {}) {
    this.filePath = path.resolve(filePath);
    this.rotatedPath = `${this.filePath}.1`;
    this.maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.fd = openSync(this.filePath, 'a');
    try {
      this.bytes = readFileSync(this.filePath).length;
    } catch {
      this.bytes = 0;
    }
  }

  append(event: AnyLoomEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    const buf = Buffer.from(line, 'utf8');
    if (this.maxBytes > 0 && this.bytes > 0 && this.bytes + buf.length > this.maxBytes) {
      this.rotate();
    }
    if (this.fd < 0) this.fd = openSync(this.filePath, 'a');
    writeSync(this.fd, buf);
    this.bytes += buf.length;
  }

  replay(sinceSeq = 0): AnyLoomEvent[] {
    if (!existsSync(this.filePath)) return [];
    const lines: string[] = [];
    for (const file of [`${this.filePath}.1`, this.filePath]) {
      try {
        lines.push(...readFileSync(file, 'utf8').split('\n'));
      } catch {
        // 轮转段可能不存在。
      }
    }
    const events: AnyLoomEvent[] = [];
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as AnyLoomEvent;
        if (typeof parsed.seq === 'number' && parsed.seq > sinceSeq) events.push(parsed);
      } catch {
        // 跳过崩溃遗留的半行。
      }
    }
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }

  close(): void {
    if (this.fd >= 0) {
      closeSync(this.fd);
      this.fd = -1;
    }
  }

  private rotate(): void {
    this.close();
    rmSync(this.rotatedPath, { force: true });
    try {
      renameSync(this.filePath, this.rotatedPath);
    } catch {
      // 日志文件尚未创建时无需轮转。
    }
    this.bytes = 0;
  }
}
