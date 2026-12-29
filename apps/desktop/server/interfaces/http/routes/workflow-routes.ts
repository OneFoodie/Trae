import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  WorkflowControlAction,
  WorkflowControlInput,
} from '@loom/runtime';
import { parseJsonBody, sendJson } from '../http-utils.ts';
import type { UiHttpContext } from '../server-context.ts';

const ACTIONS = new Set<WorkflowControlAction>([
  'pause',
  'resume',
  'cancel',
  'skip',
  'retry',
  'rewind',
  'restore',
  'fork',
]);

const FILE_MODES = new Set(['subtree', 'snapshot', 'none']);

function pickString(raw: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function pickBoolean(raw: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/** 解析工作流控制请求体（camelCase 为主，兼容 snake_case）。 */
export function parseWorkflowControlBody(
  body: Record<string, unknown>,
): { ok: true; input: WorkflowControlInput } | { ok: false; error: string } {
  const runId = pickString(body, 'runId', 'run_id');
  if (!runId) return { ok: false, error: '缺少 runId' };
  const actionRaw = pickString(body, 'action');
  if (!actionRaw) return { ok: false, error: '缺少 action' };
  if (!ACTIONS.has(actionRaw as WorkflowControlAction)) {
    return { ok: false, error: `不支持的控制动作: ${actionRaw}` };
  }
  const input: WorkflowControlInput = {
    runId,
    action: actionRaw as WorkflowControlAction,
  };
  const nodeId = pickString(body, 'nodeId', 'node_id');
  const toNode = pickString(body, 'toNode', 'to_node');
  const fromNode = pickString(body, 'fromNode', 'from_node');
  const newRunId = pickString(body, 'newRunId', 'new_run_id');
  const reason = pickString(body, 'reason');
  const feedback = pickString(body, 'feedback');
  if (nodeId) input.nodeId = nodeId;
  if (toNode) input.toNode = toNode;
  if (fromNode) input.fromNode = fromNode;
  if (newRunId) input.newRunId = newRunId;
  if (reason) input.reason = reason;
  if (feedback) input.feedback = feedback;
  const rerunTarget = pickBoolean(body, 'rerunTarget', 'rerun_target');
  const autoResume = pickBoolean(body, 'autoResume', 'auto_resume');
  if (rerunTarget !== undefined) input.rerunTarget = rerunTarget;
  if (autoResume !== undefined) input.autoResume = autoResume;
  const files = pickString(body, 'files');
  if (files !== undefined) {
    if (!FILE_MODES.has(files)) {
      return { ok: false, error: `files 非法: ${files}（可选: subtree/snapshot/none）` };
    }
    input.files = files as 'subtree' | 'snapshot' | 'none';
  }
  const snapshotSeqRaw = body.snapshotSeq ?? body.snapshot_seq;
  if (snapshotSeqRaw !== undefined) {
    if (typeof snapshotSeqRaw !== 'number' || !Number.isInteger(snapshotSeqRaw) || snapshotSeqRaw < 0) {
      return { ok: false, error: 'snapshotSeq 必须是非负整数' };
    }
    input.snapshotSeq = snapshotSeqRaw;
  }
  if (body.overrides !== undefined) {
    if (body.overrides === null || typeof body.overrides !== 'object' || Array.isArray(body.overrides)) {
      return { ok: false, error: 'overrides 必须是 JSON 对象' };
    }
    input.overrides = body.overrides as Record<string, unknown>;
  }
  return { ok: true, input };
}

function workflowRunNotFound(runId: string): string {
  return `找不到工作流运行: ${runId}`;
}

/** 工作流运行与控制 HTTP 路由（供 CLI/桌面端/桥接客户端调用）。 */
export async function handleWorkflowRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: UiHttpContext,
): Promise<boolean> {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/workflows') {
    sendJson(res, 200, { runs: ctx.listWorkflows() });
    return true;
  }

  if (req.method === 'GET' && (pathname === '/api/workflows/status' || pathname.startsWith('/api/workflows/'))) {
    const runId =
      pathname === '/api/workflows/status'
        ? (url.searchParams.get('runId') ?? url.searchParams.get('run_id') ?? '').trim()
        : decodeURIComponent(pathname.slice('/api/workflows/'.length)).trim();
    if (runId.length === 0) {
      sendJson(res, 400, { error: '缺少 runId' });
      return true;
    }
    const run = ctx.getWorkflowRun(runId);
    if (!run) {
      sendJson(res, 404, { error: workflowRunNotFound(runId) });
      return true;
    }
    sendJson(res, 200, { run });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/workflows/run') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    let definition = body.definition;
    if (typeof definition === 'string') {
      try {
        definition = JSON.parse(definition) as unknown;
      } catch {
        sendJson(res, 400, { error: 'definition 不是合法 JSON' });
        return true;
      }
    }
    if (definition === null || typeof definition !== 'object' || Array.isArray(definition)) {
      sendJson(res, 400, { error: '缺少 definition 工作流定义对象' });
      return true;
    }
    const inputsRaw = body.inputs;
    if (
      inputsRaw !== undefined &&
      (inputsRaw === null || typeof inputsRaw !== 'object' || Array.isArray(inputsRaw))
    ) {
      sendJson(res, 400, { error: 'inputs 必须是 JSON 对象' });
      return true;
    }
    if (body.runId !== undefined && typeof body.runId !== 'string') {
      sendJson(res, 400, { error: 'runId 必须是字符串' });
      return true;
    }
    const runId =
      typeof body.runId === 'string' && body.runId.trim().length > 0 ? body.runId.trim() : undefined;
    try {
      const launched = ctx.startWorkflow({
        definition,
        ...(inputsRaw ? { inputs: inputsRaw as Record<string, unknown> } : {}),
        ...(runId ? { runId } : {}),
      });
      if (body.wait === true) {
        const result = await launched.completion;
        sendJson(res, 200, result);
      } else {
        sendJson(res, 202, { ok: true, runId: launched.runId, status: 'running' });
      }
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/workflows/control') {
    const body = await parseJsonBody(req, res);
    if (!body) return true;
    const parsed = parseWorkflowControlBody(body);
    if (!parsed.ok) {
      sendJson(res, 400, { error: parsed.error });
      return true;
    }
    try {
      const result = await ctx.controlWorkflow(parsed.input);
      if (result.ok) {
        sendJson(res, 200, result);
      } else if (/找不到工作流运行/.test(result.error ?? '')) {
        sendJson(res, 404, result);
      } else if (/文件冲突|未通过审批|正在执行/.test(result.error ?? '')) {
        sendJson(res, 409, result);
      } else {
        sendJson(res, 400, result);
      }
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  return false;
}
