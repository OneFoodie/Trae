import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { AgentRuntime } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-subagent-orch-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('F-21 多代理编排：子代理类型、并发上限、步数预算、轨迹事件与结果汇总冲突检测', async () => {
  await withRepo(async (root) => {
    let active = 0;
    let maxActive = 0;
    let subCalls = 0;
    const subagentProvider: ModelProvider = {
      name: 'role-explorer-provider',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        subCalls++;
        active++;
        maxActive = Math.max(maxActive, active);
        const task = (req.messages[1]?.content ?? '').split('\n')[0] ?? '';
        const system = req.messages[0]?.content ?? '';
        await sleep(25);
        active--;
        const findings =
          task === '任务A'
            ? [{ file: 'src/a.ts', line: 1, note: '发现缺失校验' }]
            : task === '任务B'
              ? [{ file: 'src/a.ts', line: 1, note: '未发现问题' }]
              : [{ file: 'src/b.ts', line: 2, note: '只读探索完成' }];
        yield {
          type: 'text',
          delta: JSON.stringify({
            summary:
              system.includes('Reviewer')
                ? `审阅完成:${task}`
                : `探索完成:${task}`,
            findings,
            risks: task === '任务C' ? ['存在不确定项'] : [],
          }),
        };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const mainRequests: ModelRequest[] = [];
    const mainProvider: ModelProvider = {
      name: 'main-provider',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        mainRequests.push(req);
        const hasTool = req.messages.some((message) => message.role === 'tool');
        if (!hasTool) {
          yield {
            type: 'tool_use',
            call: { callId: 's1', tool: 'spawn_agent', input: { task: '任务A', type: 'explorer' } },
          };
          yield {
            type: 'tool_use',
            call: {
              callId: 's2',
              tool: 'spawn_agent',
              input: { task: '任务B', type: 'reviewer', max_steps: 5 },
            },
          };
          yield {
            type: 'tool_use',
            call: { callId: 's3', tool: 'spawn_agent', input: { task: '任务C', type: 'reviewer' } },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '汇总完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider: mainProvider,
      subagentProvider,
      subagentMaxConcurrent: 1,
      subagentMaxSteps: 2,
      maxSteps: 3,
    });
    const result = await runtime.runTask('并行分析多个模块');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '汇总完成');
    assert.equal(subCalls, 3, '子代理应由角色模型 Provider 执行');
    assert.equal(maxActive, 1, '并发上限为 1 时子代理不应并行执行');

    const starts = runtime.events.filter((event) => event.type === 'subagent.start');
    assert.equal(starts.length, 3);
    const startData = starts.map((event) => event.data as { kind: string; maxSteps: number; task: string });
    assert.ok(startData.some((item) => item.kind === 'explorer'));
    assert.ok(startData.some((item) => item.kind === 'reviewer' && item.task.includes('任务B')));
    const budgeted = startData.find((item) => item.task.includes('任务B'));
    assert.equal(budgeted?.maxSteps, 2, '子代理步数应被全局预算 2 限制');

    const finished = runtime.events.filter((event) => event.type === 'subagent.finished');
    assert.equal(finished.length, 3);
    const finishedData = finished.map(
      (event) => event.data as { ok: boolean; summary: string; kind: string; findings: unknown[]; risks: string[] },
    );
    assert.ok(finishedData.every((item) => item.ok));
    assert.ok(finishedData.some((item) => item.kind === 'reviewer' && item.summary.includes('审阅完成')));
    assert.ok(finishedData.some((item) => item.risks.includes('存在不确定项')));

    const aggregate = runtime.events.find((event) => event.type === 'subagent.aggregate');
    assert.ok(aggregate, '多子代理完成后应产生结果汇总事件');
    const aggregateData = aggregate!.data as {
      count: number;
      summary: string;
      conflicts: string[];
      resolution?: string;
    };
    assert.equal(aggregateData.count, 3);
    assert.equal(aggregateData.resolution, 'manual_review');
    assert.match(aggregateData.summary, /探索完成:任务A/);
    assert.ok(
      aggregateData.conflicts.some((item) => item.includes('src/a.ts')),
      `同一文件出现不同结论应标记冲突，实际: ${aggregateData.conflicts.join(',')}`,
    );
    const conflictHint = mainRequests
      .at(-1)
      ?.messages.find((message) => message.role === 'system' && message.content.includes('[多代理冲突]'));
    assert.ok(conflictHint, '冲突结论应注入主代理提示以核对后再继续');
    assert.match(conflictHint!.content, /src\/a\.ts/);
  });
});
