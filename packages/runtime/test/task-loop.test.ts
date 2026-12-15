import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelProvider } from '@loom/gateway';
import { AgentRuntime } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-loop-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export const answer = 42;\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('Task Loop：连续重复同工具同参同结果 -> 重规划一次 -> 再犯则 stalled', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider((_req, step) => ({
      toolCalls: [{ callId: `c-${step}`, tool: 'read_file', input: { path: 'src/demo.ts' } }],
    }));
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxReplans: 1, maxSteps: 20 });
    const result = await runtime.runTask('一直读同一个文件');
    assert.equal(result.outcome, 'stalled');
    const replans = runtime.events.filter((e) => e.type === 'task.replan');
    assert.equal(replans.length, 1);
    assert.equal(replans[0]?.type === 'task.replan' ? replans[0].data.reason : '', 'loop');
    assert.ok(runtime.events.some((e) => e.type === 'error' && e.data.code === 'TASK_STALLED'));
  });
});

test('Task Loop：同一失败连续 3 次触发 error_wall 重规划', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider((_req, step) => ({
      toolCalls: [{ callId: `e-${step}`, tool: 'read_file', input: { path: 'src/missing.ts' } }],
    }));
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxReplans: 1, maxSteps: 20 });
    const result = await runtime.runTask('读不存在的文件');
    assert.equal(result.outcome, 'stalled');
    const replan = runtime.events.find((e) => e.type === 'task.replan');
    assert.equal(replan?.type === 'task.replan' ? replan.data.reason : '', 'error_wall');
  });
});

test('Task Loop：end_turn 时仍有未完成 todo -> 注入验收提醒并继续', async () => {
  await withRepo(async (root) => {
    let reminderSeen = false;
    const provider = new MockModelProvider((req, step) => {
      if (step === 0) {
        return {
          toolCalls: [
            {
              callId: 't1',
              tool: 'task_todo',
              input: { items: [{ text: '修复问题', status: 'pending' }] },
            },
          ],
        };
      }
      if (step === 1) return { text: '已经好了', stopReason: 'end_turn' };
      reminderSeen = req.messages.some((m) => m.content.includes('[任务验收]'));
      return { text: '已确认完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('修复问题');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '已确认完成');
    assert.equal(reminderSeen, true);
    const replan = runtime.events.find((e) => e.type === 'task.replan');
    assert.equal(replan?.type === 'task.replan' ? replan.data.reason : '', 'pending_todo');
  });
});
