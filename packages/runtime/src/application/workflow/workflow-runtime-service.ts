import type { EventMap, EventType } from '@loom/protocol';
import type { PatchEngine } from '@loom/patch';
import type {
  LoadedSkill,
  RunWorkflowInput,
  WorkflowControlInput,
  WorkflowToolResult,
} from '@loom/tools';
import type { WorkflowApprovalRequest, WorkflowControlRequest, WorkflowControlResult } from '../../domain/harness/workflow/control.ts';
import {
  normalizeWorkflowDefinition,
  type WorkflowDefinition,
} from '../../domain/harness/workflow/definition.ts';
import {
  buildWorkflowOutput,
  replayWorkflowEvents,
  type WorkflowEvent,
  type WorkflowEventStore,
  type WorkflowRunState,
} from '../../domain/harness/workflow/state.ts';
import type { SubagentPool } from '../subagent-pool.ts';
import { WorkflowControlService } from './workflow-control-service.ts';
import { WorkflowNodeRunner } from './workflow-node-runner.ts';
import { WorkflowScheduler, type WorkflowRunSummary } from './workflow-scheduler.ts';

export interface WorkflowRuntimeServiceDeps {
  patch: PatchEngine;
  subagentPool: SubagentPool;
  store?: WorkflowEventStore;
  getShadowSeq: () => number;
  emit?: <T extends EventType>(type: T, data: EventMap[T]) => void;
  approve?: (request: WorkflowApprovalRequest) => Promise<boolean>;
  resolveWorkflow?: (workflowId: string) => WorkflowDefinition | undefined;
  /** 回退/自动回滚时返还授予额度（仅 granted，不减少真实消耗台账）。 */
  refundQuota?: (tokens: number) => void;
  now?: () => number;
}

export interface WorkflowRunOptions {
  skills?: ReadonlyMap<string, LoadedSkill>;
  signal?: AbortSignal;
}

interface SchedulerInit {
  definition: WorkflowDefinition;
  runId?: string;
  inputs?: Record<string, unknown>;
  initialState?: WorkflowRunState;
  skills?: ReadonlyMap<string, LoadedSkill>;
  depth?: number;
}

/**
 * 运行时工作流服务：管理多个运行（runId -> 调度器）、按需从事件存储恢复，
 * 并把 SDK 工具回调与协议事件总线接通。
 */
export class WorkflowRuntimeService {
  private readonly runner: WorkflowNodeRunner;
  private readonly runs = new Map<string, WorkflowScheduler>();
  private readonly controls = new Map<string, WorkflowControlService>();
  private seq = 0;

  constructor(private readonly deps: WorkflowRuntimeServiceDeps) {
    this.runner = new WorkflowNodeRunner({ subagentPool: deps.subagentPool });
  }

