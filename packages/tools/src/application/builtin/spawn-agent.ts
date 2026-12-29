import type { ToolResult } from '@loom/protocol';
import type { ToolDef } from '../../domain/tool.ts';

export const spawnAgentTool: ToolDef = {
  name: 'spawn_agent',
  title: '派生并行子代理',
  description:
    '派生独立上下文的并行任务子代理并返回结构化结论。' +
    '默认 mode=general 为通用任务代理，可读写文件并按策略/审批执行命令，适合并行拆分独立子任务；' +
    'mode=readonly 为只读 Explorer，仅允许读文件/检索，适合大范围定位。同一步可同时派生多个子代理并行执行。' +
    '可通过 type 指定子代理类型：explorer（只读探索）、reviewer（只读审阅）、editor（最小改动编辑）、general（通用）。',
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
      type: {
        type: 'string',
        description: '子代理类型：explorer / reviewer / editor / general（可选，优先于 mode）',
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
    const rawType = typeof input.type === 'string' ? input.type.trim().toLowerCase() : '';
    const kind =
      rawType === 'explorer' || rawType === 'reviewer' || rawType === 'editor' || rawType === 'general'
        ? (rawType as 'explorer' | 'reviewer' | 'editor' | 'general')
        : undefined;
    const mode =
      kind === 'explorer' || kind === 'reviewer'
        ? 'readonly'
        : kind === 'editor' || kind === 'general'
          ? 'general'
          : input.mode === 'readonly'
            ? 'readonly'
            : 'general';
    return ctx.spawnAgent({
      task,
      mode,
      ...(kind ? { kind } : {}),
      ...(paths && paths.length > 0 ? { paths } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(ctx.patchTags && ctx.patchTags.length > 0 ? { patchTags: [...ctx.patchTags] } : {}),
    });
  },
};
