import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashNormalized } from '@loom/patch';
import type { ModelMessage } from '@loom/protocol';
import { MockModelProvider } from '@loom/gateway';
import { AgentRuntime } from '../src/index.ts';
import { FileCheckpointStore } from '../src/infrastructure/checkpoint-store.ts';
import type { SessionCheckpoint } from '../src/domain/checkpoint.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ckpt-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export function answer() {\n  return 42;\n}\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function baseCheckpoint(sessionId: string, partial: Partial<SessionCheckpoint>): SessionCheckpoint {
  return {
    version: 1,
    sessionId,
    updatedAt: Date.now(),
    messages: [],
    todo: [],
    openCalls: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    eventSeq: 0,
    status: 'running',
    ...partial,
  };
}

test('FileCheckpointStore：保存/读取/删除、损坏文件降级为无检查点', async () => {
  await withRepo(async (root) => {
    const dir = path.join(root, '.loom', 'checkpoints');
    const store = new FileCheckpointStore(dir);
    assert.equal(store.load('bad/slug'), undefined);
    const cp = baseCheckpoint('s1', { todo: [{ id: 't1', text: '做', status: 'pending' }] });
    store.save(cp);
    assert.deepEqual(store.load('s1'), cp);
    store.remove('s1');
    assert.equal(store.load('s1'), undefined);

    await fs.writeFile(path.join(dir, 's2.json'), '{not-json', 'utf8');
    const originalError = console.error;
    const logs: unknown[][] = [];
    console.error = (...args: unknown[]) => logs.push(args);
    try {
      assert.equal(store.load('s2'), undefined);
    } finally {
      console.error = originalError;
    }
    assert.equal(logs.length, 1);
    // 非安全字符的 sessionId 使用哈希文件名，仍可正常存取。
    store.save(baseCheckpoint('bad/slug', {}));
    assert.equal(store.load('bad/slug')?.sessionId, 'bad/slug');
  });
});

test('中断后通过 checkpoint 恢复并继续推理，完成后清理检查点', async () => {
  await withRepo(async (root) => {
    const checkpointDir = path.join(root, '.loom', 'checkpoints');
    const controller = new AbortController();
    const runtime1 = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-resume',
      checkpointDir,
      provider: new MockModelProvider([
        { toolCalls: [{ callId: 'c1', tool: 'run_command', input: { command: 'node -p "1+1"' } }] },
        { text: '不应到达' },
      ]),
      approval: async () => {
        controller.abort();
        return true;
      },
    });
    const first = await runtime1.runTask('运行并中断', { signal: controller.signal });
    assert.equal(first.outcome, 'aborted');
    assert.equal(runtime1.hasResumableSession(), true);

    let seenMessages: ModelMessage[] = [];
    const runtime2 = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-resume',
      checkpointDir,
      provider: new MockModelProvider((req) => {
        seenMessages = req.messages;
        return { text: '恢复完成', stopReason: 'end_turn' };
      }),
    });
    assert.equal(runtime2.hasResumableSession(), true);
    const resumed = await runtime2.resumeTask();
    assert.equal(resumed.outcome, 'completed');
    assert.equal(resumed.text, '恢复完成');
    assert.ok(seenMessages.some((m) => m.role === 'tool' && m.content.includes('<untrusted')));
    assert.equal(runtime2.hasResumableSession(), false);

    const noCheckpoint = await runtime2.resumeTask();
    assert.equal(noCheckpoint.outcome, 'error');
    assert.ok(runtime2.events.some((e) => e.type === 'error' && e.data.code === 'NO_CHECKPOINT'));
  });
});

test('恢复对账：只读 openCall 自动重跑，结果回灌模型', async () => {
  await withRepo(async (root) => {
    const store = new FileCheckpointStore(path.join(root, '.loom', 'checkpoints'));
    const call = { callId: 'c1', tool: 'read_file', input: { path: 'src/demo.ts' } };
    store.save(
      baseCheckpoint('s-read', {
        messages: [
          { role: 'user', content: '读文件' },
          { role: 'assistant', content: '', toolCalls: [call] },
        ],
        openCalls: [call],
      }),
    );
    let seen: ModelMessage[] = [];
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-read',
      checkpointStore: store,
      provider: new MockModelProvider((req) => {
        seen = req.messages;
        return { text: '收到文件内容', stopReason: 'end_turn' };
      }),
    });
    const result = await runtime.resumeTask();
    assert.equal(result.outcome, 'completed');
    assert.ok(seen.some((m) => m.role === 'tool' && m.content.includes('export function answer')));
    assert.ok(runtime.events.some((e) => e.type === 'tool.result' && e.data.ok));
  });
});

