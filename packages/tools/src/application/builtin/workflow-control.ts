import type { ToolResult } from '@loom/protocol';
import {
  resultMetric,
  type ToolDef,
  type WorkflowControlAction,
  type WorkflowControlInput,
} from '../../domain/tool.ts';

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

export const workflowControlTool: ToolDef = {
  name: 'workflow_control',
  title: '控制工作流运行',
  description:
    '控制已启动的工作流运行：pause（暂停）、resume（恢复）、cancel（取消）、skip（跳过失败节点）、retry（重跑节点子树）、' +
    'rewind（回退到指定节点并使后代失效重跑，可选择撤销该子树文件 patch 或恢复快照）、restore（仅恢复文件不改节点状态）、' +
    'fork（以当前状态分叉新 runId，可从指定节点起重跑）。文件冲突时操作原子失败且不改变任何节点状态。',
  inputSchema: {
    type: 'object',
    properties: {
      run_id: { type: 'string', description: '目标工作流 runId' },
      action: {
        type: 'string',
        description: '控制动作：pause / resume / cancel / skip / retry / rewind / restore / fork',
      },
      node_id: { type: 'string', description: 'skip / retry 的目标节点 id' },
      to_node: { type: 'string', description: 'rewind / restore 的目标节点 id' },
      from_node: { type: 'string', description: 'fork 后从该节点起回退重跑' },
      rerun_target: { type: 'boolean', description: 'rewind/fork 是否重跑目标节点本身，默认 true' },
      overrides: { type: 'object', description: '覆盖 inputs 变量（rewind/fork）' },
      auto_resume: { type: 'boolean', description: '控制应用后是否自动恢复调度（默认 true）' },
      files: { type: 'string', description: '文件处理策略：subtree（撤销节点子树补丁）/ snapshot（恢复快照）/ none' },
      snapshot_seq: { type: 'integer', description: 'files=snapshot 时指定影子快照序号' },
      new_run_id: { type: 'string', description: 'fork 新运行的 runId（可选）' },
      reason: { type: 'string', description: 'pause/cancel/skip 的原因说明' },
      feedback: { type: 'string', description: 'rewind 重跑时注入目标节点的反馈文本' },
    },
    required: ['run_id', 'action'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 600_000,
  maxOutputBytes: 32 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.workflowControl) throw new Error('当前会话不支持工作流控制');
    const runId = String(input.run_id ?? '').trim();
    const action = String(input.action ?? '').trim() as WorkflowControlAction;
    if (runId.length === 0) throw new Error('run_id 不能为空');
    if (!ACTIONS.has(action)) throw new Error(`不支持的控制动作: ${action}`);
    const request: WorkflowControlInput = {
      runId,
      action,
      ...(typeof input.node_id === 'string' && input.node_id.length > 0 ? { nodeId: input.node_id } : {}),
      ...(typeof input.to_node === 'string' && input.to_node.length > 0 ? { toNode: input.to_node } : {}),
      ...(typeof input.from_node === 'string' && input.from_node.length > 0
        ? { fromNode: input.from_node }
        : {}),
      ...(typeof input.rerun_target === 'boolean' ? { rerunTarget: input.rerun_target } : {}),
      ...(input.overrides !== null &&
      typeof input.overrides === 'object' &&
      !Array.isArray(input.overrides)
        ? { overrides: input.overrides as Record<string, unknown> }
        : {}),
      ...(typeof input.auto_resume === 'boolean' ? { autoResume: input.auto_resume } : {}),
      ...(input.files === 'subtree' || input.files === 'snapshot' || input.files === 'none'
        ? { files: input.files }
        : {}),
      ...(typeof input.snapshot_seq === 'number' ? { snapshotSeq: Math.floor(input.snapshot_seq) } : {}),
      ...(typeof input.new_run_id === 'string' && input.new_run_id.length > 0
        ? { newRunId: input.new_run_id }
        : {}),
      ...(typeof input.reason === 'string' && input.reason.length > 0 ? { reason: input.reason } : {}),
      ...(typeof input.feedback === 'string' && input.feedback.length > 0
        ? { feedback: input.feedback }
        : {}),
    };
    const result = await ctx.workflowControl(request);
    const payload = JSON.stringify(result, null, 2);
    const content: ToolResult['content'] = [];
    if (result.output) content.push({ type: 'text', text: result.output });
    content.push({ type: 'text', text: payload });
    return {
      ok: result.ok,
      summary: result.summary,
      content,
      metrics: resultMetric(startedAt, payload),
    };
  },
};
