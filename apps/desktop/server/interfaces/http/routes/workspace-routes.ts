import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSensitivePath } from '@loom/protocol';
import { sendJson, readJsonBody } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';
import { buildWorkspaceTree } from '../../../application/workspace-service.ts';

/** 工作区/文件/搜索/状态事件类 HTTP 路由。 */
export async function handleWorkspaceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, ctx.snapshot());
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
    });
    res.socket?.setNoDelay(true);
    res.flushHeaders?.();
    res.write(': connected\n\n');
    const headerLastEventId = req.headers['last-event-id'];
    const lastEventHeader = Array.isArray(headerLastEventId)
      ? headerLastEventId[0]
      : headerLastEventId;
    const sinceSeq = Math.max(
      Number(url.searchParams.get('sinceSeq') ?? 0) || 0,
      Number(lastEventHeader ?? 0) || 0,
    );
    for (const event of ctx.getRuntime().events) {
      const seq = (event as { seq?: number }).seq;
      if ((seq ?? 0) > sinceSeq) {
        const idLine = typeof seq === 'number' && seq > 0 ? `id: ${seq}\n` : '';
        res.write(`${idLine}data: ${JSON.stringify(event)}\n\n`);
      }
    }
    ctx.sseClients.add(res);
    // 定期发送 SSE 注释帧作为心跳，避免长连接空闲被代理/运行时断开。
    const heartbeatRaw = Number(process.env.LOOM_SSE_HEARTBEAT_MS ?? 15_000);
    const heartbeatMs = Number.isFinite(heartbeatRaw) && heartbeatRaw > 0 ? Math.max(50, heartbeatRaw) : 15_000;
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        ctx.sseClients.delete(res);
      }
    }, heartbeatMs);
    heartbeat.unref?.();
    const cleanup = (): void => {
      clearInterval(heartbeat);
      ctx.sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/search') {
    const query = (url.searchParams.get('q') ?? '').trim();
    if (query.length === 0) {
      sendJson(res, 400, { error: '缺少查询参数 q' });
      return true;
    }
    const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit') ?? 8) || 8));
    const pathFilter = url.searchParams.get('path') ?? undefined;
    const results = await ctx.getRuntime().codeIndex.search(query, {
      limit,
      ...(pathFilter ? { path: pathFilter } : {}),
    });
    sendJson(res, 200, {
      query,
      results,
      search: ctx.snapshot().search,
    });
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/tree') {
    const depth = Math.min(6, Math.max(1, Number(url.searchParams.get('depth') ?? 4) || 4));
    const nodes = await buildWorkspaceTree(ctx.getRuntime().sandbox.workspace, depth);
    sendJson(res, 200, {
      name: path.basename(ctx.workspaceRoot),
      root: ctx.workspaceRoot,
      nodes,
    });
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/file') {
    const rel = (url.searchParams.get('path') ?? '').trim();
    if (rel.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    if (isSensitivePath(rel)) {
      sendJson(res, 403, { error: '禁止访问敏感文件' });
      return true;
    }
    try {
      const file = await ctx.getRuntime().sandbox.workspace.readText(rel);
      sendJson(res, 200, { path: file.relPath, text: file.text });
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/save') {
    const body = await readJsonBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (rel.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    if (typeof body.text !== 'string') {
      sendJson(res, 400, { error: 'text 必须是字符串' });
      return true;
    }
    if (isSensitivePath(rel)) {
      sendJson(res, 403, { error: '禁止访问敏感文件' });
      return true;
    }
    try {
      const saved = await ctx.getRuntime().sandbox.workspace.writeText(rel, body.text);
      sendJson(res, 200, { ok: true, path: saved.relPath, bytes: saved.bytes });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      if (
        err instanceof Error &&
        (err.name === 'WorkspaceBoundaryError' || err.message.includes('越出工作区'))
      ) {
        sendJson(res, 403, { error: err.message });
        return true;
      }
      if (err instanceof Error && err.message.includes('过大')) {
        sendJson(res, 413, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  return false;
}
