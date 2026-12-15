import type { ModelMessage } from '@loom/protocol';

const DEFAULT_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:api[_-]?key|secret|password|token)\b\s*[:=]\s*["']?[^\s"']{8,}["']?/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|corp|local)\b/gi,
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 出网脱敏层（设计 6.7 / 9.1）：发送给模型前把密钥、私有域名、邮箱替换为占位符，
 * 响应返回后按占位符还原；每个 Redactor 实例独立维护映射，避免跨请求串味。
 */
export class Redactor {
  private readonly mapping = new Map<string, string>();
  private counter = 0;

  constructor(private readonly patterns: readonly RegExp[] = DEFAULT_PATTERNS) {}

  redact(text: string): string {
    if (typeof text !== 'string' || text.length === 0) return text;
    let output = text;
    for (const source of this.patterns) {
      const pattern = new RegExp(source.source, source.flags.includes('g') ? source.flags : `${source.flags}g`);
      output = output.replace(pattern, (match) => {
        for (const [placeholder, original] of this.mapping) {
          if (original === match) return placeholder;
        }
        this.counter++;
        const placeholder = `[[REDACTED_${this.counter}]]`;
        this.mapping.set(placeholder, match);
        return placeholder;
      });
    }
    return output;
  }

  restore(text: string): string {
    if (typeof text !== 'string' || text.length === 0 || this.mapping.size === 0) return text;
    let output = text;
    for (const [placeholder, original] of this.mapping) {
      output = output.replace(new RegExp(escapeRegExp(placeholder), 'g'), original);
    }
    return output;
  }

  /** 递归脱敏 JSON 值（用于工具参数）。 */
  redactValue<T>(value: T): T {
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item)) as T;
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.redactValue(item);
      }
      return out as T;
    }
    return value;
  }

  /** 递归还原 JSON 值中的占位符（用于工具参数）。 */
  restoreValue<T>(value: T): T {
    if (typeof value === 'string') return this.restore(value) as T;
    if (Array.isArray(value)) return value.map((item) => this.restoreValue(item)) as T;
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = this.restoreValue(item);
      }
      return out as T;
    }
    return value;
  }

  get size(): number {
    return this.mapping.size;
  }
}

export function redactMessages(
  messages: readonly ModelMessage[],
  redactor: Redactor = new Redactor(),
): ModelMessage[] {
  return messages.map((message) => ({
    ...message,
    content: redactor.redact(message.content),
    ...(message.toolCalls
      ? {
          toolCalls: message.toolCalls.map((call) => ({
            ...call,
            input: redactor.redactValue(call.input),
          })),
        }
      : {}),
  }));
}
