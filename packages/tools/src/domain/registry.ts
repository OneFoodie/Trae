import type { ModelToolSpec, ToolResult } from '@loom/protocol';
import { toModelSpec, type JsonSchema, type ToolContext, type ToolDef } from './tool.ts';

export type ValidationResult =
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; error: string };

function typeOfValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(expected: string, value: unknown): boolean {
  const actual = typeOfValue(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return actual === expected;
}

export function validateAgainstSchema(schema: JsonSchema, raw: unknown): ValidationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  const input = raw as Record<string, unknown>;
  const required = schema.required ?? [];
  for (const key of required) {
    if (!(key in input) || input[key] === undefined) {
      return { ok: false, error: `缺少必填字段: ${key}` };
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const prop = schema.properties?.[key];
    if (!prop) continue;
    if (!matchesType(prop.type, value)) {
      return { ok: false, error: `字段 ${key} 类型错误：期望 ${prop.type}，实际 ${typeOfValue(value)}` };
    }
  }
  return { ok: true, input };
}

export class ToolRegistry {
  private readonly defs = new Map<string, ToolDef>();
  private readonly deferredNames = new Set<string>();

  register(def: ToolDef): this {
    if (this.defs.has(def.name)) throw new Error(`工具已注册: ${def.name}`);
    this.defs.set(def.name, def);
    return this;
  }

  /** 注册长尾工具：不进入常驻工具表，需经 tool_search 激活后下一轮生效（设计 4.4）。 */
  registerDeferred(def: ToolDef): this {
    this.register(def);
    this.deferredNames.add(def.name);
    return this;
  }

  get(name: string): ToolDef | undefined {
    return this.defs.get(name);
  }

  /** 按注册顺序输出，保证 prompt 前缀稳定（设计文档 5.3）。 */
  all(): ToolDef[] {
    return [...this.defs.values()];
  }

  isDeferred(name: string): boolean {
    return this.deferredNames.has(name);
  }

  deferredTools(): ToolDef[] {
    return this.all().filter((def) => this.deferredNames.has(def.name));
  }

  searchDeferred(query: string): ToolDef[] {
    const deferred = this.deferredTools();
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) return deferred;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    return deferred
      .map((def) => {
        const haystack = `${def.name} ${def.title} ${def.description}`.toLowerCase();
        const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0);
        return { def, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((item) => item.def);
  }

  /** 常驻工具 + 已激活的长尾工具；在 tool_search 描述中附带长尾目录（一行一个）。 */
  specs(
    active: ReadonlySet<string> = new Set(),
    filter?: (def: ToolDef) => boolean,
  ): ModelToolSpec[] {
    const visible = filter ? this.all().filter(filter) : this.all();
    const deferredCatalog = visible
      .filter((def) => this.deferredNames.has(def.name))
      .map((def) => `- ${def.name}: ${def.title} — ${def.description.split(/[。；\n]/)[0]?.slice(0, 80) ?? ''}`)
      .join('\n');
    return visible
      .filter((def) => !this.deferredNames.has(def.name) || active.has(def.name))
      .map((def) => {
        const spec = toModelSpec(def);
        if (def.name === 'tool_search' && deferredCatalog.length > 0) {
          return { ...spec, description: `${spec.description}\n当前可按需加载的长尾工具：\n${deferredCatalog}` };
        }
        return spec;
      });
  }

  validate(name: string, rawInput: unknown): ValidationResult {
    const def = this.defs.get(name);
    if (!def) return { ok: false, error: `未知工具: ${name}` };
    return validateAgainstSchema(def.inputSchema, rawInput);
  }

  async execute(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const def = this.defs.get(name);
    const startedAt = Date.now();
    if (!def) {
      return {
        ok: false,
        summary: `未知工具: ${name}`,
        content: [],
        retryable: false,
        metrics: { ms: Date.now() - startedAt, bytes: 0, truncated: false },
      };
    }
    const validation = validateAgainstSchema(def.inputSchema, rawInput);
    if (!validation.ok) {
      return {
        ok: false,
        summary: validation.error,
        content: [],
        retryable: true,
        metrics: { ms: Date.now() - startedAt, bytes: 0, truncated: false },
      };
    }
    try {
      return await def.execute(validation.input, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        summary: `工具执行失败: ${message}`,
        content: [],
        retryable: true,
        metrics: { ms: Date.now() - startedAt, bytes: Buffer.byteLength(message), truncated: false },
      };
    }
  }
}
