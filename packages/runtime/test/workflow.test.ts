import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PatchEngine } from '@loom/patch';
import { WorkspaceFS } from '@loom/sandbox';
import {
  normalizeWorkflowDefinition,
  WorkflowControlService,
  WorkflowExpressionError,
  WorkflowScheduler,
  WorkflowStore,
  evaluateWorkflowCondition,
  evaluateWorkflowExpression,
  renderWorkflowTemplate,
  type WorkflowEvent,
  type WorkflowSchedulerDeps,
} from '../src/index.ts';
import type { WorkflowAgentRequest, WorkflowAgentResult, WorkflowNodeExecutor } from '../src/application/workflow/workflow-node-runner.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
    await delay(4);
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-w4-'));
  try {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeExecutor(
  handler: (req: WorkflowAgentRequest) => Promise<WorkflowAgentResult> | WorkflowAgentResult,
): { executor: WorkflowNodeExecutor; calls: WorkflowAgentRequest[] } {
  const calls: WorkflowAgentRequest[] = [];
  const executor: WorkflowNodeExecutor = {
    async execute(req) {
      calls.push(req);
      return handler(req);
    },
  };
  return { executor, calls };
}

function schedulerFor(
  definitionRaw: unknown,
  executor: WorkflowNodeExecutor,
  extra: Partial<WorkflowSchedulerDeps> = {},
): WorkflowScheduler {
  const definition = normalizeWorkflowDefinition(definitionRaw);
  return new WorkflowScheduler({ definition, executor, ...extra });
}

test('表达式与模板：白名单求值、禁用未知标识符与原型访问、模板渲染', () => {
  const scope = {
    inputs: { count: 3, name: 'loom' },
    nodes: { a: { status: 'succeeded', output: 'ok' } },
    item: 'x',
    index: 1,
  };
  assert.equal(evaluateWorkflowExpression('inputs.count + 2', scope), 5);
  assert.equal(evaluateWorkflowExpression("nodes.a.output == 'ok' && inputs.count >= 3", scope), true);
  assert.equal(evaluateWorkflowCondition("nodes.a.status === 'failed'", scope), false);
  assert.equal(evaluateWorkflowExpression('{{ inputs.count * 2 }}', scope), 6);
  assert.equal(renderWorkflowTemplate('处理 {{item}} 第{{index + 1}}步 {{inputs.name}}', scope), '处理 x 第2步 loom');
  assert.throws(() => evaluateWorkflowExpression('process.exit()', scope), WorkflowExpressionError);
  assert.equal(evaluateWorkflowExpression('inputs.__proto__', scope), undefined);
  assert.equal(evaluateWorkflowExpression('inputs.constructor', scope), undefined);
});

test('工作流定义校验：重复节点、未引用边、环与缺字段均拒绝', () => {
  assert.throws(
    () => normalizeWorkflowDefinition({ id: 'w', nodes: [{ id: 'a', type: 'agent', task: 'x' }, { id: 'a', type: 'agent', task: 'y' }] }),
    /重复/,
  );
  assert.throws(
    () => normalizeWorkflowDefinition({ id: 'w', nodes: [{ id: 'a', type: 'agent', task: 'x' }], edges: [{ from: 'a', to: 'missing' }] }),
    /不存在的节点/,
  );
  assert.throws(
    () =>
      normalizeWorkflowDefinition({
        id: 'w',
        nodes: [
          { id: 'a', type: 'agent', task: 'x' },
          { id: 'b', type: 'agent', task: 'y' },
        ],
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      }),
    /存在环/,
  );
  assert.throws(() => normalizeWorkflowDefinition({ id: 'w', nodes: [{ id: 'a', type: 'agent' }] }), /缺少 task/);
  assert.throws(() => normalizeWorkflowDefinition({ id: 'w', nodes: [{ id: 'a', type: 'map', items: 'inputs.x' }] }), /缺少 itemTask/);
  assert.throws(
    () => normalizeWorkflowDefinition({ id: 'w', nodes: [{ id: 'a', type: 'agent', task: 'x', onFailure: { rollbackTo: 'nope' } }] }),
    /rollbackTo/,
  );
});

test('串行执行：按拓扑顺序推进并产出节点输出', async () => {
  const { executor, calls } = fakeExecutor(async (req) => {
    await delay(5);
    return { ok: true, output: `${req.nodeId}-out` };
  });
  const scheduler = schedulerFor(
    {
      id: 'serial',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'c', type: 'agent', task: 'C' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.deepEqual(
    calls.map((call) => call.nodeId),
    ['a', 'b', 'c'],
  );
  assert.equal(summary.output, '[c] c-out');
  assert.deepEqual(
    Object.values(summary.nodes).map((node) => node.status),
    ['succeeded', 'succeeded', 'succeeded'],
  );
});

test('并行执行：独立节点受 limits.maxParallel 并发上限约束', async () => {
  let active = 0;
  let maxActive = 0;
  const { executor, calls } = fakeExecutor(async (req) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await delay(15);
    active--;
    return { ok: true, output: req.nodeId };
  });
  const scheduler = schedulerFor(
    {
      id: 'parallel',
      limits: { maxParallel: 2 },
      nodes: ['a', 'b', 'c', 'd'].map((id) => ({ id, type: 'agent', task: id })),
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.equal(calls.length, 4);
  assert.equal(maxActive, 2);
});

test('条件分支：命中分支执行，未命中分支及其下游标记 skipped', async () => {
  const { executor, calls } = fakeExecutor((req) => {
    if (req.nodeId === 'start') return { ok: true, output: 'left' };
    return { ok: true, output: `${req.nodeId}-out` };
  });
  const scheduler = schedulerFor(
    {
      id: 'branch',
      inputs: { route: 'left' },
      nodes: [
        { id: 'start', type: 'agent', task: '开始' },
        { id: 'split', type: 'branch' },
        { id: 'left', type: 'agent', task: '左' },
        { id: 'right', type: 'agent', task: '右' },
        { id: 'end', type: 'agent', task: '结束' },
      ],
      edges: [
        { from: 'start', to: 'split' },
        { from: 'split', to: 'left', when: "inputs.route == 'left'" },
        { from: 'split', to: 'right', when: "inputs.route == 'right'" },
        { from: 'left', to: 'end' },
        { from: 'right', to: 'end' },
      ],
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.deepEqual(
    calls.map((call) => call.nodeId),
    ['start', 'left', 'end'],
  );
  assert.equal(summary.nodes.left?.status, 'succeeded');
  assert.equal(summary.nodes.right?.status, 'skipped');
  assert.equal(summary.nodes.end?.status, 'succeeded');
  // 分支未命中的出边不触发 right，但汇合节点在另一路成功后仍可执行。
  assert.equal(summary.output, '[end] end-out');
});

test('汇聚节点：join all 汇总全部上游输出，join any 单路成功即可继续', async () => {
  const { executor: execAll } = fakeExecutor((req) => ({ ok: true, output: `${req.nodeId.toUpperCase()}` }));
  const allScheduler = schedulerFor(
    {
      id: 'join-all',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'join', type: 'merge', join: 'all' },
      ],
      edges: [
        { from: 'a', to: 'join' },
        { from: 'b', to: 'join' },
      ],
    },
    execAll,
  );
  const allSummary = await allScheduler.run();
  assert.equal(allSummary.status, 'succeeded');
  assert.match(allSummary.nodes.join?.output ?? '', /\[a\] A/);
  assert.match(allSummary.nodes.join?.output ?? '', /\[b\] B/);

  const { executor: execAny } = fakeExecutor((req) =>
    req.nodeId === 'a'
      ? { ok: false, error: 'a 失败' }
      : { ok: true, output: 'B-OK' },
  );
  const anyScheduler = schedulerFor(
    {
      id: 'join-any',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'join', type: 'merge', join: 'any' },
      ],
      edges: [
        { from: 'a', to: 'join' },
        { from: 'b', to: 'join' },
      ],
    },
    execAny,
  );
  const anySummary = await anyScheduler.run();
  assert.equal(anySummary.status, 'failed');
  assert.equal(anySummary.nodes.a?.status, 'failed');
  assert.equal(anySummary.nodes.join?.status, 'succeeded');
  assert.equal(anySummary.nodes.join?.output, 'B-OK');

  const { executor: execBlocked } = fakeExecutor((req) =>
    req.nodeId === 'a' ? { ok: false, error: 'a 失败' } : { ok: true, output: 'B' },
  );
  const blockedScheduler = schedulerFor(
    {
      id: 'join-all-failed',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'join', type: 'merge', join: 'all' },
      ],
      edges: [
        { from: 'a', to: 'join' },
        { from: 'b', to: 'join' },
      ],
    },
    execBlocked,
  );
  const blockedSummary = await blockedScheduler.run();
  assert.equal(blockedSummary.status, 'failed');
  assert.equal(blockedSummary.nodes.join?.status, 'skipped');
});

