import type { IncomingMessage, ServerResponse } from 'node:http';
import { SettingsValidationError } from '../../../domain/settings.ts';
import { MemoryValidationError } from '../../../application/memory-service.ts';
import { parseJsonBody, readJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

/** 设置与项目记忆 HTTP 路由。 */
export async function handleSettingsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/settings') {
    sendJson(res, 200, await ctx.settingsService.getPublicSettings());
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/model-capabilities') {
    const model = url.searchParams.get('model') ?? undefined;
    sendJson(res, 200, ctx.getModelCapabilities(model));
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/settings') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    try {
      const saved = await ctx.settingsService.save(body);
      sendJson(res, 200, { ok: true, settings: saved.public });
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      sendJson(res, 500, {
        error: `保存设置失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/access-mode') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    try {
      const saved = await ctx.settingsService.setAccessMode((body as { mode?: unknown }).mode);
      sendJson(res, 200, { ok: true, settings: saved.public, accessMode: saved.effective.accessMode });
    } catch (err) {
      if (err instanceof SettingsValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      sendJson(res, 500, {
        error: `保存访问权限失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/memory') {
    sendJson(res, 200, { content: await ctx.memoryService.get() });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/memory') {
    const body = await readJsonBody(req);
    try {
      await ctx.memoryService.save(body.content);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      if (err instanceof MemoryValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  if (req.method === 'DELETE' && pathname === '/api/memory') {
    await ctx.memoryService.remove();
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}
