import type { IncomingMessage, ServerResponse } from 'node:http';
import { isSensitivePath } from '@loom/protocol';
import { GitCommandError } from '../../../domain/git.ts';
import { sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

/** Git 状态与差异 HTTP 路由。 */
export async function handleGitRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/api/git/status') {
    sendJson(res, 200, await ctx.readGitStatus());
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/git/diff') {
    const rawPath = (url.searchParams.get('path') ?? '').trim();
    if (rawPath.length === 0) {
      sendJson(res, 400, { error: '缺少 path' });
      return true;
    }
    if (isSensitivePath(rawPath)) {
      sendJson(res, 403, { error: '禁止访问敏感文件' });
      return true;
    }
    const stagedParam = url.searchParams.get('staged');
    const staged = stagedParam === '1' || stagedParam === 'true';
    try {
      const diff = await ctx.readGitDiff(rawPath, staged);
      sendJson(res, 200, diff);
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
      if (err instanceof GitCommandError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  return false;
}