test('预算限制：token 超限终止运行且不再启动后续节点；maxNodes 限制执行次数', async () => {
  const { executor, calls } = fakeExecutor((req) => ({
    ok: true,
    output: req.nodeId,
    usage: { inputTokens: 10, outputTokens: 50 },
  }));
  const tokenScheduler = schedulerFor(
    {
      id: 'token-budget',
      limits: { maxTokens: 100 },
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'c', type: 'agent', task: 'C' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    },
    executor,
  );
  const tokenSummary = await tokenScheduler.run();
  assert.equal(tokenSummary.status, 'failed');
  assert.match(tokenSummary.error ?? '', /token 预算超限/);
  assert.deepEqual(
    calls.map((call) => call.nodeId),
    ['a', 'b'],
  );
  assert.equal(tokenSummary.nodes.c?.status, 'pending');

  const { executor: execNodes, calls: nodeCalls } = fakeExecutor((req) => ({ ok: true, output: req.nodeId }));
  const nodeScheduler = schedulerFor(
    {
      id: 'node-budget',
      limits: { maxNodes: 2 },
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'c', type: 'agent', task: 'C' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    },
    execNodes,
  );
  const nodeSummary = await nodeScheduler.run();
  assert.equal(nodeSummary.status, 'failed');
  assert.match(nodeSummary.error ?? '', /节点执行次数超出预算/);
  assert.deepEqual(
    nodeCalls.map((call) => call.nodeId),
    ['a', 'b'],
  );
});

