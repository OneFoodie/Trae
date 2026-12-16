import { formatFetchError, isRetryableFetchError } from '../domain/network-error.ts';

export interface FetchWithRetryOptions {
  maxRetries?: number;
  retryDelayMs?: number;
}

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 60_000;

function abortError(): Error {
  const err = new Error('请求已中止');
  err.name = 'AbortError';
  return err;
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(header: string | null, attempt: number, baseDelay: number): number {
  const fallback = baseDelay * 2 ** attempt;
  if (!header) return fallback;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_MS, Number(trimmed) * 1000);
  }
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - Date.now()));
  }
  return fallback;
}

/**
 * 对模型/摘要请求做有限次重试：
 * - 网络层瞬时错误（连接超时/重置/DNS 抖动）直接重试；
 * - HTTP 408/425/429/5xx 在未耗尽次数时按 Retry-After（若有）或指数退避重试；
 * - 其它非 2xx 状态直接返回给调用方处理，不做无意义重试。
 */
export async function fetchWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions = {},
): Promise<Response> {
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const baseDelay = Math.max(0, options.retryDelayMs ?? 300);
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (init.signal?.aborted) {
      const reason = init.signal.reason;
      throw new Error(formatFetchError(reason instanceof Error ? reason : new Error('请求已中止')));
    }
    try {
      const response = await fetchImpl(url, init);
      if (!RETRYABLE_HTTP_STATUS.has(response.status) || attempt >= maxRetries) {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      const delay = retryAfterMs(response.headers.get('retry-after'), attempt, baseDelay);
      await sleep(delay, init.signal);
    } catch (error) {
      lastError = error;
      if (init.signal?.aborted || !isRetryableFetchError(error) || attempt >= maxRetries) break;
      await sleep(baseDelay * 2 ** attempt, init.signal).catch((abortErr) => {
        lastError = abortErr;
      });
      if (init.signal?.aborted) break;
    }
  }
  throw new Error(formatFetchError(lastError));
}
