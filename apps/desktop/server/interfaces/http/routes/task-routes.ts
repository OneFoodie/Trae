import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidHunkPayload } from '../../../domain/edit-review.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

const readOptionalJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
  try {
    return await readJsonBody(req);
  } catch {
    return {};
  }
};

/** 任务执行、审批、提问与编辑审阅控制类 HTTP 路由。 */
export async function handleTaskRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'POST' && pathname === '/api/task') {
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前已有任务在运行' });
      return true;
    }
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const hasSegments = Array.isArray(body.segments) && body.segments.length > 0;
    if (prompt.length === 0 && !hasSegments) {
      sendJson(res, 400, { error: 'prompt 不能为空' });
      return true;
    }
    const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
    let launched;
    try {
      launched = ctx.startTask(prompt, agentId, {
        ...(body.blocks !== undefined ? { blocks: body.blocks } : {}),
        ...(body.segments !== undefined ? { segments: body.segments } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/已有任务在运行/.test(message)) {
        sendJson(res, 409, { error: message });
        return true;
      }
      if (/不能为空/.test(message)) {
        sendJson(res, 400, { error: message });
        return true;
      }
      throw err;
    }
    if (body.wait === true) {
      const result = await launched.completion;
      sendJson(res, 200, result);
    } else {
      sendJson(res, 202, {
        ok: true,
        taskId: launched.taskId,
        sessionId: launched.sessionId,
        status: 'running',
      });
    }
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/tasks') {
    sendJson(res, 200, { tasks: ctx.listTasks() });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/resume') {
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前已有任务在运行' });
      return true;
    }
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await readOptionalJsonBody(req);
    let launched;
    try {
      launched = ctx.resumeTask();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/已有任务在运行/.test(message)) {
        sendJson(res, 409, { error: message });
        return true;
      }
      throw err;
    }
    if (body.wait === true) {
      const result = await launched.completion;
      sendJson(res, 200, result);
    } else {
      sendJson(res, 202, {
        ok: true,
        taskId: launched.taskId,
        sessionId: launched.sessionId,
        status: 'running',
      });
    }
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/stop') {
    const body = await readOptionalJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined;
    ctx.stopTask(sessionId);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/compact') {
    try {
      const result = await ctx.compactContext();
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, /运行中/.test(message) ? 409 : 500, { error: message });
    }
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/provider/retry') {
    const providerStatus = ctx.refreshProviderStatus();
    sendJson(res, 200, { ok: true, providerStatus });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/approval') {
    const body = await readJsonBody(req);
    const callId = String(body.callId ?? '');
    const resolve = ctx.pendingApprovals.get(callId);
    if (!resolve) {
      sendJson(res, 404, { error: '没有待处理的审批' });
      return true;
    }
    resolve({ approved: body.approved === true, remember: body.remember === true });
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/question') {
    const body = await readJsonBody(req);
    const callId = String(body.callId ?? '');
    const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
    if (answer.length === 0) {
      sendJson(res, 400, { error: '回答不能为空' });
      return true;
    }
    if (answer.length > 4000) {
      sendJson(res, 400, { error: '回答过长（最多 4000 字符）' });
      return true;
    }
    const resolve = ctx.pendingQuestions.get(callId);
    if (!resolve) {
      sendJson(res, 404, { error: '没有待回答的问题' });
      return true;
    }
    resolve(answer);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/undo') {
    sendJson(res, 200, ctx.getRuntime().undoLastEdit());
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/undo-all') {
    sendJson(res, 200, ctx.getRuntime().undoAllEdits());
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/edit/reject') {
    const body = await readJsonBody(req);
    const file = typeof body.path === 'string' ? body.path.trim() : '';
    const hunk = body.hunk;
    if (file.length === 0 || !isValidHunkPayload(hunk)) {
      sendJson(res, 400, { error: '缺少 path 或 hunk 格式无效' });
      return true;
    }
    try {
      const change = await ctx.getRuntime().rejectHunk(file, hunk);
      sendJson(res, 200, { ok: true, change });
    } catch (err) {
      sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}
