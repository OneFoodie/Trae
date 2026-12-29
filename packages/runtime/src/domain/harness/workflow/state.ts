import type { Usage } from '@loom/protocol';
import {
  getNode,
  incomingEdges,
  resolveSinkNodes,
  type WorkflowDefinition,
  type WorkflowJoinMode,
} from './definition.ts';
import { evaluateWorkflowExpression } from './expression.ts';

export type WorkflowRunStatus = 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';

export type WorkflowNodeStatus = 'pending' | 'ready' | 'running' | 'succeeded' | 'failed' | 'skipped';

export type WorkflowMapItemStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';

export interface WorkflowMapItemState {
  index: number;
  status: WorkflowMapItemStatus;
  output?: string;
  error?: string;
}

export interface WorkflowNodeState {
  id: string;
  status: WorkflowNodeStatus;
  /** 节点执行代次：回退/重跑后递增，用于区分旧代结果。 */
  generation: number;
  attempts: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  error?: string;
  /** 回滚注入的反馈（重跑节点任务时会附加到任务上下文）。 */
  feedback?: string;
  usage: Usage;
  steps: number;
  items?: WorkflowMapItemState[];
  /** 节点开始时的影子仓库检查点序号（用于 files:'snapshot' 恢复）。 */
  snapshotSeq?: number;
}

export interface WorkflowRunState {
  runId: string;
  workflowId: string;
  definition: WorkflowDefinition;
  status: WorkflowRunStatus;
  inputs: Record<string, unknown>;
  nodes: Record<string, WorkflowNodeState>;
  usage: Usage;
  /** 已执行的节点尝试次数（含回滚重跑），受 limits.maxNodes 约束。 */
  executions: number;
  generation: number;
  rollbacks: number;
  startedAt: number;
  finishedAt?: number;
  lastError?: string;
  lastFailure?: { nodeId: string; error: string; attempt: number };
  forkedFrom?: { runId: string; seq: number };
}

export interface WorkflowNodeStateEventData {
  nodeId: string;
  status: WorkflowNodeStatus;
  generation?: number;
  attempts?: number;
  incrementExecution?: boolean;
  output?: string;
  error?: string;
  feedback?: string;
  usage?: Usage;
  steps?: number;
  items?: WorkflowMapItemState[];
  snapshotSeq?: number;
}

/** 工作流事件溯源记录：状态完全由事件归约得到，支持持久化重放与恢复。 */
export interface WorkflowEventBase {
  seq: number;
  ts: number;
}

export type WorkflowEvent =
  | (WorkflowEventBase & {
      type: 'run.created';
      data: {
        definition: WorkflowDefinition;
        inputs: Record<string, unknown>;
        snapshot?: WorkflowRunState;
        forkedFrom?: { runId: string; seq: number };
      };
    })
  | (WorkflowEventBase & {
      type: 'run.status';
      data: { status: WorkflowRunStatus; reason?: string };
    })
  | (WorkflowEventBase & { type: 'node.state'; data: WorkflowNodeStateEventData })
  | (WorkflowEventBase & {
      type: 'usage';
      data: { inputTokens?: number; outputTokens?: number; steps?: number };
    })
  | (WorkflowEventBase & {
      type: 'edge.decision';
      data: { from: string; to: string; taken: boolean; generation: number };
    })
  | (WorkflowEventBase & {
      type: 'rollback';
      data: {
        failedNode: string;
        toNode: string;
        generation: number;
        rollbacks: number;
        nodeIds: string[];
        feedback?: Record<string, string>;
        reason: string;
        error?: string;
      };
    })
  | (WorkflowEventBase & {
      type: 'inputs.updated';
      data: { inputs: Record<string, unknown> };
    })
  | (WorkflowEventBase & {
      type: 'nodes.invalidated';
      data: {
        nodeIds: string[];
        generation: number;
        feedback?: Record<string, string>;
        reason: string;
      };
    })
  | (WorkflowEventBase & { type: 'node.skipped'; data: { nodeId: string; reason: string } })
  | (WorkflowEventBase & {
      type: 'control.prepared';
      data: { action: string; runId: string; nodeIds?: string[]; files?: string[]; conflicts?: string[]; snapshotSeq?: number };
    })
  | (WorkflowEventBase & {
      type: 'control.applied';
      data: {
        action: string;
        runId: string;
        ok: boolean;
        nodeIds?: string[];
        files?: string[];
        newRunId?: string;
        error?: string;
      };
    })
  | (WorkflowEventBase & {
      type: 'run.finished';
      data: { status: WorkflowRunStatus; reason?: string; usage: Usage };
    });

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type WorkflowEventInput = DistributiveOmit<WorkflowEvent, 'seq' | 'ts'>;

