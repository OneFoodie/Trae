import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';
import {
  decodeHtmlEntities,
  parseFetchAllowlist,
  validateFetchUrl,
} from './fetch-url.ts';

const MAX_HTML_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 48 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_ENDPOINT_TEMPLATE = 'https://www.bing.com/search?q={query}&count={limit}';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function resolveResultUrl(rawHref: string): string {
  let href = decodeHtmlEntities(rawHref.trim());
  if (href.startsWith('//')) href = `https:${href}`;
  try {
    const url = new URL(href);
    const redirect = url.searchParams.get('uddg');
    if (redirect) return decodeURIComponent(redirect);
    return url.toString();
  } catch {
    return href;
  }
}

/** 解析常见搜索结果页（Bing b_algo / DuckDuckGo result__a），返回标题、URL 与摘要。 */
export function parseWebSearchResults(html: string, limit: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();
  const push = (rawUrl: string, rawTitle: string, rawSnippet: string): void => {
    const url = resolveResultUrl(rawUrl);
    if (!/^https?:\/\//i.test(url)) return;
    const title = stripTags(rawTitle);
    if (title.length === 0 || seen.has(url)) return;
    seen.add(url);
    results.push({ title, url, snippet: stripTags(rawSnippet).slice(0, 320) });
  };

  // Bing: <li class="b_algo"> ... <h2><a href="...">title</a></h2> ... <p>snippet</p>
  for (const block of html.matchAll(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi)) {
    const body = block[1] ?? '';
    const link = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(body)
      ?? /<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(body);
    if (!link) continue;
    const snippet = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(body)?.[1]
      ?? /class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(body)?.[1]
      ?? '';
    push(link[1] ?? '', link[2] ?? '', snippet);
    if (results.length >= limit) return results;
  }

  // DuckDuckGo HTML: <a class="result__a" href="...">title</a> ... <a class="result__snippet">snippet</a>
  if (results.length === 0) {
    const links = [...html.matchAll(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
    const snippets = [...html.matchAll(/<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi)];
    for (let i = 0; i < links.length && results.length < limit; i++) {
      const link = links[i]!;
      push(link[1] ?? '', link[2] ?? '', snippets[i]?.[1] ?? '');
    }
  }
  return results.slice(0, limit);
}

function renderResults(query: string, items: WebSearchResultItem[]): string {
  if (items.length === 0) return `## 网页搜索：${query}\n\n未找到相关结果。`;
  const lines = items.map((item, index) => {
    const snippet = item.snippet.length > 0 ? `\n   ${item.snippet}` : '';
    return `${index + 1}. [${item.title}](${item.url})${snippet}`;
  });
  return `## 网页搜索：${query}\n\n${lines.join('\n')}`;
}

export const webSearchTool: ToolDef = {
  name: 'web_search',
  title: '搜索网页',
  description:
    '通过外部搜索引擎检索公开网页，返回标题、URL 与摘要，用于查找文档、报错资料或最新信息。' +
    '需要审批后执行；可通过 LOOM_FETCH_ALLOWLIST 限制可访问域名，通过 LOOM_WEB_SEARCH_ENDPOINT 配置搜索端点（支持 {query}/{limit} 占位符）。' +
    '需要网页全文时再对具体 URL 调用 fetch_url，并在结论中标注来源链接。',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      limit: { type: 'integer', description: '返回结果数量 1~10，默认 5' },
    },
    required: ['query'],
  },
  sideEffect: 'network',
  parallelSafe: true,
  approval: 'once',
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const query = String(input.query ?? '').trim();
    if (query.length === 0) throw new Error('query 不能为空');
    const rawLimit = input.limit === undefined ? 5 : Number(input.limit);
    const limit = Number.isInteger(rawLimit) ? Math.min(10, Math.max(1, rawLimit)) : 5;
    const template =
      ctx.webSearch?.endpoint?.trim() ||
      process.env.LOOM_WEB_SEARCH_ENDPOINT?.trim() ||
      DEFAULT_ENDPOINT_TEMPLATE;
    const endpoint = template
      .replaceAll('{query}', encodeURIComponent(query))
      .replaceAll('{limit}', String(limit));
    const allowlist = parseFetchAllowlist(ctx.webSearch?.allowlist ?? process.env.LOOM_FETCH_ALLOWLIST);
    const target = validateFetchUrl(endpoint, allowlist);
    const fetchImpl = ctx.fetch ?? fetch;
    const timeoutSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetchImpl(target.toString(), {
        method: 'GET',
        signal,
        redirect: 'follow',
        headers: {
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          'user-agent': 'Loom-Coding-Agent/0.1',
        },
      });
    } catch (err) {
      if (timeoutSignal.aborted) throw new Error(`搜索超时（${DEFAULT_TIMEOUT_MS}ms）`);
      throw new Error(`搜索失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }
    const rawHtml = (await response.text()).slice(0, MAX_HTML_BYTES);
    const items = parseWebSearchResults(rawHtml, limit);
    const output = truncateUtf8(renderResults(query, items), MAX_OUTPUT_BYTES);
    return {
      ok: true,
      summary:
        items.length > 0
          ? `搜索 "${query}"：找到 ${items.length} 条结果（${target.hostname}）`
          : `搜索 "${query}"：未找到结果（${target.hostname}）`,
      content: [{ type: 'text', text: output.text }],
      metrics: resultMetric(startedAt, output.text, output.truncated),
    };
  },
};
