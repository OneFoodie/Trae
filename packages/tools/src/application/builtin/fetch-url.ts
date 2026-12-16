import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_FETCH_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 48 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 15_000;

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/gi, '&');
}

/** 将常见 HTML 结构转换为便于模型阅读的轻量 Markdown 文本。 */
export function htmlToMarkdown(html: string): string {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, '');
  text = text
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, body: string) => {
      return `\n${'#'.repeat(Number(level))} ${body.replace(/<[^>]+>/g, '').trim()}\n`;
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, body: string) => `\n- ${body.replace(/<[^>]+>/g, '').trim()}`)
    .replace(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, body: string) => {
      const label = body.replace(/<[^>]+>/g, '').trim();
      return label ? `[${label}](${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  text = decodeHtmlEntities(text);
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 解析出网白名单：逗号/空白分隔，允许子域名匹配。 */
export function parseFetchAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((item) =>
      item
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .split('/')[0]!
        .replace(/:\d+$/, '')
        .replace(/^\.+/, '')
        .replace(/\.+$/, ''),
    )
    .filter((item) => item.length > 0);
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/** 阻止访问本机、内网、链路本地与云元数据地址，避免 SSRF。 */
export function isPrivateHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host.length === 0) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === 'metadata.google.internal') return true;
  if (isPrivateIpv4(host)) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1' || host === '::') return true;
  if (/^f[cd][0-9a-f]{0,2}:/i.test(host)) return true;
  if (/^fe[89ab][0-9a-f]?:/i.test(host)) return true;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  if (mapped && isPrivateIpv4(mapped[1]!)) return true;
  return false;
}

/** 校验 URL 协议、凭证、内网地址与域名白名单，重定向目标同样复用该校验。 */
export function validateFetchUrl(raw: string, allowlist: string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`非法 URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议: ${url.protocol}`);
  }
  if (url.username || url.password) throw new Error('URL 不允许携带凭证');
  if (isPrivateHostname(url.hostname)) throw new Error(`禁止访问本地或内网地址: ${url.hostname}`);
  if (allowlist.length > 0) {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const allowed = allowlist.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!allowed) throw new Error(`域名不在出网白名单内: ${host}`);
  }
  return url;
}

async function readLimited(response: Response, maxBytes: number): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    return { buffer: buf.subarray(0, maxBytes), truncated: buf.length > maxBytes };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > maxBytes) {
        const remain = Math.max(0, maxBytes - total);
        if (remain > 0) chunks.push(Buffer.from(value.subarray(0, remain)));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

export const fetchUrlTool: ToolDef = {
  name: 'fetch_url',
  title: '抓取网页',
  description:
    '抓取公开的 http/https 网页或文本接口并转为 Markdown/纯文本，用于查阅在线文档与规范。' +
    '需要审批后执行；禁止访问本机/内网地址，可通过 LOOM_FETCH_ALLOWLIST 限制可访问域名；不要用它下载二进制文件或提交隐私数据。',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '目标网页地址，如 https://example.com/docs' },
    },
    required: ['url'],
  },
  sideEffect: 'network',
  parallelSafe: true,
  approval: 'once',
  timeoutMs: 20_000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const rawUrl = String(input.url ?? '').trim();
    if (rawUrl.length === 0) throw new Error('url 不能为空');
    const allowlist = parseFetchAllowlist(ctx.webSearch?.allowlist ?? process.env.LOOM_FETCH_ALLOWLIST);
    let current = validateFetchUrl(rawUrl, allowlist);
    const fetchImpl = ctx.fetch ?? fetch;
    const timeoutSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;

    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await fetchImpl(current.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: {
            accept: 'text/html,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.1',
            'user-agent': 'Loom-Coding-Agent/0.1',
          },
        });
      } catch (err) {
        if (timeoutSignal.aborted) throw new Error(`抓取超时（${DEFAULT_TIMEOUT_MS}ms）`);
        throw new Error(`抓取失败: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`);
        if (hop === MAX_REDIRECTS) throw new Error('重定向次数过多');
        current = validateFetchUrl(new URL(location, current).toString(), allowlist);
        continue;
      }
      response = res;
      break;
    }
    if (!response) throw new Error('抓取失败：未获得响应');
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const textual =
      contentType.length === 0 ||
      contentType.includes('text/') ||
      contentType.includes('json') ||
      contentType.includes('xml') ||
      contentType.includes('markdown');
    if (!textual) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`不支持的内容类型: ${contentType}`);
    }
    const { buffer, truncated: bytesTruncated } = await readLimited(response, MAX_FETCH_BYTES);
    const rawText = buffer.toString('utf8');
    const isHtml = contentType.includes('html') || /^\s*<(?:!doctype|html|head|body|div|p|article)\b/i.test(rawText);
    const converted = isHtml ? htmlToMarkdown(rawText) : rawText.trim();
    const clipped = truncateUtf8(converted, MAX_OUTPUT_BYTES);
    const wasTruncated = bytesTruncated || clipped.truncated;
    const summary = `已抓取 ${current.hostname}（${buffer.length} bytes${wasTruncated ? '，内容已截断' : ''}）`;
    return {
      ok: true,
      summary,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, wasTruncated),
    };
  },
};
