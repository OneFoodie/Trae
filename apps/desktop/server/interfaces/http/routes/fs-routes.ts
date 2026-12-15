import type { IncomingMessage, ServerResponse } from 'node:http';
import { FsAccessError } from '../../../domain/fs-browser.ts';
import { sendJson, readJsonBody } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

/** 目录浏览、工作区切换与输入块（Skill / MCP）数据源路由。 */
export async function handleFsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/fs/list') {
    try {
      const listing = await ctx.listDirectories(url.searchParams.get('path') ?? undefined);
      sendJson(res, 200, listing);
    } catch (err) {
      sendJson(res, err instanceof FsAccessError ? err.status : 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/workspace/switch') {
    if (ctx.isBusy()) {
      sendJson(res, 409, { error: '当前有任务在运行，请等待完成后再切换工作区' });
      return true;
    }
    if (ctx.isSwitchingSession()) {
      sendJson(res, 409, { error: '会话切换中，请稍候' });
      return true;
    }
    const body = await readJsonBody(req);
    const target = typeof body.path === 'string' ? body.path : '';
    try {
      const state = await ctx.switchWorkspace(target);
      sendJson(res, 200, state);
    } catch (err) {
      const status = err instanceof FsAccessError ? err.status : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/blocks/skills') {
    const skills = await ctx.listSkills();
    sendJson(res, 200, { workspaceRoot: ctx.workspaceRoot, skills });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/blocks/skill') {
    const name = (url.searchParams.get('name') ?? '').trim();
    if (name.length === 0) {
      sendJson(res, 400, { error: '缺少 name' });
      return true;
    }
    try {
      const skill = await ctx.readSkill(name);
      sendJson(res, 200, skill);
    } catch (err) {
      sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/blocks/mcp') {
    sendJson(res, 200, { servers: ctx.listMcpServers() });
    return true;
  }

  return false;
}
