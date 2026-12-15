import type { IncomingMessage, ServerResponse } from 'node:http';
import { isValidHunkPayload } from '../../../domain/edit-review.ts';
import { readJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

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
    if (prompt.length === 0) {
      sendJson(res, 400, { error: 'prompt 不能为空' });
      return true;
    }
    const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
    const result = await ctx.startTask(prompt, agentId);
    sendJson(res, 200, result);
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
    const result = await ctx.resumeTask();
    sendJson(res, 200, result);
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/stop') {
    ctx.stopTask();
    sendJson(res, 200, { ok: true });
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
