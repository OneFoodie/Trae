import type { TodoItem, ToolResult } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

const STATUSES = new Set(['pending', 'in_progress', 'done']);

export const taskTodoTool: ToolDef = {
  name: 'task_todo',
  title: '更新计划',
  description: '维护当前任务的待办清单。用于向用户展示计划与进度；每项包含 text 与 status（pending / in_progress / done）。',
  inputSchema: {
    type: 'object',
    properties: {
      items: { type: 'array', description: '待办数组：[{ text, status? }]' },
    },
    required: ['items'],
  },
  sideEffect: 'write',
  parallelSafe: false,
  approval: 'never',
  timeoutMs: 2000,
  maxOutputBytes: 8192,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    if (!Array.isArray(input.items)) throw new Error('items 必须是数组');
    const items: TodoItem[] = input.items.map((raw, idx) => {
      if (raw === null || typeof raw !== 'object') throw new Error(`items[${idx}] 必须是对象`);
      const obj = raw as Record<string, unknown>;
      const text = typeof obj.text === 'string' ? obj.text.trim() : '';
      if (text.length === 0) throw new Error(`items[${idx}].text 不能为空`);
      const statusRaw = obj.status === undefined ? 'pending' : String(obj.status);
      if (!STATUSES.has(statusRaw)) throw new Error(`items[${idx}].status 非法: ${statusRaw}`);
      const id = typeof obj.id === 'string' && obj.id.length > 0 ? obj.id : `t-${idx + 1}`;
      return { id, text, status: statusRaw as TodoItem['status'] };
    });
    ctx.setTodo?.(items);
    const done = items.filter((i) => i.status === 'done').length;
    const text = items.map((i) => `${i.status === 'done' ? '[x]' : i.status === 'in_progress' ? '[~]' : '[ ]'} ${i.text}`).join('\n');
    return {
      ok: true,
      summary: `更新计划：${items.length} 项（${done} 项已完成）`,
      content: [{ type: 'text', text }],
      metrics: resultMetric(startedAt, text),
    };
  },
};