test('map 节点：按数组展开、并发受限并汇总项级状态；join any 容忍部分失败', async () => {
  let active = 0;
  let maxActive = 0;
  const { executor } = fakeExecutor(async (req) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await delay(10);
    active--;
    return { ok: true, output: req.task, usage: { inputTokens: 1, outputTokens: 2 }, steps: 1 };
  });
  const scheduler = schedulerFor(
    {
      id: 'map-all',
      inputs: { files: ['x', 'y', 'z'] },
      nodes: [
        {
          id: 'fan',
          type: 'map',
          items: '{{ inputs.files }}',
          itemTask: '处理 {{item}} 序号{{index}}',
          concurrency: 2,
        },
      ],
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.equal(maxActive, 2);
  const node = summary.nodes.fan!;
  assert.equal(node.status, 'succeeded');
  assert.equal(node.items?.length, 3);
  assert.ok(node.items?.every((item) => item.status === 'succeeded'));
  assert.deepEqual(JSON.parse(node.output ?? '[]'), [
    '处理 x 序号0',
    '处理 y 序号1',
    '处理 z 序号2',
  ]);
  assert.deepEqual(summary.usage, { inputTokens: 3, outputTokens: 6 });

  const { executor: partialExec, calls: partialCalls } = fakeExecutor((req) =>
    req.item === 'bad' ? { ok: false, error: '坏项' } : { ok: true, output: String(req.item) },
  );
  const anyScheduler = schedulerFor(
    {
      id: 'map-any',
      inputs: { files: ['ok', 'bad'] },
      nodes: [
        {
          id: 'fan',
          type: 'map',
          join: 'any',
          items: '{{ inputs.files }}',
          itemTask: '{{item}}',
        },
      ],
    },
    partialExec,
  );
  const anySummary = await anyScheduler.run();
  assert.equal(anySummary.status, 'succeeded');
  assert.equal(anySummary.nodes.fan?.status, 'succeeded');
  assert.deepEqual(JSON.parse(anySummary.nodes.fan?.output ?? '[]'), ['ok']);
  assert.equal(anySummary.nodes.fan?.items?.find((item) => item.index === 1)?.status, 'failed');
  assert.ok(partialCalls.every((call) => call.tag.includes(':fan:')));
});

test('workflow-call：嵌套工作流透传输入并回传结论，深度受限', async () => {
  const { executor, calls } = fakeExecutor((req) => ({ ok: true, output: req.task }));
  const events: Array<{ runId: string; type: string }> = [];
  const scheduler = schedulerFor(
    {
      id: 'parent',
      inputs: { subject: '日报' },
      nodes: [
        {
          id: 'child-call',
          type: 'workflow-call',
          inputs: { topic: '{{ inputs.subject }}' },
          workflow: {
            id: 'child',
            nodes: [{ id: 'child-agent', type: 'agent', task: '生成 {{inputs.topic}}' }],
          },
        },
      ],
    },
    executor,
    {
      runId: 'parent-1',
      emit: (event, state) => events.push({ runId: state.runId, type: event.type }),
    },
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.task, '生成 日报');
  assert.match(summary.nodes['child-call']?.output ?? '', /生成 日报/);
  assert.ok(events.some((event) => event.runId === 'parent-1.n-child-call-a1'));
  assert.ok(events.some((event) => event.runId === 'parent-1' && event.type === 'run.finished'));

  const deepScheduler = schedulerFor(
    {
      id: 'deep',
      limits: { maxDepth: 1 },
      nodes: [
        {
          id: 'call',
          type: 'workflow-call',
          workflow: {
            id: 'child',
            nodes: [
              {
                id: 'inner',
                type: 'workflow-call',
                workflow: { id: 'grand', nodes: [{ id: 'g', type: 'agent', task: 'G' }] },
              },
            ],
          },
        },
      ],
    },
    fakeExecutor((req) => ({ ok: true, output: req.task })).executor,
  );
  const deepSummary = await deepScheduler.run();
  assert.equal(deepSummary.status, 'failed');
  assert.match(deepSummary.nodes.call?.error ?? '', /深度超出上限/);
});

test('自动回滚：失败节点按 onFailure 回滚重跑直到上限，反馈注入重跑任务', async () => {
  const { executor, calls } = fakeExecutor((req) => ({ ok: false, error: `boom-${req.nodeId}` }));
  const scheduler = schedulerFor(
    {
      id: 'rollback-loop',
      nodes: [
        {
          id: 'a',
          type: 'agent',
          task: '任务A {{feedback}}',
          onFailure: { rollbackTo: 'a', maxRollbacks: 2, feedback: '上次失败：{{failure.error}}（第{{rollbacks}}次）' },
        },
      ],
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'failed');
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.feedback, undefined);
  assert.match(calls[1]!.feedback ?? '', /boom-a.*第1次/);
  assert.match(calls[2]!.feedback ?? '', /boom-a.*第2次/);
  assert.equal(summary.rollbacks, 2);
  assert.equal(scheduler.getState().rollbacks, 2);
});

test('自动回滚恢复：上游节点失败触发回滚到祖先节点并重跑整条链路', async () => {
  let bCalls = 0;
  const { executor, calls } = fakeExecutor((req) => {
    if (req.nodeId === 'b') {
      bCalls++;
      return bCalls === 1 ? { ok: false, error: 'b 首次失败' } : { ok: true, output: 'B-OK' };
    }
    return { ok: true, output: 'A-OK' };
  });
  const scheduler = schedulerFor(
    {
      id: 'rollback-recover',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B', onFailure: { rollbackTo: 'a', maxRollbacks: 1, feedback: '修复后重试' } },
      ],
      edges: [{ from: 'a', to: 'b' }],
    },
    executor,
  );
  const summary = await scheduler.run();
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.rollbacks, 1);
  assert.deepEqual(
    calls.map((call) => call.nodeId),
    ['a', 'b', 'a', 'b'],
  );
  assert.equal(calls[2]!.feedback, '修复后重试');
  assert.match(calls[3]!.feedback ?? '', /修复后重试/);
  assert.equal(summary.nodes.a?.attempts, 1);
  assert.equal(summary.nodes.b?.attempts, 1);
});

