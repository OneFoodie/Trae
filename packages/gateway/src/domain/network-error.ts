const TRANSIENT_NETWORK_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
]);

interface ErrorLike {
  code?: unknown;
  message?: unknown;
  cause?: unknown;
  errors?: unknown;
}

function collectErrorDetails(error: unknown, out: string[], seen: Set<unknown>): void {
  if (error === null || typeof error !== 'object' || seen.has(error)) return;
  seen.add(error);
  const record = error as ErrorLike;
  if (typeof record.code === 'string' && record.code.length > 0) out.push(record.code);
  if (
    typeof record.message === 'string' &&
    record.message.length > 0 &&
    !/^fetch failed$/i.test(record.message.trim())
  ) {
    out.push(record.message);
  }
  if (Array.isArray(record.errors)) {
    for (const child of record.errors) collectErrorDetails(child, out, seen);
  }
  if (record.cause !== undefined) collectErrorDetails(record.cause, out, seen);
}

function collectCodes(error: unknown, out: string[], seen: Set<unknown>): void {
  if (error === null || typeof error !== 'object' || seen.has(error)) return;
  seen.add(error);
  const record = error as ErrorLike;
  if (typeof record.code === 'string' && record.code.length > 0) out.push(record.code);
  if (Array.isArray(record.errors)) {
    for (const child of record.errors) collectCodes(child, out, seen);
  }
  if (record.cause !== undefined) collectCodes(record.cause, out, seen);
}

/** 判断 fetch 失败是否属于可重试的瞬时网络错误（连接超时/重置/DNS 抖动等）。 */
export function isRetryableFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError') return false;
  const codes: string[] = [];
  collectCodes(error, codes, new Set());
  if (codes.some((code) => TRANSIENT_NETWORK_CODES.has(code))) return true;
  return /fetch failed/i.test(error.message);
}

/** 将 Node/undici 的 fetch failed 展开为可诊断文案，保留底层 cause 错误码与说明。 */
export function formatFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === 'AbortError') {
    return `模型请求中止或超时：${error.message}`;
  }
  if (/fetch failed/i.test(error.message)) {
    const details: string[] = [];
    collectErrorDetails(error, details, new Set());
    const unique = [...new Set(details)].slice(0, 4);
    const suffix = unique.length > 0 ? `（${unique.join(' / ')}）` : '';
    return `模型服务网络请求失败：${error.message}${suffix}`;
  }
  return error.message;
}
