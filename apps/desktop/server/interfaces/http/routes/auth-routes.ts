import type { IncomingMessage, ServerResponse } from 'node:http';
import { AuthError } from '../../../domain/auth.ts';
import { extractAuthToken, readJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

function sendAuthError(res: ServerResponse, err: unknown): void {
  if (err instanceof AuthError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  if (err instanceof Error && err.message.includes('JSON')) {
    sendJson(res, 400, { error: '请求体不是合法 JSON' });
    return;
  }
  sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
}

/** 本地账号登录/注册/登出路由；除 status/login/register 外都需要有效 token。 */
export async function handleAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith('/api/auth/')) return false;

  if (req.method === 'GET' && pathname === '/api/auth/status') {
    const status = await ctx.authService.status(extractAuthToken(req, url));
    sendJson(res, 200, status);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const username = await ctx.authService.authenticate(extractAuthToken(req, url));
    if (!username) {
      sendJson(res, 401, { error: '未登录或登录已过期' });
      return true;
    }
    sendJson(res, 200, { username });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/register') {
    try {
      const body = await readJsonBody(req);
      const result = await ctx.authService.register(body.username, body.password);
      sendJson(res, 200, result);
    } catch (err) {
      sendAuthError(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const body = await readJsonBody(req);
      const result = await ctx.authService.login(body.username, body.password);
      sendJson(res, 200, result);
    } catch (err) {
      sendAuthError(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    try {
      await ctx.authService.logout(extractAuthToken(req, url));
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendAuthError(res, err);
    }
    return true;
  }

  sendJson(res, 404, { error: 'not found' });
  return true;
}
