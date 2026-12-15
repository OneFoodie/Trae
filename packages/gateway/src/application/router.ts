import type { ModelProvider, ModelRequest, ModelStreamEvent, ProviderStatus } from '@loom/protocol';

export interface ModelRoute {
  name: string;
  provider: ModelProvider;
}

export interface ModelRouterOptions {
  routes: ModelRoute[];
  maxRetries?: number;
  retryDelayMs?: number;
  onRetry?: (info: { route: string; attempt: number; error: unknown }) => void;
  onFallback?: (info: { from: string; to: string; error: unknown }) => void;
}

function isRetryable(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status === 429 || status >= 500;
  const message = err instanceof Error ? err.message : String(err);
  const match = /HTTP (\d{3})/.exec(message);
  if (match) {
    const code = Number(match[1]);
    return code === 429 || code >= 500;
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * 模型路由与降级：按优先级尝试 route；未产生任何输出前的错误按上限重试，
 * 仍失败则降级到下一路由；已开始流式输出后失败会直接抛出，避免重复输出半段内容。
 */
export class ModelRouter implements ModelProvider {
  readonly name = 'router';
  private readonly routes: ModelRoute[];
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly onRetry: ModelRouterOptions['onRetry'];
  private readonly onFallback: ModelRouterOptions['onFallback'];
  private status: ProviderStatus;

  constructor(opts: ModelRouterOptions) {
    if (!Array.isArray(opts.routes) || opts.routes.length === 0) {
      throw new Error('ModelRouter 至少需要一个路由');
    }
    this.routes = opts.routes;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 1);
    this.retryDelayMs = Math.max(0, opts.retryDelayMs ?? 200);
    this.onRetry = opts.onRetry;
    this.onFallback = opts.onFallback;
    this.status = { provider: this.name, degraded: false, offline: false, message: '' };
  }

  getStatus(): ProviderStatus {
    return { ...this.status };
  }

  get capabilities() {
    return this.routes[0]!.provider.capabilities;
  }

  async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    let lastError: unknown;
    for (let index = 0; index < this.routes.length; index++) {
      const route = this.routes[index]!;
      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        let emitted = false;
        try {
          for await (const event of route.provider.infer(req)) {
            emitted = true;
            yield event;
          }
          this.status =
            index === 0
              ? { provider: this.name, degraded: false, offline: false, message: '' }
              : {
                  provider: this.name,
                  degraded: true,
                  offline: false,
                  message: `已降级到备用路由 ${route.name}（主路由 ${this.routes[0]!.name} 不可用）`,
                };
          return;
        } catch (err) {
          lastError = err;
          if (emitted) throw err;
          if (attempt < this.maxRetries && isRetryable(err)) {
            this.onRetry?.({ route: route.name, attempt: attempt + 1, error: err });
            await sleep(this.retryDelayMs * 2 ** attempt);
            continue;
          }
          break;
        }
      }
      const next = this.routes[index + 1];
      this.onFallback?.({
        from: route.name,
        to: next?.name ?? '(none)',
        error: lastError,
      });
      if (next) {
        this.status = {
          provider: this.name,
          degraded: true,
          offline: false,
          message: `路由 ${route.name} 失败，尝试降级到 ${next.name}`,
        };
      }
    }
    this.status = {
      provider: this.name,
      degraded: true,
      offline: true,
      message: `所有模型路由均不可用，已进入离线模式：${
        lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown')
      }`,
    };
    throw lastError instanceof Error
      ? lastError
      : new Error(lastError === undefined ? '所有模型路由均失败' : String(lastError));
  }
}
