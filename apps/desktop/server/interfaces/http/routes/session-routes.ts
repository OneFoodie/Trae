import { rmSync } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidSessionId, validateSessionTitle } from '../../../domain/sessions.ts';
import { parseJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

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

  if (req.method === 'POST' && pathname === '/api/sessions') {
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前有任务运行中，无法新建会话' });
      return true;
    }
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
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前有任务运行中，无法切换会话' });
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

  if (req.method === 'POST' && pathname === '/api/sessions/delete') {
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前有任务运行中，无法删除会话' });
      return true;
    }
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
    await ctx.flushMetaSaves();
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