test('rewind 仅失效目标及后代，兄弟节点结果与尝试次数保持不变', async () => {
  const counts = new Map<string, number>();
  const { executor, calls } = fakeExecutor((req) => {
    const next = (counts.get(req.nodeId) ?? 0) + 1;
    counts.set(req.nodeId, next);
    return { ok: true, output: `${req.nodeId}#${next}` };
  });
  const scheduler = schedulerFor(
    {
      id: 'rewind-graph',
      nodes: [
        { id: 'root', type: 'branch' },
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'a1', type: 'agent', task: 'A1' },
        { id: 'b', type: 'agent', task: 'B' },
      ],
      edges: [
        { from: 'root', to: 'a' },
        { from: 'a', to: 'a1' },
        { from: 'root', to: 'b' },
      ],
    },
    executor,
  );
  const first = await scheduler.run();
  assert.equal(first.status, 'succeeded');
  assert.equal(first.nodes.b?.output, 'b#1');
  assert.equal(first.nodes.a?.output, 'a#1');
  assert.equal(first.nodes.a1?.output, 'a1#1');

  const control = new WorkflowControlService({ scheduler });
  const rewind = await control.handle({
    type: 'rewind',
    toNode: 'a',
    files: 'none',
    autoResume: true,
  });
  assert.equal(rewind.ok, true);
  assert.equal(rewind.status, 'succeeded');
  assert.deepEqual(rewind.nodeIds?.sort(), ['a', 'a1']);
  const state = scheduler.getState();
  assert.equal(state.nodes.root?.attempts, 1);
  assert.equal(state.nodes.b?.attempts, 1);
  assert.equal(state.nodes.b?.output, 'b#1');
  assert.equal(state.nodes.b?.generation, 0);
  assert.equal(state.nodes.a?.output, 'a#2');
  assert.equal(state.nodes.a?.generation, 1);
  assert.equal(state.nodes.a1?.output, 'a1#2');
  assert.equal(state.nodes.a1?.generation, 1);
  const bCallsBefore = calls.filter((call) => call.nodeId === 'b').length;
  assert.equal(bCallsBefore, 1);

  // rerunTarget=false：保留目标结果，仅重跑其下游。
  const rewindTail = await control.handle({
    type: 'rewind',
    toNode: 'a',
    rerunTarget: false,
    files: 'none',
    autoResume: true,
  });
  assert.equal(rewindTail.ok, true);
  assert.deepEqual(rewindTail.nodeIds, ['a1']);
  const after = scheduler.getState();
  assert.equal(after.nodes.a?.output, 'a#2');
  assert.equal(after.nodes.a?.attempts, 1);
  assert.equal(after.nodes.a?.generation, 1);
  assert.equal(after.nodes.a1?.output, 'a1#3');
  assert.equal(after.nodes.a1?.generation, 2);
  assert.equal(after.nodes.b?.attempts, 1);
});

test('受保护/不可逆节点：控制操作需审批，拒绝时状态保持不变', async () => {
  const { executor, calls } = fakeExecutor((req) => ({ ok: true, output: `${req.nodeId}-done` }));
  const scheduler = schedulerFor(
    {
      id: 'approval',
      nodes: [
        { id: 'a', type: 'agent', task: 'A', protected: true },
        { id: 'b', type: 'agent', task: 'B', irreversible: true },
      ],
      edges: [{ from: 'a', to: 'b' }],
    },
    executor,
  );
  await scheduler.run();
  const approvals: string[] = [];
  const denied = new WorkflowControlService({
    scheduler,
    approve: async (request) => {
      approvals.push(request.reason);
      return false;
    },
  });
  const result = await denied.handle({ type: 'rewind', toNode: 'a', files: 'none' });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /审批/);
  assert.equal(approvals.length, 1);
  assert.match(approvals[0] ?? '', /受保护节点 a/);
  assert.match(approvals[0] ?? '', /不可逆副作用节点 b/);
  assert.equal(calls.length, 2);
  assert.equal(scheduler.getState().nodes.a?.status, 'succeeded');
  assert.equal(scheduler.getState().nodes.a?.generation, 0);

  const allowed = new WorkflowControlService({ scheduler, approve: async () => true });
  const ok = await allowed.handle({ type: 'retry', nodeId: 'b', autoResume: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'succeeded');
  assert.ok(calls.filter((call) => call.nodeId === 'b').length === 2);
});

