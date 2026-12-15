import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

/** 治理报告 HTTP 路由。 */
export async function handleGovernanceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/api/governance') {
    sendJson(res, 200, await ctx.getGovernanceReport());
    return true;
  }
  return false;
}
