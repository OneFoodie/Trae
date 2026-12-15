import type { ToolResult } from '@loom/protocol';
import { resultMetric, type ToolDef } from '../../domain/tool.ts';

function tailLines(text: string, maxLines: number): string {
  const lines = text.split(/\r?\n/);
  return lines.slice(-maxLines).join('\n');
}

const RUN_TIMEOUT_MS = 30_000;
const RUN_MAX_OUTPUT_BYTES = 64 * 1024;

export const runCommandTool: ToolDef = {
  name: 'run_command',
  title: '执行命令',
  description:
    '在工作区沙箱内执行一条 shell 命令，返回退出码与输出尾部。用于 git 状态、构建、测试等；禁止用 shell 做文件文本替换，修改文件请使用编辑工具。',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的命令，如 git status --short' },
    },
    required: ['command'],
  },
  sideEffect: 'exec',
  parallelSafe: false,
  approval: 'once',
  timeoutMs: RUN_TIMEOUT_MS,
  maxOutputBytes: RUN_MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const command = String(input.command ?? '').trim();
    if (command.length === 0) throw new Error('command 不能为空');
    const res = await ctx.sandbox.exec(command, {
      timeoutMs: RUN_TIMEOUT_MS,
      maxOutputBytes: RUN_MAX_OUTPUT_BYTES,
      signal: ctx.signal,
    });
    const combined = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
    const output = tailLines(combined, 200);
    const flags = [
      res.timedOut ? '超时' : '',
      res.aborted ? '已中断' : '',
      res.truncated ? '输出已截断' : '',
    ].filter(Boolean);
    const summary = `退出码 ${res.exitCode ?? 'null'}（${res.durationMs}ms）${flags.length > 0 ? ' · ' + flags.join(' · ') : ''}`;
    return {
      ok: res.ok,
      summary,
      content: output.length > 0 ? [{ type: 'text', text: output }] : [],
      retryable: res.timedOut || res.aborted,
      metrics: resultMetric(startedAt, output, res.truncated),
    };
  },
};