test('恢复对账：未生效的 edit_file 重跑；已变化文件标记未知且不覆盖', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    const store = new FileCheckpointStore(path.join(root, '.loom', 'checkpoints'));
    const originalText = await fs.readFile(demoFile, 'utf8');
    const beforeHashes = { 'src/demo.ts': hashNormalized(originalText) };
    const editCall = {
      callId: 'e1',
      tool: 'edit_file',
      input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return 43;' },
    };
    // 场景 1：文件哈希未变化 → 判定未生效并重跑。
    store.save(
      baseCheckpoint('s-edit-pending', {
        messages: [
          { role: 'user', content: '改一下' },
          { role: 'assistant', content: '', toolCalls: [editCall] },
        ],
        openCalls: [{ ...editCall, beforeHashes: { 'src/demo.ts': beforeHashes['src/demo.ts']! } }],
      }),
    );
    const pendingRuntime = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-edit-pending',
      checkpointStore: store,
      provider: new MockModelProvider([{ text: '已重跑', stopReason: 'end_turn' }]),
    });
    const pendingResult = await pendingRuntime.resumeTask();
    assert.equal(pendingResult.outcome, 'completed');
    assert.match(await fs.readFile(demoFile, 'utf8'), /return 43;/);
    assert.ok(pendingRuntime.events.some((e) => e.type === 'edit.proposed'));

    // 场景 2：文件哈希已变化 → 状态未知，不自动重试、不覆盖。
    await fs.writeFile(demoFile, 'export function answer() {\n  return 99;\n}\n', 'utf8');
    store.save(
      baseCheckpoint('s-edit-changed', {
        messages: [
          { role: 'user', content: '改一下' },
          { role: 'assistant', content: '', toolCalls: [editCall] },
        ],
        openCalls: [{ ...editCall, beforeHashes: { 'src/demo.ts': beforeHashes['src/demo.ts']! } }],
      }),
    );
    let seen: ModelMessage[] = [];
    const changedRuntime = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-edit-changed',
      checkpointStore: store,
      provider: new MockModelProvider((req) => {
        seen = req.messages;
        return { text: '需要核验', stopReason: 'end_turn' };
      }),
    });
    const changedResult = await changedRuntime.resumeTask();
    assert.equal(changedResult.outcome, 'completed');
    assert.match(await fs.readFile(demoFile, 'utf8'), /return 99;/);
    assert.ok(seen.some((m) => m.role === 'tool' && m.content.includes('状态未知')));
  });
});

test('恢复对账：run_command 结果未知不自动重试', async () => {
  await withRepo(async (root) => {
    const marker = path.join(root, 'should-not-exist.txt');
    const runCall = {
      callId: 'r1',
      tool: 'run_command',
      input: { command: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"` },
    };
    const store = new FileCheckpointStore(path.join(root, '.loom', 'checkpoints'));
    store.save(
      baseCheckpoint('s-run', {
        messages: [
          { role: 'user', content: '跑命令' },
          { role: 'assistant', content: '', toolCalls: [runCall] },
        ],
        openCalls: [runCall],
      }),
    );
    let seen: ModelMessage[] = [];
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      sessionId: 's-run',
      checkpointStore: store,
      provider: new MockModelProvider((req) => {
        seen = req.messages;
        return { text: '请核验', stopReason: 'end_turn' };
      }),
    });
    const result = await runtime.resumeTask();
    assert.equal(result.outcome, 'completed');
    assert.ok(seen.some((m) => m.role === 'tool' && m.content.includes('结果未知')));
    await assert.rejects(() => fs.stat(marker), /ENOENT/);
  });
});

test('审批记忆：remember 允许/拒绝在同一会话内复用，不重复弹审批', async () => {
  await withRepo(async (root) => {
    const command = 'node -p "1+1"';
    const provider = new MockModelProvider([
      {
        toolCalls: [
          { callId: 'a1', tool: 'run_command', input: { command } },
          { callId: 'a2', tool: 'run_command', input: { command } },
        ],
      },
      { text: '两次都执行了', stopReason: 'end_turn' },
    ]);
    let approvals = 0;
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      approval: async () => {
        approvals++;
        return { approved: true, remember: true };
      },
    });
    const result = await runtime.runTask('跑两次');
    assert.equal(result.outcome, 'completed');
    assert.equal(approvals, 1);
    assert.equal(runtime.events.filter((e) => e.type === 'approval.request').length, 1);
    assert.equal(runtime.events.filter((e) => e.type === 'tool.result' && e.data.ok).length, 2);

    const denyRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([
        {
          toolCalls: [
            { callId: 'd1', tool: 'run_command', input: { command } },
            { callId: 'd2', tool: 'run_command', input: { command } },
          ],
        },
        { text: '都拒绝了', stopReason: 'end_turn' },
      ]),
      approval: async () => ({ approved: false, remember: true }),
    });
    await denyRuntime.runTask('再跑两次');
    assert.equal(denyRuntime.events.filter((e) => e.type === 'approval.request').length, 1);
    const denied = denyRuntime.events.filter((e) => e.type === 'tool.result' && !e.data.ok);
    assert.equal(denied.length, 2);
    assert.ok(denied.some((e) => e.type === 'tool.result' && e.data.summary.includes('已记住')));
  });
});