test('暂停/恢复与取消：保留已完成节点，取消中止在途节点并置 cancelled', async () => {
  const gate = deferred<void>();
  const bRequest: { signal?: AbortSignal } = {};
  const { executor, calls } = fakeExecutor(async (req) => {
    if (req.nodeId === 'a') return { ok: true, output: 'A' };
    if (req.nodeId === 'b') {
      bRequest.signal = req.signal;
      await gate.promise;
      return { ok: true, output: 'B' };
    }
    return { ok: true, output: 'C' };
  });
  const scheduler = schedulerFor(
    {
      id: 'pause-resume',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'c', type: 'agent', task: 'C' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    },
    executor,
  );
  const control = new WorkflowControlService({ scheduler });
  const runPromise = scheduler.run();
  await waitFor(() => calls.some((call) => call.nodeId === 'b'));
  const paused = await control.handle({ type: 'pause', reason: '手动暂停' });
  assert.equal(paused.ok, true);
  assert.equal(paused.status, 'paused');
  gate.resolve();
  const pausedSummary = await runPromise;
  assert.equal(pausedSummary.status, 'paused');
  assert.equal(pausedSummary.nodes.b?.status, 'succeeded');
  assert.equal(pausedSummary.nodes.c?.status, 'pending');
  assert.equal(calls.filter((call) => call.nodeId === 'c').length, 0);

  const resumed = await control.handle({ type: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'succeeded');
  assert.equal(calls.filter((call) => call.nodeId === 'a').length, 1);
  assert.equal(calls.filter((call) => call.nodeId === 'b').length, 1);
  assert.equal(calls.filter((call) => call.nodeId === 'c').length, 1);

  const gate2 = deferred<void>();
  const { executor: cancelExec, calls: cancelCalls } = fakeExecutor(async (req) => {
    if (req.nodeId === 'a') return { ok: true, output: 'A' };
    await gate2.promise;
    return { ok: true, output: 'B' };
  });
  const cancelScheduler = schedulerFor(
    {
      id: 'cancel',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
      ],
      edges: [{ from: 'a', to: 'b' }],
    },
    cancelExec,
  );
  const cancelControl = new WorkflowControlService({ scheduler: cancelScheduler });
  const cancelRun = cancelScheduler.run();
  await waitFor(() => cancelCalls.some((call) => call.nodeId === 'b'));
  const cancelled = await cancelControl.handle({ type: 'cancel', reason: '用户取消' });
  assert.equal(cancelled.status, 'cancelled');
  const cancelSummary = await cancelRun;
  assert.equal(cancelSummary.status, 'cancelled');
  assert.equal(cancelSummary.nodes.b?.status, 'skipped');
  assert.equal(cancelScheduler.getState().nodes.a?.status, 'succeeded');
  gate2.resolve();
});