/** 领域端口：工作流事件与定义快照持久化（由基础设施实现）。 */
export interface WorkflowEventStore {
  append(runId: string, event: WorkflowEvent): void;
  loadEvents(runId: string): WorkflowEvent[];
  saveDefinition(runId: string, definition: WorkflowDefinition): void;
  loadDefinition(runId: string): WorkflowDefinition | undefined;
  listRunIds(): string[];
}

export function cloneValue<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneValue(entry);
    }
    return out as T;
  }
  return value;
}

export function createNodeState(id: string): WorkflowNodeState {
  return {
    id,
    status: 'pending',
    generation: 0,
    attempts: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    steps: 0,
  };
}

export function createPendingRunState(
  runId: string,
  definition: WorkflowDefinition,
  inputs: Record<string, unknown>,
  startedAt: number,
): WorkflowRunState {
  const nodes: Record<string, WorkflowNodeState> = {};
  for (const node of definition.nodes) nodes[node.id] = createNodeState(node.id);
  return {
    runId,
    workflowId: definition.id,
    definition,
    status: 'running',
    inputs: cloneValue({ ...(definition.inputs ?? {}), ...inputs }),
    nodes,
    usage: { inputTokens: 0, outputTokens: 0 },
    executions: 0,
    generation: 0,
    rollbacks: 0,
    startedAt,
  };
}

export function cloneWorkflowState(state: WorkflowRunState): WorkflowRunState {
  const nodes: Record<string, WorkflowNodeState> = {};
  for (const [id, node] of Object.entries(state.nodes)) {
    nodes[id] = {
      ...node,
      usage: { ...node.usage },
      ...(node.items ? { items: node.items.map((item) => ({ ...item })) } : {}),
    };
  }
  return {
    ...state,
    inputs: cloneValue(state.inputs),
    nodes,
    usage: { ...state.usage },
    ...(state.lastFailure ? { lastFailure: { ...state.lastFailure } } : {}),
    ...(state.forkedFrom ? { forkedFrom: { ...state.forkedFrom } } : {}),
  };
}

/** 失效并重置节点集合：清空结果/用量/尝试次数，更新代次与反馈。 */
export function applyNodeInvalidation(
  state: WorkflowRunState,
  nodeIds: readonly string[],
  generation: number,
  feedback?: Record<string, string>,
): void {
  state.generation = Math.max(state.generation, generation);
  for (const nodeId of nodeIds) {
    const node = state.nodes[nodeId];
    if (!node) continue;
    node.status = 'pending';
    node.generation = generation;
    node.attempts = 0;
    delete node.startedAt;
    delete node.finishedAt;
    delete node.output;
    delete node.error;
    delete node.items;
    delete node.snapshotSeq;
    node.usage = { inputTokens: 0, outputTokens: 0 };
    node.steps = 0;
    const nextFeedback = feedback?.[nodeId];
    if (nextFeedback !== undefined) node.feedback = nextFeedback;
    else delete node.feedback;
  }
  delete state.finishedAt;
}