  async run(input: RunWorkflowInput, opts: WorkflowRunOptions = {}): Promise<WorkflowToolResult> {
    let definition: WorkflowDefinition;
    try {
      definition = normalizeWorkflowDefinition(input.definition);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, summary: `工作流定义无效：${message}`, error: message };
    }
    const now = this.deps.now ?? (() => Date.now());
    const runId = input.runId?.trim() || `wf-${now().toString(36)}-${++this.seq}`;
    if (this.runs.has(runId)) {
      const message = `runId 已存在: ${runId}`;
      return { ok: false, summary: message, runId, error: message };
    }
    if (this.deps.store?.loadEvents(runId).length) {
      const message = `事件存储中已存在同名运行: ${runId}`;
      return { ok: false, summary: message, runId, error: message };
    }
    const scheduler = this.createScheduler({
      definition,
      runId,
      ...(input.inputs ? { inputs: input.inputs } : {}),
      ...(opts.skills ? { skills: opts.skills } : {}),
    });
    this.registerScheduler(scheduler);
    const summary = await scheduler.run({
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return this.fromSummary(runId, summary);
  }

  async control(input: WorkflowControlInput): Promise<WorkflowToolResult> {
    const runId = input.runId.trim();
    const scheduler = this.ensureScheduler(runId);
    if (!scheduler) {
      const message = `找不到工作流运行: ${runId}`;
      return { ok: false, summary: message, runId, error: message };
    }
    const request = toControlRequest(input, runId);
    if ('error' in request) {
      return { ok: false, summary: request.error, runId, error: request.error };
    }
    const service = this.controlService(scheduler);
    const result = await service.handle(request);
    return fromControlResult(result);
  }

  getScheduler(runId: string): WorkflowScheduler | undefined {
    return this.runs.get(runId);
  }

  /** 获取运行摘要：内存中的运行或从事件存储按需恢复。 */
  getSummary(runId: string): WorkflowRunSummary | undefined {
    const scheduler = this.runs.get(runId) ?? this.ensureScheduler(runId);
    return scheduler?.summary();
  }

  listSummaries(): WorkflowRunSummary[] {
    const result: WorkflowRunSummary[] = [];
    for (const runId of this.listRunIds()) {
      const summary = this.getSummary(runId);
      if (summary) result.push(summary);
    }
    return result;
  }

  listRunIds(): string[] {
    const ids = new Set(this.runs.keys());
    for (const id of this.deps.store?.listRunIds() ?? []) ids.add(id);
    return [...ids].sort();
  }

  private createScheduler(init: SchedulerInit): WorkflowScheduler {
    return new WorkflowScheduler({
      definition: init.definition,
      ...(init.runId ? { runId: init.runId } : {}),
      ...(init.inputs ? { inputs: init.inputs } : {}),
      ...(this.deps.store ? { store: this.deps.store } : {}),
      ...(init.skills ? { skills: init.skills } : {}),
      ...(init.depth !== undefined ? { depth: init.depth } : {}),
      ...(init.initialState ? { initialState: init.initialState } : {}),
      executor: this.runner,
      emit: (event, state) => this.translate(event, state),
      now: this.deps.now ?? (() => Date.now()),
      getShadowSeq: this.deps.getShadowSeq,
      ...(this.deps.resolveWorkflow ? { resolveWorkflow: this.deps.resolveWorkflow } : {}),
      ...(this.deps.refundQuota ? { refundQuota: this.deps.refundQuota } : {}),
    });
  }

  private registerScheduler(scheduler: WorkflowScheduler): void {
    this.runs.set(scheduler.runId, scheduler);
    this.controls.delete(scheduler.runId);
  }

  private controlService(scheduler: WorkflowScheduler): WorkflowControlService {
    let service = this.controls.get(scheduler.runId);
    if (!service) {
      service = new WorkflowControlService({
        scheduler,
        patch: this.deps.patch,
        ...(this.deps.approve ? { approve: this.deps.approve } : {}),
        ...(this.deps.refundQuota ? { refundQuota: this.deps.refundQuota } : {}),
        onForked: (child) => {
          this.registerScheduler(child);
        },
      });
      this.controls.set(scheduler.runId, service);
    }
    return service;
  }

  /** 控制已持久化的运行：从事件存储重放构造调度器并登记。 */
  private ensureScheduler(runId: string): WorkflowScheduler | undefined {
    const existing = this.runs.get(runId);
    if (existing) return existing;
    if (!this.deps.store) return undefined;
    const events = this.deps.store.loadEvents(runId);
    if (events.length === 0) return undefined;
    const definition = this.deps.store.loadDefinition(runId) ?? replayWorkflowEvents(runId, events)?.definition;
    if (!definition) return undefined;
    const scheduler = this.createScheduler({ definition, runId });
    this.registerScheduler(scheduler);
    return scheduler;
  }

  private translate(event: WorkflowEvent, state: WorkflowRunState): void {
    const emit = this.deps.emit;
    if (!emit) return;
    switch (event.type) {
      case 'run.created':
        emit('workflow.started', {
          runId: state.runId,
          workflowId: state.workflowId,
          nodeCount: state.definition.nodes.length,
        });
        return;
      case 'node.state': {
        const node = state.nodes[event.data.nodeId];
        emit('workflow.node', {
          runId: state.runId,
          nodeId: event.data.nodeId,
          status: event.data.status,
          generation: node?.generation ?? event.data.generation ?? state.generation,
          attempts: event.data.attempts ?? node?.attempts ?? 0,
          ...(event.data.output !== undefined ? { output: event.data.output } : {}),
          ...(event.data.error !== undefined ? { error: event.data.error } : {}),
        });
        return;
      }
      case 'rollback':
        emit('workflow.rollback', {
          runId: state.runId,
          failedNode: event.data.failedNode,
          toNode: event.data.toNode,
          generation: event.data.generation,
          rollbacks: event.data.rollbacks,
        });
        return;
      case 'control.applied':
        emit('workflow.control', {
          runId: event.data.runId || state.runId,
          action: event.data.action,
          ok: event.data.ok,
          ...(event.data.nodeIds ? { nodeIds: event.data.nodeIds } : {}),
          ...(event.data.files ? { files: event.data.files } : {}),
          ...(event.data.error ? { error: event.data.error } : {}),
          ...(event.data.newRunId ? { newRunId: event.data.newRunId } : {}),
        });
        return;
      case 'run.finished':
        emit('workflow.finished', {
          runId: state.runId,
          status: event.data.status,
          output: buildWorkflowOutput(state),
          usage: event.data.usage,
          rollbacks: state.rollbacks,
          ...(event.data.reason ? { error: event.data.reason } : {}),
        });
        return;
      default:
        return;
    }
  }

  private fromSummary(runId: string, summary: WorkflowRunSummary): WorkflowToolResult {
    const statusLabel =
      summary.status === 'succeeded'
        ? '成功'
        : summary.status === 'failed'
          ? '失败'
          : summary.status === 'cancelled'
            ? '已取消'
            : '已暂停';
    const failedNodes = Object.values(summary.nodes).filter((node) => node.status === 'failed');
    const detail =
      failedNodes.length > 0
        ? `失败节点：${failedNodes.map((node) => `${node.id}(${node.error ?? '未知错误'})`).join('、')}`
        : '';
    const summaryText = `工作流 ${runId} ${statusLabel}（${Object.keys(summary.nodes).length} 节点，执行 ${summary.executions} 次，回滚 ${summary.rollbacks} 次）${detail ? `；${detail}` : ''}`;
    return {
      ok: summary.status === 'succeeded',
      summary: summaryText,
      runId,
      status: summary.status,
      output: summary.output,
      ...(summary.error ? { error: summary.error } : {}),
    };
  }
}

function fromControlResult(result: WorkflowControlResult): WorkflowToolResult {
  const extra: string[] = [];
  if (result.newRunId) extra.push(`新运行 ${result.newRunId}`);
  if (result.files && result.files.length > 0) extra.push(`文件 ${result.files.join(', ')}`);
  if (result.conflicts && result.conflicts.length > 0) extra.push(`冲突 ${result.conflicts.join(', ')}`);
  const summary = result.ok
    ? `控制操作 ${result.action} 成功${result.status ? `（状态 ${result.status}）` : ''}${extra.length > 0 ? `：${extra.join('；')}` : ''}`
    : `控制操作 ${result.action} 失败：${result.error ?? '未知错误'}${extra.length > 0 ? `（${extra.join('；')}）` : ''}`;
  return {
    ok: result.ok,
    summary,
    runId: result.runId,
    ...(result.newRunId ? { newRunId: result.newRunId } : {}),
    ...(result.status ? { status: result.status } : {}),
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.files ? { files: result.files } : {}),
    ...(result.conflicts ? { conflicts: result.conflicts } : {}),
    ...(result.nodeIds ? { nodeIds: result.nodeIds } : {}),
  };
}

