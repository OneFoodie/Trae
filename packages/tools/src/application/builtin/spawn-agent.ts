import type { ToolResult } from '@loom/protocol';
import type { ToolDef } from '../../domain/tool.ts';

export const spawnAgentTool: ToolDef = {
  name: 'spawn_agent',
  title: '派生只读子代理',
  description:
    '派生一个只读 Explorer 子代理，在独立上下文中并行探索（读文件/检索），只返回结构化结论，不修改文件。' +
    '适合跨多模块定位与大范围重构前的扇出探索。',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: '交给子代理的探索任务' },
      paths: { type: 'array', description: '限定目录列表，如 ["src/api"]' },
      max_steps: { type: 'integer', description: '子代理最大步数 1~8，默认 4' },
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
    return ctx.spawnAgent({
      task,
      ...(paths && paths.length > 0 ? { paths } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    });
  },
};
