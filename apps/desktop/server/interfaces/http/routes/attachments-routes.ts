import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024;

/** 图片附件上传与读取路由：POST /api/attachments、GET /api/attachments/:id。 */
export async function handleAttachmentRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'POST' && pathname === '/api/attachments') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES);
    } catch (err) {
      sendJson(res, err instanceof Error && err.message === '请求体过大' ? 413 : 400, {
        error: err instanceof Error ? err.message : '请求体不是合法 JSON',
      });
      return true;
    }
    try {
      const attachment = await ctx.saveAttachment(body);
      sendJson(res, 200, { ok: true, attachment });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/attachments/')) {
    const id = decodeURIComponent(pathname.slice('/api/attachments/'.length));
    try {
      const { info, data } = await ctx.readAttachment(id);
      res.writeHead(200, {
        'content-type': info.mimeType,
        'content-length': data.length,
        'cache-control': 'private, max-age=3600',
        'access-control-allow-origin': '*',
      });
      res.end(data);
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}
