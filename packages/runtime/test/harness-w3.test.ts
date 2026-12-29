import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MockTurn } from '@loom/gateway';
import type { ModelMessage, ModelProvider, ToolCall } from '@loom/protocol';
import { AgentRuntime, FileCheckpointStore } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-w3-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export const answer = 42;\n', 'utf8');
    await fs.writeFile(path.join(root, 'src', 'other.ts'), 'export const other = 7;\n', 'utf8');
    await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function captureProvider(turns: MockTurn[]): {
  provider: ModelProvider;
  requests: ModelMessage[][];
} {
  let step = 0;
  const requests: ModelMessage[][] = [];
  const provider: ModelProvider = {
    name: 'w3-capture',
    async *infer(req) {
      requests.push(req.messages.map((m) => ({ ...m })));
      const turn = turns[step] ?? { text: '（脚本结束）', stopReason: 'end_turn' as const };
      step++;
      if (turn.thinking) yield { type: 'thinking', delta: turn.thinking };
      if (turn.text) yield { type: 'text', delta: turn.text };
      for (const call of turn.toolCalls ?? []) yield { type: 'tool_use', call };
      const hasCalls = (turn.toolCalls?.length ?? 0) > 0;
      yield {
        type: 'done',
        stopReason: turn.stopReason ?? (hasCalls ? 'tool_use' : 'end_turn'),
        usage: turn.usage ?? { inputTokens: 10, outputTokens: 2 },
      };
    },
  };
  return { provider, requests };
}

test('Verify gate：诊断命令未通过时回灌修复轮，修复后通过并完成', async () => {
  await withRepo(async (root) => {
    await fs.writeFile(
      path.join(root, 'src', 'math.js'),
      'export function add(a, b) {\n  return a - b;\n}\n',
      'utf8',
    );
    const command = `node -e "import('./src/math.js').then((m)=>{if(m.add(1,2)!==3)process.exit(1)})"`;
    const { provider, requests } = captureProvider([
      {
        toolCalls: [
          {
            callId: 'e1',
            tool: 'edit_file',
            input: { path: 'src/math.js', old_string: 'return a - b;', new_string: 'return a * b;' },
          },
        ],
      },
      { text: '已尝试修复。', stopReason: 'end_turn' },
      {
        toolCalls: [
          {
            callId: 'e2',
            tool: 'edit_file',
            input: { path: 'src/math.js', old_string: 'return a * b;', new_string: 'return a + b;' },
          },
        ],
      },
      { text: '已修复。', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 6,
      retrieval: false,
      getAccessMode: () => 'full',
      verifyPolicy: { diagnostics: [command] },
    });
    const result = await runtime.runTask('修复 src/math.js 的 bug');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '已修复。');

    const started = runtime.events.filter((event) => event.type === 'verify.started');
    assert.equal(started.length, 2);
    const results = runtime.events.filter((event) => event.type === 'verify.result');
    assert.equal(results.length, 2);
    const first = results[0]!.data;
    assert.equal(first.ok, false);
    assert.deepEqual(first.sources, ['diagnostics']);
    assert.equal(first.issues[0]?.source, 'diagnostics');
    assert.equal(first.issues[0]?.command, command);
    assert.match(first.issues[0]?.message ?? '', /诊断命令失败（exit=1）/);
    const second = results[1]!.data;
    assert.equal(second.ok, true);
    assert.deepEqual(second.issues, []);

    assert.ok(
      runtime.events.some(
        (event) => event.type === 'task.replan' && event.data.reason === 'verification',
      ),
    );
    const retryRequest = requests[2] ?? [];
    assert.ok(
      retryRequest.some(
        (message) => message.role === 'system' && message.content.includes('[验证未通过]'),
      ),
      '验证失败应以 [验证未通过] 回灌历史',
    );
  });
});

test('Verify gate：requireTodoDone 未完成时回灌，todo 完成后通过', async () => {
  await withRepo(async (root) => {
    const { provider, requests } = captureProvider([
      {
        toolCalls: [
          {
            callId: 't1',
            tool: 'task_todo',
            input: { items: [{ text: '修复问题', status: 'pending' }] },
          },
        ],
      },
      { text: '已经好了', stopReason: 'end_turn' },
      { text: '确认完成', stopReason: 'end_turn' },
      {
        toolCalls: [
          {
            callId: 't2',
            tool: 'task_todo',
            input: { items: [{ text: '修复问题', status: 'done' }] },
          },
        ],
      },
      { text: '已确认完成', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 8,
      retrieval: false,
      verifyPolicy: { requireTodoDone: true, maxRounds: 1, useCritic: false },
    });
    const result = await runtime.runTask('修复问题');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '已确认完成');
    const verifyResults = runtime.events.filter((event) => event.type === 'verify.result');
    assert.equal(verifyResults.length, 2);
    const first = verifyResults[0]!.data as {
      ok: boolean;
      sources: string[];
      issues: Array<{ source: string; message: string }>;
    };
    assert.equal(first.ok, false);
    assert.deepEqual(first.sources, ['todo']);
    assert.equal(first.issues[0]?.source, 'todo');
    assert.match(first.issues[0]?.message ?? '', /计划仍有未完成项/);
    assert.equal((verifyResults[1]!.data as { ok: boolean }).ok, true);

    const replanReasons = runtime.events
      .filter((event) => event.type === 'task.replan')
      .map((event) => event.data.reason);
    assert.ok(replanReasons.includes('pending_todo'));
    assert.ok(replanReasons.includes('verification'));
    assert.ok(
      (requests[3] ?? []).some(
        (message) => message.role === 'system' && message.content.includes('[验证未通过]'),
      ),
    );
  });
});

