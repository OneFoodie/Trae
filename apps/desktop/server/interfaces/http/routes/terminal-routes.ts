import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_TERMINAL_INPUT_CHARS } from '../../../domain/terminal.ts';
import { parseJsonBody, sendJson, writeSseFrame } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

/** 终端 PTY HTTP/SSE 路由。 */
export async function handleTerminalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (
    req.method === 'POST' &&
    (pathname === '/api/terminal/start' || pathname === '/api/terminal/restart')
  ) {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const options = { cols: body.cols, rows: body.rows };
    try {
      const info =
        pathname === '/api/terminal/restart'
          ? ctx.terminals.restart(options)
          : ctx.terminals.start(options);
      sendJson(res, 200, info);
    } catch (err) {
      sendJson(res, 503, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/terminal/input') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    if (typeof body.data !== 'string' || body.data.length === 0) {
      sendJson(res, 400, { error: '缺少 data' });
      return true;
    }
    if (body.data.length > MAX_TERMINAL_INPUT_CHARS) {
      sendJson(res, 413, { error: '终端输入过长' });
      return true;
    }
    if (!ctx.terminals.write(body.data)) {
      sendJson(res, 409, { error: '终端会话未运行' });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/terminal/resize') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    if (typeof body.cols !== 'number' || typeof body.rows !== 'number') {
      sendJson(res, 400, { error: 'cols/rows 必须是数字' });
      return true;
    }
    const resized = ctx.terminals.resize(body.cols, body.rows);
    if (!resized) {
      sendJson(res, 409, { error: '终端会话未运行' });
      return true;
    }
    sendJson(res, 200, { ok: true, ...resized });
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/terminal/stream') {
    const sessionId = url.searchParams.get('sessionId') ?? '';
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    });
    res.write(': connected\n\n');
    ctx.terminalClients.add(res);
    let initial: ReturnType<UiHttpContext['terminals']['subscribe']> = null;
    let heartbeat: NodeJS.Timeout | undefined;
    const cleanup = (): void => {
      if (heartbeat) clearInterval(heartbeat);
      ctx.terminalClients.delete(res);
      initial?.unsubscribe();
    };
    initial = ctx.terminals.subscribe(sessionId, (event) => {
      if (res.writableEnded) return;
      writeSseFrame(res, event);
      if (event.type === 'exit') res.end();
    });
    if (!initial) {
      writeSseFrame(res, { type: 'error', message: '终端会话不存在或已重启' });
      res.end();
      cleanup();
      return true;
    }
    // 先注册监听再发送快照：同一同步帧内无新数据插入，保证不丢帧、不重复。
    writeSseFrame(res, {
      type: 'snapshot',
      data: initial.snapshot,
      running: initial.running,
      exitCode: initial.exitCode,
    });
    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);
    heartbeat.unref?.();
    req.on('close', cleanup);
    res.on('close', cleanup);
    return true;
  }
  return false;
}
