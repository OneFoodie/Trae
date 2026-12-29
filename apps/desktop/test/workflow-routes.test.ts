import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';
import { parseWorkflowControlBody } from '../server/interfaces/http/routes/workflow-routes.ts';

function subagentProvider(onInfer?: (req: ModelRequest) => Promise<void> | void): ModelProvider {
  let count = 0;
  return {
    name: 'workflow-routes-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      await onInfer?.(req);
      const isSubagent = (req.messages[0]?.content ?? '').includes('子代理');
      if (isSubagent) {
        count++;
        const text = JSON.stringify({
          summary: `子代理第${count}次完成`,
          findings: [],
          risks: [],
        });
        yield { type: 'text', delta: text };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2 } };
        return;
      }
      yield { type: 'text', delta: '主代理完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2 } };
    },
  };
}

async function withServer(
  provider: ModelProvider,
  fn: (handle: { url: string; close: () => Promise<void> }, root: string) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-workflow-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export const v = 1;\n', 'utf8');
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    provider,
    indexDir: path.join(root, '.index'),
    checkpointDir: path.join(root, '.checkpoints'),
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
    workspaceHistoryPath: path.join(root, '.workspaces.json'),
  });
  try {
    await fn(handle, root);
  } finally {
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('工作流 HTTP 控制体解析：校验必填字段、动作与文件策略', () => {
  const ok = parseWorkflowControlBody({
    run_id: 'wf-1',
    action: 'rewind',
    to_node: 'a',
    rerun_target: false,
    auto_resume: false,
    files: 'snapshot',
    snapshot_seq: 3,
    overrides: { x: 2 },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.input, {
      runId: 'wf-1',
      action: 'rewind',
      toNode: 'a',
      rerunTarget: false,
      autoResume: false,
      files: 'snapshot',
      snapshotSeq: 3,
      overrides: { x: 2 },
    });
  }
  assert.equal(parseWorkflowControlBody({ action: 'pause' }).ok, false);
  assert.equal(parseWorkflowControlBody({ runId: 'wf-1', action: 'nope' }).ok, false);
  assert.equal(parseWorkflowControlBody({ runId: 'wf-1', action: 'rewind', files: 'x' }).ok, false);
  assert.equal(parseWorkflowControlBody({ runId: 'wf-1', action: 'fork', overrides: [] }).ok, false);
});

test('UI 桥接服务：工作流运行/查询/控制接口与 SSE 事件落库', async () => {
  await withServer(subagentProvider(), async (handle) => {
    const post = async (url: string, body: unknown): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    const get = async (url: string): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`);
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };

    const missingDef = await post('/api/workflows/run', { inputs: {} });
    assert.equal(missingDef.status, 400);
    const invalidDef = await post('/api/workflows/run', {
      wait: true,
      definition: { id: 'bad', nodes: [] },
    });
    assert.equal(invalidDef.status, 200);
    assert.equal(invalidDef.data.ok, false);
    assert.match(String(invalidDef.data.summary ?? ''), /工作流定义无效/);
    assert.match(String(invalidDef.data.error ?? ''), /至少需要一个节点/);

    const ran = await post('/api/workflows/run', {
      wait: true,
      runId: 'wf-ui-1',
      inputs: { topic: '演示' },
      definition: {
        id: 'ui-flow',
        nodes: [{ id: 'work', type: 'agent', task: '处理 {{inputs.topic}}' }],
      },
    });
    assert.equal(ran.status, 200);
    assert.equal(ran.data.ok, true);
    assert.equal(ran.data.runId, 'wf-ui-1');
    assert.equal(ran.data.status, 'succeeded');
    assert.match(String(ran.data.output ?? ''), /子代理第1次完成/);

    const listed = await get('/api/workflows');
    assert.equal(listed.status, 200);
    const runs = listed.data.runs as Array<{ runId: string; status: string }>;
    assert.ok(runs.some((run) => run.runId === 'wf-ui-1' && run.status === 'succeeded'));

    const statusRes = await get('/api/workflows/status?runId=wf-ui-1');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.run.status, 'succeeded');
    assert.equal(statusRes.data.run.nodes.work.status, 'succeeded');
    const pathRes = await get('/api/workflows/wf-ui-1');
    assert.equal(pathRes.status, 200);
    assert.equal(pathRes.data.run.runId, 'wf-ui-1');
    const missingRun = await get('/api/workflows/status?runId=missing-run');
    assert.equal(missingRun.status, 404);

    const badControl = await post('/api/workflows/control', { runId: 'wf-ui-1' });
    assert.equal(badControl.status, 400);
    const unknownControl = await post('/api/workflows/control', {
      runId: 'missing-run',
      action: 'resume',
    });
    assert.equal(unknownControl.status, 404);

    const rewind = await post('/api/workflows/control', {
      runId: 'wf-ui-1',
      action: 'rewind',
      toNode: 'work',
      files: 'none',
      autoResume: true,
    });
    assert.equal(rewind.status, 200);
    assert.equal(rewind.data.ok, true);
    assert.equal(rewind.data.status, 'succeeded');
    assert.match(String(rewind.data.output ?? ''), /子代理第2次完成/);

    const state = await get('/api/state');
    assert.equal(state.status, 200);
    const eventTypes = (state.data.events as Array<{ type: string; data: Record<string, unknown> }>).map(
      (event) => event.type,
    );
    assert.ok(eventTypes.includes('workflow.started'));
    assert.ok(eventTypes.includes('workflow.node'));
    assert.ok(eventTypes.includes('workflow.control'));
    assert.ok(eventTypes.includes('workflow.finished'));
    const controlEvent = (
      state.data.events as Array<{ type: string; data: Record<string, unknown> }>
    ).find((event) => event.type === 'workflow.control');
    assert.equal(controlEvent?.data.action, 'rewind');
    assert.equal(controlEvent?.data.ok, true);
  });
});

test('UI 桥接服务：工作流非阻塞启动后可查询状态并取消', async () => {
  const gate: { resolve?: () => void; promise: Promise<void> } = {
    promise: Promise.resolve(),
  };
  let release!: () => void;
  gate.promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = subagentProvider(async (req) => {
    if ((req.messages[0]?.content ?? '').includes('子代理')) {
      await gate.promise;
    }
  });
  await withServer(provider, async (handle) => {
    const post = async (url: string, body: unknown): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    const started = await post('/api/workflows/run', {
      runId: 'wf-ui-async',
      definition: {
        id: 'async-flow',
        nodes: [{ id: 'work', type: 'agent', task: '长时间任务' }],
      },
    });
    assert.equal(started.status, 202);
    assert.equal(started.data.runId, 'wf-ui-async');
    assert.equal(started.data.status, 'running');

    let observedRunning = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      const res = await fetch(`${handle.url}/api/workflows/status?runId=wf-ui-async`);
      const body = (await res.json()) as { run?: { nodes?: Record<string, { status: string }> } };
      if (body.run?.nodes?.work?.status === 'running') {
        observedRunning = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(observedRunning, true, '应能观察到节点处于 running 状态');

    const cancel = await post('/api/workflows/control', {
      runId: 'wf-ui-async',
      action: 'cancel',
      reason: '测试取消',
    });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.data.ok, true);
    assert.equal(cancel.data.status, 'cancelled');
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const res = await fetch(`${handle.url}/api/workflows/status?runId=wf-ui-async`);
    const body = (await res.json()) as { run?: { status: string; nodes: Record<string, { status: string }> } };
    assert.equal(body.run?.status, 'cancelled');
    assert.equal(body.run?.nodes.work?.status, 'skipped');
  });
});