test('停滞升级：replan 预算耗尽后进入 ask_user 级，再犯则 stalled 并发 task.stalled', async () => {
  await withRepo(async (root) => {
    const turns: MockTurn[] = Array.from({ length: 12 }, (_, index) => ({
      toolCalls: [
        {
          callId: `c-${index}`,
          tool: 'read_file',
          input: { path: 'src/demo.ts' },
        },
      ],
    }));
    const { provider, requests } = captureProvider(turns);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 12,
      maxReplans: 1,
      retrieval: false,
      askUser: async () => '继续',
    });
    const result = await runtime.runTask('一直读同一个文件');
    assert.equal(result.outcome, 'stalled');
    const replanReasons = runtime.events
      .filter((event) => event.type === 'task.replan')
      .map((event) => event.data.reason);
    assert.deepEqual(replanReasons, ['loop', 'ask_user']);
    const stalledEvent = runtime.events.find((event) => event.type === 'task.stalled');
    assert.ok(stalledEvent);
    assert.equal(stalledEvent.data.code, 'loop');
    assert.ok(runtime.events.some((event) => event.type === 'error' && event.data.code === 'TASK_STALLED'));
    assert.ok(
      (requests[3] ?? []).some(
        (message) => message.role === 'system' && message.content.includes('[任务重规划]'),
      ),
    );
    assert.ok(
      (requests[6] ?? []).some(
        (message) => message.role === 'system' && message.content.includes('[任务停滞]'),
      ),
    );
  });
});

test('停滞检测：交替读取不同文件但无新进展，连续 4 轮触发 no_progress', async () => {
  await withRepo(async (root) => {
    const turns: MockTurn[] = Array.from({ length: 10 }, (_, index) => ({
      toolCalls: [
        {
          callId: `r-${index}`,
          tool: 'read_file',
          input: { path: index % 2 === 0 ? 'src/demo.ts' : 'src/other.ts' },
        },
      ],
    }));
    const { provider } = captureProvider(turns);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 10,
      maxReplans: 0,
      retrieval: false,
    });
    const result = await runtime.runTask('读两个文件');
    assert.equal(result.outcome, 'stalled');
    const stalledEvent = runtime.events.find((event) => event.type === 'task.stalled');
    assert.ok(stalledEvent);
    assert.equal(stalledEvent.data.code, 'no_progress');
    assert.ok(runtime.events.some((event) => event.type === 'error' && event.data.code === 'TASK_STALLED'));
  });
});

test('审批绑定：remember 仅在当前 attempt 内复用，下一轮任务需重新审批', async () => {
  await withRepo(async (root) => {
    const command = 'node -p "1+1"';
    const { provider } = captureProvider([
      {
        toolCalls: [
          { callId: 'a1', tool: 'run_command', input: { command } },
          { callId: 'a2', tool: 'run_command', input: { command } },
        ],
      },
      { text: '第一轮完成', stopReason: 'end_turn' },
      { toolCalls: [{ callId: 'b1', tool: 'run_command', input: { command } }] },
      { text: '第二轮完成', stopReason: 'end_turn' },
    ]);
    let approvals = 0;
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      retrieval: false,
      approval: async () => {
        approvals++;
        return { approved: true, remember: true };
      },
    });
    const first = await runtime.runTask('跑两次');
    assert.equal(first.outcome, 'completed');
    assert.equal(approvals, 1, '同一 attempt 内 remember 复用');
    const second = await runtime.runTask('再跑一次');
    assert.equal(second.outcome, 'completed');
    assert.equal(approvals, 2, '新轮次开启新 attempt，旧审批记忆失效');
    assert.equal(runtime.events.filter((event) => event.type === 'approval.request').length, 2);
  });
});

test('审批绑定：resumeTask 不恢复旧审批记忆，需重新审批', async () => {
  await withRepo(async (root) => {
    const command = 'node -p "1+1"';
    let approvals = 0;
    let phase: 'first' | 'resume' = 'first';
    let step = 0;
    const provider: ModelProvider = {
      name: 'resume-provider',
      async *infer() {
        if (phase === 'first') {
          if (step++ === 0) {
            yield {
              type: 'tool_use',
              call: { callId: 'c1', tool: 'run_command', input: { command } },
            };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
            return;
          }
          throw new Error('interrupted');
        }
        if (step++ === 0) {
          yield {
            type: 'tool_use',
            call: { callId: 'c2', tool: 'run_command', input: { command } },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      retrieval: false,
      checkpointStore: new FileCheckpointStore(path.join(root, '.loom', 'checkpoints')),
      approval: async () => {
        approvals++;
        return { approved: true, remember: true };
      },
    });
    const first = await runtime.runTask('执行命令');
    assert.equal(first.outcome, 'error');
    assert.equal(approvals, 1);
    assert.ok(runtime.hasResumableSession());

    phase = 'resume';
    step = 0;
    const resumed = await runtime.resumeTask();
    assert.equal(resumed.outcome, 'completed');
    assert.equal(approvals, 2, '恢复任务开启新 attempt，不复用旧审批记忆');
  });
});
