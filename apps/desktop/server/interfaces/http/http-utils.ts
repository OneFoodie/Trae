import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

export function writeSseFrame(res: ServerResponse, payload: unknown): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * 桥接服务只监听本机，但浏览器仍可能从任意外部页面发起跨域请求。
 * 允许无 Origin（本机脚本/测试）、Tauri 协议以及 localhost 系来源。
 */
export function isAllowedApiOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'tauri:' || parsed.hostname === 'tauri.localhost') return true;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]' ||
      parsed.hostname === '::1'
    );
  } catch {
    return false;
  }
}

/** 从请求中提取登录 token：优先 Authorization: Bearer，其次 x-loom-token，最后 SSE 的 ?token=。 */
export function extractAuthToken(req: IncomingMessage, url?: URL): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const custom = req.headers['x-loom-token'];
  const customValue = Array.isArray(custom) ? custom[0] : custom;
  if (typeof customValue === 'string' && customValue.trim().length > 0) return customValue.trim();
  const queryToken = url?.searchParams.get('token');
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) return queryToken.trim();
  return undefined;
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 8 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export async function parseJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : '请求体不是合法 JSON' });
    return null;
  }
}

export function serveStatic(res: ServerResponse, pathname: string, staticDir: string): void {
  const indexFile = path.join(staticDir, 'index.html');
  if (!existsSync(indexFile)) {
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px">' +
        '<h2>Loom 前端尚未构建</h2><p>请运行 <code>npm run build --workspace @loom/desktop</code>，' +
        '或使用 <code>npm run dev --workspace @loom/desktop</code> 启动 Vite 开发服务。</p></body>',
    );
    return;
  }
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let filePath = path.resolve(staticDir, rel);
  const inside =
    filePath === staticDir || filePath.startsWith(`${staticDir}${path.sep}`);
  if (!inside || !existsSync(filePath)) filePath = indexFile;
  try {
    const data = readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(data);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(err instanceof Error ? err.message : String(err));
  }
}
