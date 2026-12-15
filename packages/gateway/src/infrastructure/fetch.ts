import { formatFetchError, isRetryableFetchError } from '../domain/network-error.ts';

export interface FetchWithRetryOptions {
  maxRetries?: number;
  retryDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** 对模型接口的初始 fetch 做短暂重试，避免瞬时网络抖动直接让会话进入离线模式。 */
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
      return await fetchImpl(url, init);
    } catch (error) {
      lastError = error;
      if (init.signal?.aborted || !isRetryableFetchError(error) || attempt >= maxRetries) break;
      await sleep(baseDelay * 2 ** attempt);
    }
  }
  throw new Error(formatFetchError(lastError));
}