/** 事件归约：从无状态开始按序重放事件得到运行状态。 */
export function applyWorkflowEvent(
  current: WorkflowRunState | undefined,
  runId: string,
  event: WorkflowEvent,
): WorkflowRunState {
  if (event.type === 'run.created') {
    const base = event.data.snapshot
      ? cloneWorkflowState(event.data.snapshot)
      : createPendingRunState(runId, event.data.definition, event.data.inputs, event.ts);
    base.runId = runId;
    base.definition = event.data.definition;
    if (event.data.snapshot) {
      base.inputs = cloneValue({ ...event.data.snapshot.inputs, ...event.data.inputs });
    }
    if (event.data.forkedFrom) base.forkedFrom = { ...event.data.forkedFrom };
    return base;
  }
  if (!current) {
    throw new Error(`工作流事件流缺少 run.created: ${runId} (${event.type})`);
  }
  const state = current;
  switch (event.type) {
    case 'run.status': {
      state.status = event.data.status;
      if (event.data.reason !== undefined) state.lastError = event.data.reason;
      else if (state.status === 'running') delete state.lastError;
      if (state.status === 'succeeded' || state.status === 'failed' || state.status === 'cancelled') {
        state.finishedAt = event.ts;
      } else {
        delete state.finishedAt;
      }
      return state;
    }
    case 'node.state': {
      const data = event.data;
      const node = state.nodes[data.nodeId];
      if (!node) return state;
      node.status = data.status;
      if (data.generation !== undefined) node.generation = data.generation;
      if (data.attempts !== undefined) node.attempts = data.attempts;
      if (data.incrementExecution) state.executions += 1;
      if (data.output !== undefined) node.output = data.output;
      if (data.error !== undefined) node.error = data.error;
      if (data.feedback !== undefined) node.feedback = data.feedback;
      if (data.usage !== undefined) node.usage = { ...data.usage };
      if (data.steps !== undefined) node.steps = data.steps;
      if (data.items !== undefined) node.items = data.items.map((item) => ({ ...item }));
      if (data.snapshotSeq !== undefined) node.snapshotSeq = data.snapshotSeq;
      if (data.status === 'running') {
        node.startedAt = event.ts;
        delete node.finishedAt;
      } else if (data.status === 'succeeded' || data.status === 'failed' || data.status === 'skipped') {
        node.finishedAt = event.ts;
      } else if (data.status === 'pending') {
        delete node.startedAt;
        delete node.finishedAt;
      }
      return state;
    }
    case 'usage': {
      state.usage.inputTokens += event.data.inputTokens ?? 0;
      state.usage.outputTokens += event.data.outputTokens ?? 0;
      return state;
    }
    case 'edge.decision':
      return state;
    case 'rollback': {
      const data = event.data;
      applyNodeInvalidation(state, data.nodeIds, data.generation, data.feedback);
      state.rollbacks = data.rollbacks;
      state.lastFailure = {
        nodeId: data.failedNode,
        error: data.error ?? data.reason,
        attempt: state.nodes[data.failedNode]?.attempts ?? 0,
      };
      return state;
    }
    case 'inputs.updated': {
      state.inputs = { ...state.inputs, ...cloneValue(event.data.inputs) };
      return state;
    }
    case 'nodes.invalidated': {
      const data = event.data;
      applyNodeInvalidation(state, data.nodeIds, data.generation, data.feedback);
      return state;
    }
    case 'node.skipped': {
      const node = state.nodes[event.data.nodeId];
      if (node) {
        node.status = 'skipped';
        node.error = event.data.reason;
        node.finishedAt = event.ts;
      }
      return state;
    }
    case 'control.prepared':
    case 'control.applied':
      return state;
    case 'run.finished': {
      state.status = event.data.status;
      state.finishedAt = event.ts;
      if (event.data.reason !== undefined) state.lastError = event.data.reason;
      state.usage = { ...event.data.usage };
      return state;
    }
  }
}

export function replayWorkflowEvents(
  runId: string,
  events: readonly WorkflowEvent[],
): WorkflowRunState | undefined {
  let state: WorkflowRunState | undefined;
  for (const event of events) {
    state = applyWorkflowEvent(state, runId, event);
  }
  return state;
}

export interface WorkflowExpressionExtras {
  item?: unknown;
  index?: number;
  attempt?: number;
  generation?: number;
  rollbacks?: number;
  result?: unknown;
  output?: unknown;
  status?: string;
  failure?: unknown;
  feedback?: string;
}

/** 构建表达式求值作用域：inputs / nodes / usage 等白名单根。 */
export function buildWorkflowScope(
  state: WorkflowRunState,
  extras: WorkflowExpressionExtras = {},
): Record<string, unknown> {
  const nodes: Record<string, unknown> = {};
  for (const [id, node] of Object.entries(state.nodes)) {
    nodes[id] = {
      id,
      status: node.status,
      output: node.output ?? '',
      error: node.error ?? '',
      generation: node.generation,
      attempts: node.attempts,
      steps: node.steps,
      usage: { ...node.usage },
      items: node.items ? node.items.map((item) => ({ ...item })) : [],
      feedback: node.feedback ?? '',
    };
  }
  const scope: Record<string, unknown> = {
    inputs: state.inputs,
    nodes,
    attempt: extras.attempt ?? 0,
    generation: extras.generation ?? state.generation,
    rollbacks: extras.rollbacks ?? state.rollbacks,
    usage: { ...state.usage },
    runId: state.runId,
    workflowId: state.workflowId,
  };
  if (extras.item !== undefined) scope.item = extras.item;
  if (extras.index !== undefined) scope.index = extras.index;
  if (extras.failure !== undefined) scope.failure = extras.failure;
  if (extras.result !== undefined) scope.result = extras.result;
  if (extras.output !== undefined) scope.output = extras.output;
  if (extras.status !== undefined) scope.status = extras.status;
  if (extras.feedback !== undefined) scope.feedback = extras.feedback;
  return scope;
}