test('文件回退（subtree）：仅撤销目标子树的 patch，兄弟节点改动保留', async () => {
  await withTempDir(async (root) => {
    const a = path.join(root, 'src', 'a.ts');
    const b = path.join(root, 'src', 'b.ts');
    const c = path.join(root, 'src', 'c.ts');
    await fs.writeFile(a, 'export const a = 1;\n', 'utf8');
    await fs.writeFile(b, 'export const b = 1;\n', 'utf8');
    await fs.writeFile(c, 'export const c = 1;\n', 'utf8');
    const patch = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    const { executor } = fakeExecutor(async (req) => {
      const tags = [`${req.runId}:${req.nodeId}:${req.attempt}`, `${req.runId}:${req.nodeId}`];
      if (req.nodeId === 'a') {
        await patch.editFile('src/a.ts', [{ oldText: 'a = 1', newText: 'a = 2' }], { toolCallId: 'a', tags });
      } else if (req.nodeId === 'a1') {
        await patch.editFile('src/b.ts', [{ oldText: 'b = 1', newText: 'b = 2' }], { toolCallId: 'a1', tags });
      } else if (req.nodeId === 's') {
        await patch.editFile('src/c.ts', [{ oldText: 'c = 1', newText: 'c = 2' }], { toolCallId: 's', tags });
      }
      return { ok: true, output: `${req.nodeId}-ok` };
    });
    const scheduler = schedulerFor(
      {
        id: 'patch-rewind',
        nodes: [
          { id: 'root', type: 'branch' },
          { id: 'a', type: 'agent', task: 'A' },
          { id: 'a1', type: 'agent', task: 'A1' },
          { id: 's', type: 'agent', task: 'S' },
        ],
        edges: [
          { from: 'root', to: 'a' },
          { from: 'a', to: 'a1' },
          { from: 'root', to: 's' },
        ],
      },
      executor,
      { getShadowSeq: () => patch.currentSnapshotSeq() },
    );
    const summary = await scheduler.run();
    assert.equal(summary.status, 'succeeded');
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 2;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 2;\n');
    assert.equal(await fs.readFile(c, 'utf8'), 'export const c = 2;\n');

    const control = new WorkflowControlService({ scheduler, patch });
    const result = await control.handle({
      type: 'rewind',
      toNode: 'a',
      files: 'subtree',
      autoResume: false,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.files?.sort(), ['src/a.ts', 'src/b.ts']);
    assert.equal(await fs.readFile(a, 'utf8'), 'export const a = 1;\n');
    assert.equal(await fs.readFile(b, 'utf8'), 'export const b = 1;\n');
    // 兄弟节点 s 的文件改动不在回退子树中，必须保留。
    assert.equal(await fs.readFile(c, 'utf8'), 'export const c = 2;\n');
    assert.equal(result.status, 'paused');
    const state = scheduler.getState();
    assert.equal(state.nodes.a?.status, 'pending');
    assert.equal(state.nodes.a?.generation, 1);
    assert.equal(state.nodes.a1?.status, 'pending');
    assert.equal(state.nodes.s?.status, 'succeeded');
    assert.equal(state.nodes.s?.attempts, 1);
  });
});

test('文件回退（subtree）冲突原子失败：不写任何文件且状态不变，可重试恢复', async () => {
  await withTempDir(async (root) => {
    const x = path.join(root, 'src', 'x.ts');
    const y = path.join(root, 'src', 'y.ts');
    await fs.writeFile(x, 'export const x = 1;\n', 'utf8');
    await fs.writeFile(y, 'export const y = 1;\n', 'utf8');
    const patch = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    const store = new WorkflowStore(path.join(root, '.loom', 'runs'));
    const { executor, calls } = fakeExecutor(async (req) => {
      const tags = [`${req.runId}:${req.nodeId}:${req.attempt}`, `${req.runId}:${req.nodeId}`];
      if (req.nodeId === 'a') {
        await patch.editFile('src/x.ts', [{ oldText: 'x = 1', newText: 'x = 2' }], { toolCallId: 'a', tags });
      } else {
        await patch.editFile('src/y.ts', [{ oldText: 'y = 1', newText: 'y = 2' }], { toolCallId: 'a1', tags });
      }
      return { ok: true, output: `${req.nodeId}-ok` };
    });
    const definition = normalizeWorkflowDefinition({
      id: 'patch-conflict',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'a1', type: 'agent', task: 'A1' },
      ],
      edges: [{ from: 'a', to: 'a1' }],
    });
    const scheduler = new WorkflowScheduler({
      definition,
      runId: 'conflict-run',
      executor,
      store,
      getShadowSeq: () => patch.currentSnapshotSeq(),
    });
    await scheduler.run();
    const nodeYContent = await fs.readFile(y, 'utf8');
    assert.equal(await fs.readFile(x, 'utf8'), 'export const x = 2;\n');
    assert.equal(nodeYContent, 'export const y = 2;\n');

    // 用户手动修改 y.ts，导致撤销子树补丁时出现哈希冲突。
    await fs.writeFile(y, 'export const y = 999;\n', 'utf8');
    const control = new WorkflowControlService({ scheduler, patch });
    const failed = await control.handle({
      type: 'rewind',
      toNode: 'a',
      files: 'subtree',
      autoResume: false,
    });
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.conflicts, ['src/y.ts']);
    assert.deepEqual(failed.files, []);
    // 原子失败：x.ts 保持 Agent 修改后的内容，未被半途回退。
    assert.equal(await fs.readFile(x, 'utf8'), 'export const x = 2;\n');
    assert.equal(await fs.readFile(y, 'utf8'), 'export const y = 999;\n');
    assert.equal(scheduler.getState().nodes.a?.status, 'succeeded');
    assert.equal(scheduler.getState().nodes.a?.generation, 0);
    assert.equal(calls.length, 2);
    const events = store.loadEvents('conflict-run');
    const applied = events.filter(
      (event) => event.type === 'control.applied' && event.data.action === 'rewind',
    );
    assert.equal(applied.length, 1);
    assert.equal(applied[0]!.type === 'control.applied' ? applied[0]!.data.ok : true, false);

    // 用户内容恢复为 Agent 写入的内容后重试，冲突消失并成功回退。
    await fs.writeFile(y, nodeYContent, 'utf8');
    const retried = await control.handle({
      type: 'rewind',
      toNode: 'a',
      files: 'subtree',
      autoResume: false,
    });
    assert.equal(retried.ok, true);
    assert.deepEqual(retried.files?.sort(), ['src/x.ts', 'src/y.ts']);
    assert.equal(await fs.readFile(x, 'utf8'), 'export const x = 1;\n');
    assert.equal(await fs.readFile(y, 'utf8'), 'export const y = 1;\n');
  });
});