function toControlRequest(
  input: WorkflowControlInput,
  runId: string,
): WorkflowControlRequest | { error: string } {
  const action = input.action;
  switch (action) {
    case 'pause':
      return { type: 'pause', runId, ...(input.reason ? { reason: input.reason } : {}) };
    case 'resume':
      return { type: 'resume', runId };
    case 'cancel':
      return { type: 'cancel', runId, ...(input.reason ? { reason: input.reason } : {}) };
    case 'skip': {
      if (!input.nodeId) return { error: 'skip 需要 nodeId' };
      return {
        type: 'skip',
        runId,
        nodeId: input.nodeId,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
      };
    }
    case 'retry': {
      if (!input.nodeId) return { error: 'retry 需要 nodeId' };
      return {
        type: 'retry',
        runId,
        nodeId: input.nodeId,
        ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
      };
    }
    case 'rewind': {
      const toNode = input.toNode ?? input.nodeId;
      if (!toNode) return { error: 'rewind 需要 toNode' };
      return {
        type: 'rewind',
        runId,
        toNode,
        ...(input.rerunTarget !== undefined ? { rerunTarget: input.rerunTarget } : {}),
        ...(input.overrides ? { overrides: input.overrides } : {}),
        ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
        ...(input.files ? { files: input.files } : {}),
        ...(input.snapshotSeq !== undefined ? { snapshotSeq: input.snapshotSeq } : {}),
        ...(input.feedback ? { feedback: input.feedback } : {}),
      };
    }
    case 'restore':
      return {
        type: 'restore',
        runId,
        ...(input.toNode ?? input.nodeId
          ? { toNode: (input.toNode ?? input.nodeId) as string }
          : {}),
        ...(input.files ? { files: input.files } : {}),
        ...(input.snapshotSeq !== undefined ? { snapshotSeq: input.snapshotSeq } : {}),
      };
    case 'fork':
      return {
        type: 'fork',
        runId,
        ...(input.newRunId ? { newRunId: input.newRunId } : {}),
        ...(input.fromNode ?? input.nodeId
          ? { fromNode: (input.fromNode ?? input.nodeId) as string }
          : {}),
        ...(input.rerunTarget !== undefined ? { rerunTarget: input.rerunTarget } : {}),
        ...(input.overrides ? { overrides: input.overrides } : {}),
        ...(input.autoResume !== undefined ? { autoResume: input.autoResume } : {}),
        ...(input.files ? { files: input.files } : {}),
        ...(input.snapshotSeq !== undefined ? { snapshotSeq: input.snapshotSeq } : {}),
      };
    default:
      return { error: `不支持的控制动作: ${String(action)}` };
  }
}