export type NodeActivation =
  | { action: 'wait' }
  | { action: 'ready'; activeSources: string[] }
  | { action: 'skip'; reason: string };

/**
 * 计算待执行节点是否就绪：
 * - join all：等待全部入边源节点终态；任一源失败则跳过；至少一条边激活才就绪；
 * - join any：任一激活入边即就绪；全部消解且无激活边时跳过。
 */
export function evaluateNodeActivation(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  nodeId: string,
): NodeActivation {
  const node = getNode(definition, nodeId);
  const nodeState = state.nodes[nodeId];
  if (!nodeState || nodeState.status !== 'pending') return { action: 'wait' };
  const incoming = incomingEdges(definition, nodeId);
  if (incoming.length === 0) {
    if (definition.entry && definition.entry.length > 0 && !definition.entry.includes(nodeId)) {
      return { action: 'skip', reason: '未在入口集合' };
    }
    return { action: 'ready', activeSources: [] };
  }
  const scope = buildWorkflowScope(state);
  const active: string[] = [];
  let unresolved = 0;
  let failedSources = 0;
  for (const edge of incoming) {
    const source = state.nodes[edge.from];
    if (
      !source ||
      (source.status !== 'succeeded' && source.status !== 'failed' && source.status !== 'skipped')
    ) {
      unresolved++;
      continue;
    }
    if (source.status === 'failed') {
      failedSources++;
      continue;
    }
    if (source.status === 'skipped') continue;
    let taken = true;
    if (edge.when !== undefined && edge.when.trim().length > 0) {
      taken = Boolean(evaluateWorkflowExpression(edge.when, scope));
    }
    if (taken) active.push(edge.from);
  }
  const join: WorkflowJoinMode = node.join ?? 'all';
  if (join === 'any') {
    if (active.length > 0) return { action: 'ready', activeSources: active };
    if (unresolved > 0) return { action: 'wait' };
    return { action: 'skip', reason: failedSources > 0 ? '上游节点失败' : '没有满足条件的入边' };
  }
  if (unresolved > 0) return { action: 'wait' };
  if (failedSources > 0) return { action: 'skip', reason: '上游节点失败' };
  if (active.length > 0) return { action: 'ready', activeSources: active };
  return { action: 'skip', reason: '分支条件未命中' };
}

export function allNodesTerminal(state: WorkflowRunState): boolean {
  return Object.values(state.nodes).every(
    (node) =>
      node.status === 'succeeded' || node.status === 'failed' || node.status === 'skipped',
  );
}

/** 全部节点终态后判定运行终态：存在失败节点则失败，否则成功。 */
export function computeTerminalStatus(
  state: WorkflowRunState,
): 'succeeded' | 'failed' | undefined {
  if (!allNodesTerminal(state)) return undefined;
  const anyFailed = Object.values(state.nodes).some((node) => node.status === 'failed');
  return anyFailed ? 'failed' : 'succeeded';
}

/** 汇总结论：优先取成功终端（汇点）节点输出。 */
export function buildWorkflowOutput(state: WorkflowRunState): string {
  const definition = state.definition;
  const sinks = resolveSinkNodes(definition);
  const collect = (ids: readonly string[]): string[] =>
    ids
      .map((id) => state.nodes[id])
      .filter((node): node is WorkflowNodeState =>
        Boolean(node && node.status === 'succeeded' && (node.output ?? '').length > 0),
      )
      .map((node) => `[${node.id}] ${node.output}`);
  const sinkOutputs = collect(sinks);
  if (sinkOutputs.length > 0) return sinkOutputs.join('\n');
  const anyOutputs = collect(definition.nodes.map((node) => node.id));
  return anyOutputs.join('\n');
}

export function isTerminalRunStatus(status: WorkflowRunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}