test('文件快照恢复（restore-only）：恢复到指定影子序号且不改变节点状态', async () => {
  await withTempDir(async (root) => {
    const x = path.join(root, 'src', 'x.ts');
    const y = path.join(root, 'src', 'y.ts');
    await fs.writeFile(x, 'export const x = 1;\n', 'utf8');
    await fs.writeFile(y, 'export const y = 1;\n', 'utf8');
    const patch = new PatchEngine(new WorkspaceFS(root), { validateSyntax: false });
    const { executor } = fakeExecutor(async (req) => {
      const tags = [`${req.runId}:${req.nodeId}:${req.attempt}`, `${req.runId}:${req.nodeId}`];
      if (req.nodeId === 'a') {
        await patch.editFile('src/x.ts', [{ oldText: 'x = 1', newText: 'x = 2' }], { toolCallId: 'a', tags });
      } else {
        await patch.editFile('src/y.ts', [{ oldText: 'y = 1', newText: 'y = 2' }], { toolCallId: 'b', tags });
      }
      return { ok: true, output: `${req.nodeId}-ok` };
    });
    const scheduler = schedulerFor(
      {
        id: 'snapshot-restore',
        nodes: [
          { id: 'a', type: 'agent', task: 'A' },
          { id: 'b', type: 'agent', task: 'B' },
        ],
        edges: [{ from: 'a', to: 'b' }],
      },
      executor,
      { getShadowSeq: () => patch.currentSnapshotSeq() },
    );
    const summary = await scheduler.run();
    assert.equal(summary.status, 'succeeded');
    assert.equal(summary.nodes.b?.snapshotSeq, 1);
    assert.equal(await fs.readFile(x, 'utf8'), 'export const x = 2;\n');
    assert.equal(await fs.readFile(y, 'utf8'), 'export const y = 2;\n');
    const control = new WorkflowControlService({ scheduler, patch });
    const restored = await control.handle({
      type: 'restore',
      toNode: 'b',
      files: 'snapshot',
      snapshotSeq: summary.nodes.b?.snapshotSeq,
    });
    assert.equal(restored.ok, true);
    assert.deepEqual(restored.files, ['src/y.ts']);
    // 快照点在 a 修改之后、b 修改之前：x 保留 a 的修改，y 恢复 b 之前的内容。
    assert.equal(await fs.readFile(x, 'utf8'), 'export const x = 2;\n');
    assert.equal(await fs.readFile(y, 'utf8'), 'export const y = 1;\n');
    // restore-only：节点状态与代次保持不变。
    assert.equal(scheduler.getState().nodes.a?.status, 'succeeded');
    assert.equal(scheduler.getState().nodes.b?.status, 'succeeded');
    assert.equal(scheduler.getState().nodes.b?.generation, 0);
  });
});

test('事件重放与恢复：从 WorkflowStore 重建暂停运行并继续完成，已完成节点不重跑', async () => {
  await withTempDir(async (root) => {
    const store = new WorkflowStore(path.join(root, '.loom', 'runs'));
    const gate = deferred<void>();
    const { executor, calls } = fakeExecutor(async (req) => {
      if (req.nodeId === 'a') return { ok: true, output: 'A' };
      if (req.nodeId === 'b') {
        await gate.promise;
        return { ok: true, output: 'B' };
      }
      return { ok: true, output: 'C' };
    });
    const definitionRaw = {
      id: 'replay',
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
        { id: 'c', type: 'agent', task: 'C' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
      ],
    };
    const definition = normalizeWorkflowDefinition(definitionRaw);
    const scheduler1 = new WorkflowScheduler({
      definition,
      runId: 'run-replay',
      executor,
      store,
    });
    const control1 = new WorkflowControlService({ scheduler: scheduler1 });
    const run1 = scheduler1.run();
    await waitFor(() => calls.some((call) => call.nodeId === 'b'));
    await control1.handle({ type: 'pause', reason: '模拟中断' });
    gate.resolve();
    const pausedSummary = await run1;
    assert.equal(pausedSummary.status, 'paused');
    const state1 = scheduler1.getState();
    const events1 = store.loadEvents('run-replay');
    assert.ok(events1.length >= 6);
    assert.ok(events1.some((event) => event.type === 'run.created'));
    assert.ok(store.loadDefinition('run-replay'));
    assert.ok(store.listRunIds().includes('run-replay'));

    const scheduler2 = new WorkflowScheduler({
      definition: normalizeWorkflowDefinition(definitionRaw),
      runId: 'run-replay',
      executor,
      store,
    });
    const state2 = scheduler2.getState();
    assert.equal(state2.status, 'paused');
    assert.deepEqual(
      JSON.parse(JSON.stringify({ status: state2.status, nodes: state2.nodes, usage: state2.usage, executions: state2.executions, generation: state2.generation, rollbacks: state2.rollbacks })),
      JSON.parse(JSON.stringify({ status: state1.status, nodes: state1.nodes, usage: state1.usage, executions: state1.executions, generation: state1.generation, rollbacks: state1.rollbacks })),
    );
    const resumedSummary = await scheduler2.run();
    assert.equal(resumedSummary.status, 'succeeded');
    assert.equal(resumedSummary.nodes.a?.attempts, 1);
    assert.equal(resumedSummary.nodes.b?.attempts, 1);
    assert.equal(resumedSummary.nodes.c?.attempts, 1);
    assert.equal(calls.filter((call) => call.nodeId === 'a').length, 1);
    assert.equal(calls.filter((call) => call.nodeId === 'b').length, 1);
    assert.equal(calls.filter((call) => call.nodeId === 'c').length, 1);
    const events2 = store.loadEvents('run-replay');
    assert.ok(events2.length > events1.length);
    assert.ok(events2.some((event) => event.type === 'run.finished' && event.data.status === 'succeeded'));
  });
});

