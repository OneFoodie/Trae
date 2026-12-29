import type { ToolResult } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

export const runWorkflowTool: ToolDef = {
  name: 'run_workflow',
  title: '运行工作流',
  description:
    '按工作流定义编排多个子代理节点并返回运行结果（runId、状态、汇总结论）。' +
    '支持节点类型 agent（任务代理）、branch（按出边条件分支）、map（并行展开数组）、merge（all/any 汇聚）、workflow-call（嵌套工作流）；' +
    '边可用 when 表达式控制、节点可设 onFailure.rollbackTo 自动回退重试，limits 可限制并行、token、时长与回滚次数。' +
    '适合把复杂的多步骤/多文件任务拆成可观测、可回退、可重放的流程。',
  inputSchema: {
    type: 'object',
    properties: {
      definition: {
        type: 'object',
        description:
          '工作流定义对象：{ id, inputs?, nodes:[{ id, type, task?, items?, itemTask?, join?, profile?, mode?, paths?, maxSteps?, workflow?, workflowId?, inputs?, when?, onFailure?, protected?, irreversible? }], edges?:[{ from, to, when?, label? }], limits?, entry?, onFailure? }',
      },
      inputs: { type: 'object', description: '运行输入变量（模板中通过 {{inputs.xxx}} 引用）' },
      run_id: { type: 'string', description: '可选自定义 runId；缺省自动生成' },
    },
    required: ['definition'],
  },
  sideEffect: 'exec',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 600_000,
  maxOutputBytes: 64 * 1024,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!ctx.runWorkflow) throw new Error('当前会话不支持工作流编排');
    const rawDefinition = input.definition;
    let definition: unknown = rawDefinition;
    if (typeof rawDefinition === 'string') {
      try {
        definition = JSON.parse(rawDefinition);
      } catch (err) {
        throw new Error(`工作流定义不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const inputs =
      input.inputs !== null && typeof input.inputs === 'object' && !Array.isArray(input.inputs)
        ? (input.inputs as Record<string, unknown>)
        : undefined;
    const runId = typeof input.run_id === 'string' && input.run_id.trim().length > 0 ? input.run_id.trim() : undefined;
    const result = await ctx.runWorkflow({
      definition,
      ...(inputs ? { inputs } : {}),
      ...(runId ? { runId } : {}),
    });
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
