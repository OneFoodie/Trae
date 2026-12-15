import type { ToolResult } from '@loom/protocol';
import type { ToolDef } from '../../domain/tool.ts';

export const spawnAgentTool: ToolDef = {
  name: 'spawn_agent',
  title: '派生并行子代理',
  description:
    '派生独立上下文的并行任务子代理并返回结构化结论。' +
    '默认 mode=general 为通用任务代理，可读写文件并按策略/审批执行命令，适合并行拆分独立子任务；' +
    'mode=readonly 为只读 Explorer，仅允许读文件/检索，适合大范围定位。同一步可同时派生多个子代理并行执行。',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: '交给子代理的任务' },
      paths: { type: 'array', description: '限定目录列表，如 ["src/api"]' },
      max_steps: { type: 'integer', description: '子代理最大步数 1~8，默认 general=6 / readonly=4' },
      mode: {
        type: 'string',
        description: '子代理模式：general（默认，通用任务/可写）或 readonly（只读 Explore）',
      },
    },
    required: ['task'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 120_000,
  maxOutputBytes: 32 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    if (!ctx.spawnAgent) throw new Error('当前会话不支持子代理');
    const task = String(input.task ?? '').trim();
    if (task.length === 0) throw new Error('task 不能为空');
    const paths = Array.isArray(input.paths)
      ? input.paths.filter((item): item is string => typeof item === 'string')
      : undefined;
    const maxSteps = input.max_steps === undefined ? undefined : Number(input.max_steps);
    const mode = input.mode === 'readonly' ? 'readonly' : 'general';
    return ctx.spawnAgent({
      task,
      mode,
      ...(paths && paths.length > 0 ? { paths } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    });
  },
};