test('分叉 fork：新 runId 独立推进，源运行不受影响；暂停分叉可后续恢复', async () => {
  const { executor, calls } = fakeExecutor((req) => ({ ok: true, output: req.task }));
  const scheduler = schedulerFor(
    {
      id: 'fork-source',
      inputs: { suffix: 'S1' },
      nodes: [
        { id: 'root', type: 'agent', task: 'R {{inputs.suffix}}' },
        { id: 'b', type: 'agent', task: 'B {{inputs.suffix}}' },
      ],
      edges: [{ from: 'root', to: 'b' }],
    },
    executor,
  );
  const sourceSummary = await scheduler.run();
  assert.equal(sourceSummary.status, 'succeeded');
  assert.equal(sourceSummary.nodes.root?.output, 'R S1');
  assert.equal(sourceSummary.nodes.b?.output, 'B S1');
  const sourceCalls = calls.length;

  const children = new Map<string, WorkflowScheduler>();
  const control = new WorkflowControlService({
    scheduler,
    onForked: (child) => {
      children.set(child.runId, child);
    },
  });
  const forkResult = await control.handle({
    type: 'fork',
    newRunId: 'fork-1',
    fromNode: 'b',
    overrides: { suffix: 'S2' },
    autoResume: true,
    files: 'none',
  });
  assert.equal(forkResult.ok, true);
  assert.equal(forkResult.newRunId, 'fork-1');
  assert.equal(forkResult.status, 'succeeded');
  assert.match(forkResult.output ?? '', /B S2/);
  const sourceAfter = scheduler.getState();
  assert.equal(sourceAfter.status, 'succeeded');
  assert.equal(sourceAfter.nodes.root?.output, 'R S1');
  assert.equal(sourceAfter.nodes.b?.output, 'B S1');
  assert.equal(sourceAfter.nodes.b?.attempts, 1);
  // 分叉只重跑 b，root 复用；源运行调用次数不变。
  const forkCalls = calls.slice(sourceCalls);
  assert.deepEqual(
    forkCalls.map((call) => call.nodeId),
    ['b'],
  );
  const forkScheduler = children.get('fork-1');
  assert.ok(forkScheduler);
  const forkState = forkScheduler.getState();
  assert.equal(forkState.forkedFrom?.runId, scheduler.runId);
  assert.equal(forkState.nodes.root?.attempts, 1);
  assert.equal(forkState.nodes.root?.output, 'R S1');
  assert.equal(forkState.nodes.b?.output, 'B S2');

  const pausedFork = await control.handle({
    type: 'fork',
    newRunId: 'fork-2',
    fromNode: 'b',
    overrides: { suffix: 'S3' },
    autoResume: false,
    files: 'none',
  });
  assert.equal(pausedFork.ok, true);
  assert.equal(pausedFork.status, 'paused');
  const pausedChild = children.get('fork-2');
  assert.ok(pausedChild);
  const childControl = new WorkflowControlService({ scheduler: pausedChild });
  const resumed = await childControl.handle({ type: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status, 'succeeded');
  assert.equal(pausedChild.getState().nodes.b?.output, 'B S3');
});

test('rewind 配额语义：返还被失效节点的授予额度，但真实消耗台账/运行 usage 不回退', async () => {
  const { executor, calls } = fakeExecutor((req) => ({
    ok: true,
    output: req.nodeId,
    usage: { inputTokens: 5, outputTokens: 5 },
  }));
  const scheduler = schedulerFor(
    {
      id: 'quota-rewind',
      limits: { maxParallel: 1 },
      nodes: [
        { id: 'a', type: 'agent', task: 'A' },
        { id: 'b', type: 'agent', task: 'B' },
      ],
      edges: [{ from: 'a', to: 'b' }],
    },
    executor,
  );
  const first = await scheduler.run();
  assert.deepEqual(first.usage, { inputTokens: 10, outputTokens: 10 });
  let refunded = 0;
  const control = new WorkflowControlService({
    scheduler,
    refundQuota: (tokens) => {
      refunded += tokens;
    },
  });
  const rewind = await control.handle({
    type: 'rewind',
    toNode: 'b',
    files: 'none',
    autoResume: false,
  });
  assert.equal(rewind.ok, true);
  // 仅失效 b（10 token）被返还授予额度；a 的消耗保持不变，运行总 usage 仍记录真实消耗。
  assert.equal(refunded, 10);
  assert.equal(rewind.refundedTokens, 10);
  const state = scheduler.getState();
  assert.deepEqual(state.usage, { inputTokens: 10, outputTokens: 10 });
  assert.equal(state.nodes.b?.usage.outputTokens, 0);
  assert.equal(state.nodes.a?.usage.outputTokens, 5);
  assert.equal(calls.length, 2);
});

test('控制事件与协议事件：prepared/applied 落盘且 workflow.* 事件经运行时发出', async () => {
  await withTempDir(async (root) => {
    const store = new WorkflowStore(path.join(root, '.loom', 'runs'));
    const events: WorkflowEvent[] = [];
    const { executor } = fakeExecutor((req) => ({ ok: true, output: req.nodeId }));
    const scheduler = new WorkflowScheduler({
      definition: normalizeWorkflowDefinition({
        id: 'events',
        nodes: [{ id: 'a', type: 'agent', task: 'A' }],
      }),
      runId: 'run-events',
      executor,
      store,
      emit: (event) => events.push(event),
    });
    await scheduler.run();
    const control = new WorkflowControlService({ scheduler });
    const result = await control.handle({ type: 'retry', nodeId: 'a', autoResume: true });
    assert.equal(result.ok, true);
    const stored = store.loadEvents('run-events');
    assert.ok(stored.some((event) => event.type === 'control.prepared'));
    assert.ok(stored.some((event) => event.type === 'control.applied' && event.data.ok));
    assert.ok(events.some((event) => event.type === 'run.created'));
    assert.ok(events.some((event) => event.type === 'run.finished'));
  });
});
