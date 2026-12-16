import { rmSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidSessionId, validateSessionTitle } from '../../../domain/sessions.ts';
import { parseJsonBody, readJsonBody, sendJson } from '../http-utils.ts';
import type { LaunchedTask, UiHttpContext } from '../server-context.ts';

function sessionOpStatus(message: string): number {
  if (/会话切换中|已有任务在运行|有任务在运行|无需重试/.test(message)) return 409;
  if (/未找到|没有可重新发送|尚未选择工程目录/.test(message)) return 404;
  if (/不能为空|无效|必须/.test(message)) return 400;
  return 500;
}

const readOptionalBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  try {
    return await readJsonBody(req);
  } catch {
    return {};
  }
};

const respondLaunchedTask = async (
  res: ServerResponse,
  launched: LaunchedTask,
  wait: boolean,
): Promise<void> => {
  if (wait) {
    const result = await launched.completion;
    sendJson(res, 200, result);
    return;
  }
  sendJson(res, 202, {
    ok: true,
    taskId: launched.taskId,
    sessionId: launched.sessionId,
    status: 'running',
  });
};

/** 多会话生命周期 HTTP 路由：列出、新建、切换、重命名、删除。 */
export async function handleSessionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/sessions') {
    sendJson(res, 200, {
      activeSessionId: ctx.getSessionId(),
      sessions: (await ctx.sessions.list(ctx.workspaceRoot)).map((meta) => ctx.sessionSummary(meta)),
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/sessions/events') {
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!isValidSessionId(id)) {
      sendJson(res, 400, { error: '非法会话 ID' });
      return true;
    }
    const meta = id === ctx.getSessionId() ? ctx.getActiveMeta() : await ctx.sessions.get(id);
    if (!meta || path.resolve(meta.workspaceRoot) !== path.resolve(ctx.workspaceRoot)) {
      sendJson(res, 404, { error: '会话不存在' });
      return true;
    }
    const beforeRaw = Number(url.searchParams.get('beforeSeq') ?? 0);
    const beforeSeq =
      Number.isFinite(beforeRaw) && beforeRaw > 0 ? Math.floor(beforeRaw) : Number.MAX_SAFE_INTEGER;
    const limitRaw = Number(url.searchParams.get('limit') ?? 2000);
    const limit = Math.min(5000, Math.max(1, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 2000));
    const all = await ctx.sessions.readEvents(id);
    const filtered = all.filter(
      (event) => typeof event.seq === 'number' && event.seq < beforeSeq,
    );
    const events = filtered.slice(-limit);
    sendJson(res, 200, { ok: true, events, hasMore: filtered.length > events.length });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions') {
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    let title: string | undefined;
    if (body.title !== undefined) {
      try {
        title = validateSessionTitle(body.title);
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
    ctx.setSwitchingSession(true);
    let createdId: string | undefined;
    try {
      const created = await ctx.sessions.create({
        workspaceRoot: ctx.workspaceRoot,
        ...(title !== undefined ? { title } : {}),
      });
      createdId = created.id;
      const meta = (await ctx.sessions.get(created.id, { warn: false })) ?? created;
      await ctx.activateSession(meta);
      sendJson(res, 200, { ok: true, session: ctx.sessionSummary(meta), state: ctx.snapshot() });
    } catch (err) {
      if (createdId) await ctx.sessions.remove(createdId).catch(() => undefined);
      sendJson(res, 500, {
        error: `新建会话失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      ctx.setSwitchingSession(false);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/switch') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (id.length === 0) {
      sendJson(res, 400, { error: '缺少会话 id' });
      return true;
    }
    if (!isValidSessionId(id)) {
      sendJson(res, 400, { error: '非法会话 ID' });
      return true;
    }
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    if (id === ctx.getSessionId()) {
      sendJson(res, 200, {
        ok: true,
        session: ctx.sessionSummary(ctx.getActiveMeta()),
        state: ctx.snapshot(),
      });
      return true;
    }
    const target = await ctx.sessions.get(id);
    if (!target || path.resolve(target.workspaceRoot) !== path.resolve(ctx.workspaceRoot)) {
      sendJson(res, 404, { error: '会话不存在' });
      return true;
    }
    ctx.setSwitchingSession(true);
    try {
      await ctx.activateSession(target);
      sendJson(res, 200, { ok: true, session: ctx.sessionSummary(target), state: ctx.snapshot() });
    } catch (err) {
      sendJson(res, 500, {
        error: `切换会话失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      ctx.setSwitchingSession(false);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/rename') {
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!isValidSessionId(id)) {
      sendJson(res, 400, { error: '非法会话 ID' });
      return true;
    }
    let title: string;
    try {
      title = validateSessionTitle(body.title);
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      return true;
    }
    const meta = id === ctx.getSessionId() ? ctx.getActiveMeta() : await ctx.sessions.get(id);
    if (!meta || path.resolve(meta.workspaceRoot) !== path.resolve(ctx.workspaceRoot)) {
      sendJson(res, 404, { error: '会话不存在' });
      return true;
    }
    meta.title = title;
    meta.titleSource = 'custom';
    meta.updatedAt = Date.now();
    ctx.queueMetaSave(meta);
    await ctx.flushMetaSaves();
    sendJson(res, 200, { ok: true, session: ctx.sessionSummary(meta) });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/edit') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const seq = body.seq;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= 0) {
      sendJson(res, 400, { error: 'seq 必须是正整数' });
      return true;
    }
    if (text.length === 0) {
      sendJson(res, 400, { error: 'prompt 不能为空' });
      return true;
    }
    if (text.length > 100_000) {
      sendJson(res, 400, { error: 'prompt 过长（最多 100000 字符）' });
      return true;
    }
    const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
    try {
      const launched = await ctx.editAndResend({ seq, text, ...(agentId ? { agentId } : {}) });
      await respondLaunchedTask(res, launched, body.wait === true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, sessionOpStatus(message), { error: message });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/regenerate') {
    const body = await readOptionalBody(req);
    try {
      const launched = await ctx.regenerateLast();
      await respondLaunchedTask(res, launched, body.wait === true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, sessionOpStatus(message), { error: message });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/retry') {
    const body = await readOptionalBody(req);
    try {
      const launched = await ctx.retryFailedTurn();
      await respondLaunchedTask(res, launched, body.wait === true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, sessionOpStatus(message), { error: message });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/fork') {
    const body = await readOptionalBody(req);
    let fromSeq: number | undefined;
    if (body.fromSeq !== undefined) {
      if (typeof body.fromSeq !== 'number' || !Number.isInteger(body.fromSeq) || body.fromSeq <= 0) {
        sendJson(res, 400, { error: 'fromSeq 必须是正整数' });
        return true;
      }
      fromSeq = body.fromSeq;
    }
    let title: string | undefined;
    if (body.title !== undefined) {
      if (typeof body.title !== 'string') {
        sendJson(res, 400, { error: 'title 必须是字符串' });
        return true;
      }
      title = body.title;
    }
    try {
      const result = await ctx.forkSession({
        ...(fromSeq !== undefined ? { fromSeq } : {}),
        ...(title !== undefined ? { title } : {}),
      });
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, sessionOpStatus(message), { error: message });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/sessions/delete') {
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!isValidSessionId(id)) {
      sendJson(res, 400, { error: '非法会话 ID' });
      return true;
    }
    if (id === ctx.getSessionId()) {
      sendJson(res, 409, { error: '不能删除当前会话，请先切换' });
      return true;
    }
    const meta = await ctx.sessions.get(id);
    if (!meta || path.resolve(meta.workspaceRoot) !== path.resolve(ctx.workspaceRoot)) {
      sendJson(res, 404, { error: '会话不存在' });
      return true;
    }
    if (ctx.isSessionBusy(id)) {
      sendJson(res, 409, { error: '该会话有任务运行中，无法删除' });
      return true;
    }
    await ctx.flushMetaSaves();
    await ctx.disposeSessionRuntime(id);
    await ctx.sessions.remove(id);
    ctx.checkpoints.remove(id);
    rmSync(path.join(ctx.auditDir, `${id}.jsonl`), { force: true });
    rmSync(path.join(ctx.sessionsDir, 'traces', `${id}.jsonl`), { force: true });
    sendJson(res, 200, {
      ok: true,
      activeSessionId: ctx.getSessionId(),
      sessions: (await ctx.sessions.list(ctx.workspaceRoot)).map((metaItem) => ctx.sessionSummary(metaItem)),
    });
    return true;
  }

  return false;
}
