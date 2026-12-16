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
  private readonly disabledNames = new Set<string>();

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

  /** 动态切换常驻/长尾状态（用于设置热更新，如 web_search 开关）。 */
  setDeferred(name: string, deferred: boolean): void {
    if (!this.defs.has(name)) return;
    if (deferred) this.deferredNames.add(name);
    else this.deferredNames.delete(name);
  }

  /** 动态启用/禁用工具；禁用后不出现在工具表与搜索中，也无法执行。 */
  setDisabled(name: string, disabled: boolean): void {
    if (!this.defs.has(name)) return;
    if (disabled) this.disabledNames.add(name);
    else this.disabledNames.delete(name);
  }

  isDisabled(name: string): boolean {
    return this.disabledNames.has(name);
  }

  get(name: string): ToolDef | undefined {
    if (this.disabledNames.has(name)) return undefined;
    return this.defs.get(name);
  }

  /** 按注册顺序输出，保证 prompt 前缀稳定（设计文档 5.3）。 */
  all(): ToolDef[] {
    return [...this.defs.values()].filter((def) => !this.disabledNames.has(def.name));
  }

  isDeferred(name: string): boolean {
    return this.deferredNames.has(name) && !this.disabledNames.has(name);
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
  specs(active: ReadonlySet<string> = new Set()): ModelToolSpec[] {
    const deferredCatalog = this.deferredTools()
      .map((def) => `- ${def.name}: ${def.title} — ${def.description.split(/[。；\n]/)[0]?.slice(0, 80) ?? ''}`)
      .join('\n');
    return this.all()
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
    const def = this.get(name);
    if (!def) return { ok: false, error: `未知工具: ${name}` };
    return validateAgainstSchema(def.inputSchema, rawInput);
  }

  async execute(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const def = this.get(name);
    const startedAt = Date.now();
    const fail = (
      summary: string,
      error: { code: string; retryable: boolean; suggested_action?: string; context?: Record<string, unknown> },
    ): ToolResult => ({
      ok: false,
      summary,
      content: [],
      retryable: error.retryable,
      error,
      metrics: { ms: Date.now() - startedAt, bytes: Buffer.byteLength(summary), truncated: false },
    });
    if (!def) {
      return fail(`未知工具: ${name}`, {
        code: 'TOOL_NOT_FOUND',
        retryable: false,
        suggested_action: '检查工具名称，必要时调用 tool_search 激活长尾工具',
        context: { tool: name },
      });
    }
    const validation = validateAgainstSchema(def.inputSchema, rawInput);
    if (!validation.ok) {
      return fail(validation.error, {
        code: 'TOOL_ARGUMENTS_INVALID',
        retryable: true,
        suggested_action: '按工具 schema 修正参数后重试',
        context: { tool: name },
      });
    }
    const runCtx: ToolContext = { ...ctx, toolCallId: ctx.toolCallId ?? name };
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const externalSignal = ctx.signal;
    const onExternalAbort = (): void => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    runCtx.signal = controller.signal;
    const timeoutMs = def.timeoutMs > 0 ? def.timeoutMs : 0;
    try {
      const executions = def.execute(validation.input, runCtx);
      if (timeoutMs <= 0) {
        return await executions;
      }
      const timeout = new Promise<ToolResult>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          resolve(
            fail(`工具 ${name} 执行超时（${timeoutMs}ms）`, {
              code: 'TOOL_TIMEOUT',
              retryable: true,
              suggested_action: '缩小输入范围、拆分任务或稍后重试，不要原样重复同一调用',
              context: { tool: name, timeoutMs },
            }),
          );
        }, timeoutMs);
      });
      // 捕获超时后底层 Promise 的延迟拒绝，避免未处理拒绝导致进程告警。
      const guarded = executions.catch((err: unknown) => {
        throw err;
      });
      guarded.catch(() => undefined);
      const result = await Promise.race([guarded, timeout]);
      if (!result.ok && !result.error) {
        return {
          ...result,
          retryable: result.retryable ?? false,
          error: {
            code: 'TOOL_FAILED',
            retryable: result.retryable ?? false,
            suggested_action: '查看 summary 说明，修正输入或换用其他工具',
            context: { tool: name },
          },
        };
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (timedOut) {
        return fail(`工具 ${name} 执行超时（${timeoutMs}ms）`, {
          code: 'TOOL_TIMEOUT',
          retryable: true,
          suggested_action: '缩小输入范围、拆分任务或稍后重试，不要原样重复同一调用',
          context: { tool: name, timeoutMs },
        });
      }
      return fail(`工具执行失败: ${message}`, {
        code: 'TOOL_EXECUTION_ERROR',
        retryable: !controller.signal.aborted,
        suggested_action: '检查工具输入与运行环境后重试',
        context: { tool: name, message },
      });
    } finally {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
