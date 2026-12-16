import type { IncomingMessage, ServerResponse } from 'node:http';
import { FsAccessError } from '../../../domain/fs-browser.ts';
import { WorkspaceOpError } from '../../../domain/workspace-ops.ts';
import { sendJson, readJsonBody } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

function sendOpError(res: ServerResponse, err: unknown): void {
  if (err instanceof WorkspaceOpError || err instanceof FsAccessError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  if (err instanceof Error && (err.name === 'WorkspaceBoundaryError' || err.message.includes('越出工作区'))) {
    sendJson(res, 403, { error: err.message });
    return;
  }
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') {
    sendJson(res, 404, { error: err instanceof Error ? err.message : '文件或目录不存在' });
    return;
  }
  if (code === 'EEXIST') {
    sendJson(res, 409, { error: err instanceof Error ? err.message : '已存在同名文件或目录' });
    return;
  }
  sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
}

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

  if (req.method === 'GET' && pathname === '/api/workspace/recent') {
    sendJson(res, 200, { items: await ctx.listRecentWorkspaces() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/workspace/switch') {
    if (ctx.hasRunningTasks()) {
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

  if (req.method === 'POST' && pathname === '/api/workspace/reveal') {
    try {
      sendJson(res, 200, { ok: true, ...(await ctx.revealWorkspaceRoot()) });
    } catch (err) {
      sendOpError(res, err);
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

  if (req.method === 'POST' && pathname === '/api/mcp/probe') {
    sendJson(res, 200, { servers: await ctx.probeMcpServers() });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/blocks/files') {
    const rawLimit = Number(url.searchParams.get('limit') ?? 2000);
    const limit = Number.isFinite(rawLimit) ? Math.min(5000, Math.max(1, Math.floor(rawLimit))) : 2000;
    try {
      sendJson(res, 200, { files: await ctx.listWorkspaceFiles(limit) });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/blocks/symbols') {
    const rawLimit = Number(url.searchParams.get('limit') ?? 500);
    const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, Math.floor(rawLimit))) : 500;
    try {
      sendJson(res, 200, { symbols: await ctx.listWorkspaceSymbols(limit) });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/fs/create') {
    const body = await readJsonBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    const kind = body.kind === 'dir' ? 'dir' : 'file';
    if (rel.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    try {
      sendJson(res, 200, await ctx.createEntry(rel, kind));
    } catch (err) {
      sendOpError(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/fs/rename') {
    const body = await readJsonBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    const newName = typeof body.newName === 'string' ? body.newName.trim() : '';
    if (rel.length === 0 || newName.length === 0) {
      sendJson(res, 400, { error: '缺少 path 或 newName' });
      return true;
    }
    try {
      sendJson(res, 200, await ctx.renameEntry(rel, newName));
    } catch (err) {
      sendOpError(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/fs/delete') {
    const body = await readJsonBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (rel.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    try {
      sendJson(res, 200, { ok: true, ...(await ctx.deleteEntry(rel)) });
    } catch (err) {
      sendOpError(res, err);
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/fs/reveal') {
    const body = await readJsonBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (rel.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    try {
      sendJson(res, 200, { ok: true, ...(await ctx.revealEntry(rel)) });
    } catch (err) {
      sendOpError(res, err);
    }
    return true;
  }

  return false;
}
