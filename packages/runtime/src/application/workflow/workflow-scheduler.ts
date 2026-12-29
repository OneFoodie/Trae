import type { Usage } from '@loom/protocol';
import type { LoadedSkill } from '@loom/tools';
import {
  outgoingEdges,
  resolveWorkflowLimits,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowFailurePolicy,
} from '../../domain/harness/workflow/definition.ts';
import { planAutoRollback } from '../../domain/harness/workflow/control.ts';
import {
  evaluateWorkflowExpression,
  renderWorkflowTemplate,
  resolveWorkflowValue,
} from '../../domain/harness/workflow/expression.ts';
import {
  applyWorkflowEvent,
  buildWorkflowOutput,
  buildWorkflowScope,
  cloneValue,
  cloneWorkflowState,
  computeTerminalStatus,
  evaluateNodeActivation,
  isTerminalRunStatus,
  replayWorkflowEvents,
  type WorkflowEvent,
  type WorkflowEventInput,
  type WorkflowEventStore,
  type WorkflowMapItemState,
  type WorkflowRunState,
  type WorkflowRunStatus,
} from '../../domain/harness/workflow/state.ts';
import type {
  WorkflowAgentRequest,
  WorkflowAgentResult,
  WorkflowNodeExecutor,
} from './workflow-node-runner.ts';

export interface WorkflowSchedulerDeps {
  definition: WorkflowDefinition;
  inputs?: Record<string, unknown>;
  runId?: string;
  store?: WorkflowEventStore;
  executor: WorkflowNodeExecutor;
  emit?: (event: WorkflowEvent, state: WorkflowRunState) => void;
  now?: () => number;
  /** 影子仓库当前检查点序号：用于在节点开始时记录快照点。 */
  getShadowSeq?: () => number;
  /** workflow-call 按 workflowId 解析定义。 */
  resolveWorkflow?: (workflowId: string) => WorkflowDefinition | undefined;
  /** 自动回滚时返还被失效节点的授予额度（仅 granted，不减少真实消耗台账）。 */
  refundQuota?: (tokens: number) => void;
  /** 嵌套工作流深度（根为 0）。 */
  depth?: number;
  /** 根工作流授予的最大嵌套深度（向下传递，取严格者）。 */
  maxDepth?: number;
  skills?: ReadonlyMap<string, LoadedSkill>;
  /** 分叉/恢复时以既有状态初始化（运行启动时写入 run.created 快照）。 */
  initialState?: WorkflowRunState;
}

export interface WorkflowNodeSummary {
  id: string;
  status: string;
  generation: number;
  attempts: number;
  output?: string;
  error?: string;
  feedback?: string;
  usage: Usage;
  steps: number;
  snapshotSeq?: number;
  items?: WorkflowMapItemState[];
}

export interface WorkflowRunSummary {
  runId: string;
  workflowId: string;
  status: WorkflowRunStatus;
  output: string;
  nodes: Record<string, WorkflowNodeSummary>;
  usage: Usage;
  rollbacks: number;
  executions: number;
  error?: string;
  forkedFrom?: { runId: string; seq: number };
}

interface ActiveExecution {
  controller: AbortController;
  promise: Promise<void>;
}

/**
 * 工作流调度器：事件驱动推进 DAG，负责就绪判定、并发上限、预算、map 展开、
 * 嵌套 workflow-call、自动回滚与暂停/恢复/取消。所有状态变化都通过 commit 事件完成，
 * 因而同一套归约逻辑同时支持实时执行与事件重放恢复。
 */
export class WorkflowScheduler {
  readonly runId: string;
  readonly definition: WorkflowDefinition;
  private readonly inputs: Record<string, unknown>;
  private readonly executor: WorkflowNodeExecutor;
  private readonly store: WorkflowEventStore | undefined;
  private readonly emitSink: ((event: WorkflowEvent, state: WorkflowRunState) => void) | undefined;
  private readonly now: () => number;
  private readonly getShadowSeq: (() => number) | undefined;
  private readonly resolveWorkflow: ((workflowId: string) => WorkflowDefinition | undefined) | undefined;
  private readonly refundQuota: ((tokens: number) => void) | undefined;
  private readonly depth: number;
  private readonly maxDepthLimit: number | undefined;
  private readonly skills: ReadonlyMap<string, LoadedSkill> | undefined;
  private state: WorkflowRunState | undefined;
  private nextSeq = 1;
  private started = false;
  private paused = false;
  private active = new Map<string, ActiveExecution>();
  private wake: (() => void) | undefined;
  private loopPromise: Promise<WorkflowRunSummary> | undefined;

  constructor(deps: WorkflowSchedulerDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.runId = deps.runId ?? `wf-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.executor = deps.executor;
    this.store = deps.store;
    this.emitSink = deps.emit;
    this.getShadowSeq = deps.getShadowSeq;
    this.resolveWorkflow = deps.resolveWorkflow;
    this.refundQuota = deps.refundQuota;
    this.depth = deps.depth ?? 0;
    this.maxDepthLimit = deps.maxDepth;
    this.skills = deps.skills;
    this.inputs = cloneValue({ ...(deps.inputs ?? {}) });
    this.definition = this.store?.loadDefinition(this.runId) ?? deps.definition;

    if (this.store) {
      const events = this.store.loadEvents(this.runId);
      if (events.length > 0) {
        const replayed = replayWorkflowEvents(this.runId, events);
        if (replayed) {
          this.state = replayed;
          this.started = true;
          this.nextSeq = events.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
          this.paused = replayed.status === 'paused';
        }
      }
    }
    if (!this.started && deps.initialState) {
      this.state = cloneWorkflowState(deps.initialState);
      this.state.runId = this.runId;
      this.state.definition = this.definition;
    }
  }

  getState(): WorkflowRunState {
    if (!this.state) throw new Error('工作流尚未启动');
    return this.state;
  }

  currentSeq(): number {
    return this.nextSeq - 1;
  }

  /** 记录并应用一个事件：归约状态 → 持久化 → 通知外部监听。 */
  recordEvent(input: WorkflowEventInput): WorkflowEvent {
    const event = { ...input, seq: this.nextSeq++, ts: this.now() } as WorkflowEvent;
    this.state = applyWorkflowEvent(this.state, this.runId, event);
    this.store?.append(this.runId, event);
    this.emitSink?.(event, this.state);
    return event;
  }

  /** 启动或恢复运行，直到终态/暂停/静默。 */
  async run(opts: { signal?: AbortSignal } = {}): Promise<WorkflowRunSummary> {
    if (opts.signal) {
      if (opts.signal.aborted) this.requestCancel('已中止');
      else {
        opts.signal.addEventListener(
          'abort',
          () => {
            this.requestCancel('已中止');
          },
          { once: true },
        );
      }
    }
    if (!this.started) {
      this.initialize();
    } else if (this.state) {
      if (isTerminalRunStatus(this.state.status)) return this.summary();
      if (!this.loopPromise) {
        if (this.state.status === 'paused') {
          this.paused = false;
          this.recordEvent({ type: 'run.status', data: { status: 'running' } });
        } else if (this.state.status === 'running') {
          // 崩溃恢复：上次中断时处于 running/ready 的节点重置后重跑，已完成节点直接复用。
          const stuck = Object.values(this.state.nodes).filter(
            (node) => node.status === 'running' || node.status === 'ready',
          );
          if (stuck.length > 0) {
            this.recordEvent({
              type: 'nodes.invalidated',
              data: {
                nodeIds: stuck.map((node) => node.id),
                generation: this.state.generation + 1,
                reason: '恢复运行重置未完成节点',
              },
            });
          }
        }
      }
    }
    if (this.loopPromise) {
      this.notify();
      return this.loopPromise;
    }
    this.paused = false;
    let loop: Promise<WorkflowRunSummary>;
    loop = this.pumpLoop().finally(() => {
      if (this.loopPromise === loop) this.loopPromise = undefined;
    });
    this.loopPromise = loop;
    return loop;
  }

  pause(reason?: string): void {
    if (!this.state || isTerminalRunStatus(this.state.status)) return;
    this.paused = true;
    if (this.state.status !== 'paused') {
      this.recordEvent({
        type: 'run.status',
        data: { status: 'paused', ...(reason ? { reason } : {}) },
      });
    }
    this.notify();
  }

  async resume(): Promise<WorkflowRunSummary> {
    if (!this.state) return this.run();
    if (isTerminalRunStatus(this.state.status)) return this.summary();
    if (!this.loopPromise) {
      this.paused = false;
      if (this.state.status !== 'running') {
        this.recordEvent({ type: 'run.status', data: { status: 'running' } });
      }
      return this.run();
    }
    this.paused = false;
    if (this.state.status === 'paused') {
      this.recordEvent({ type: 'run.status', data: { status: 'running' } });
    }
    this.notify();
    return this.loopPromise;
  }

  cancel(reason?: string): void {
    if (!this.state || isTerminalRunStatus(this.state.status)) return;
    this.paused = false;
    const text = reason ?? '已取消';
    for (const node of Object.values(this.state.nodes)) {
      if (node.status === 'running' || node.status === 'ready') {
        this.recordEvent({
          type: 'node.state',
          data: { nodeId: node.id, status: 'skipped', error: text },
        });
      }
    }
    this.abortActive();
    this.recordEvent({
      type: 'run.finished',
      data: { status: 'cancelled', reason: text, usage: this.state.usage },
    });
    this.notify();
  }

  /** 仅写入 run.created 与定义快照，不推进调度（用于分叉后暂停等待恢复的场景）。 */
  initialize(): void {
    if (this.started) return;
    const snapshot = this.state ? cloneWorkflowState(this.state) : undefined;
    const inputs = snapshot ? cloneValue(snapshot.inputs) : this.inputs;
    this.recordEvent({
      type: 'run.created',
      data: {
        definition: this.definition,
        inputs,
        ...(snapshot ? { snapshot } : {}),
        ...(snapshot?.forkedFrom ? { forkedFrom: snapshot.forkedFrom } : {}),
      },
    });
    this.started = true;
    this.store?.saveDefinition(this.runId, this.definition);
  }

  /** 将运行置为暂停（即使此前已终态，用于控制操作后等待手动恢复）。 */
  reopenPaused(reason?: string): void {
    this.paused = true;
    if (!this.state) {
      this.paused = true;
      return;
    }
    if (this.state.status !== 'paused') {
      this.recordEvent({
        type: 'run.status',
        data: { status: 'paused', ...(reason ? { reason } : {}) },
      });
    }
  }

  /** 中止指定节点的在途执行（回退/重试前调用，过期结果会按代次丢弃）。 */
  abortNodes(nodeIds: readonly string[]): void {
    for (const nodeId of nodeIds) {
      this.active.get(nodeId)?.controller.abort();
    }
  }

  /** 以既有状态分叉出新调度器（共享执行器/存储/事件出口），供控制服务使用。 */
  fork(state: WorkflowRunState): WorkflowScheduler {
    return new WorkflowScheduler({
      definition: state.definition,
      inputs: state.inputs,
      runId: state.runId,
      executor: this.executor,
      now: this.now,
      depth: this.depth,
      ...(this.maxDepthLimit !== undefined ? { maxDepth: this.maxDepthLimit } : {}),
      ...(this.store ? { store: this.store } : {}),
      ...(this.emitSink ? { emit: this.emitSink } : {}),
      ...(this.getShadowSeq ? { getShadowSeq: this.getShadowSeq } : {}),
      ...(this.resolveWorkflow ? { resolveWorkflow: this.resolveWorkflow } : {}),
      ...(this.refundQuota ? { refundQuota: this.refundQuota } : {}),
      ...(this.skills ? { skills: this.skills } : {}),
      initialState: state,
    });
  }

  summary(): WorkflowRunSummary {
    const state = this.state;
    if (!state) {
      return {
        runId: this.runId,
        workflowId: this.definition.id,
        status: 'failed',
        output: '',
        nodes: {},
        usage: { inputTokens: 0, outputTokens: 0 },
        rollbacks: 0,
        executions: 0,
        error: '工作流尚未启动',
      };
    }
    const nodes: Record<string, WorkflowNodeSummary> = {};
    for (const [id, node] of Object.entries(state.nodes)) {
      nodes[id] = {
        id,
        status: node.status,
        generation: node.generation,
        attempts: node.attempts,
        usage: { ...node.usage },
        steps: node.steps,
        ...(node.output !== undefined ? { output: node.output } : {}),
        ...(node.error !== undefined ? { error: node.error } : {}),
        ...(node.feedback !== undefined ? { feedback: node.feedback } : {}),
        ...(node.snapshotSeq !== undefined ? { snapshotSeq: node.snapshotSeq } : {}),
        ...(node.items ? { items: node.items.map((item) => ({ ...item })) } : {}),
      };
    }
    return {
      runId: state.runId,
      workflowId: state.workflowId,
      status: state.status,
      output: buildWorkflowOutput(state),
      nodes,
      usage: { ...state.usage },
      rollbacks: state.rollbacks,
      executions: state.executions,
      ...(state.lastError !== undefined ? { error: state.lastError } : {}),
      ...(state.forkedFrom ? { forkedFrom: { ...state.forkedFrom } } : {}),
    };
  }

  private notify(): void {
    const wake = this.wake;
    if (wake) {
      this.wake = undefined;
      wake();
    }
  }

  private waitForProgress(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }

  private abortActive(): void {
    for (const execution of this.active.values()) execution.controller.abort();
  }

  private async pumpLoop(): Promise<WorkflowRunSummary> {
    try {
      while (true) {
        const state = this.state;
        if (!state) break;
        if (isTerminalRunStatus(state.status)) break;
        if (!this.paused) {
          try {
            this.advance();
          } catch (err) {
            this.finishRun('failed', err instanceof Error ? err.message : String(err));
          }
        }
        const current = this.state;
        if (!current || isTerminalRunStatus(current.status)) break;
        const terminal = computeTerminalStatus(current);
        if (terminal) {
          this.finishRun(terminal);
          break;
        }
        if (this.paused && this.active.size === 0) break;
        if (this.active.size === 0) {
          if (this.paused) break;
          // 防御：没有活跃任务也没有终态时，将无法触发的 pending 节点标为跳过后再判定。
          const pending = Object.values(current.nodes).filter(
            (node) => node.status === 'pending' || node.status === 'ready',
          );
          if (pending.length > 0) {
            for (const node of pending) {
              this.recordEvent({
                type: 'node.state',
                data: { nodeId: node.id, status: 'skipped', error: '无可用前驱或入口' },
              });
            }
            continue;
          }
          this.finishRun('failed', '没有可执行节点');
          break;
        }
        await this.waitForProgress();
      }
    } finally {
      if (this.state && isTerminalRunStatus(this.state.status)) this.abortActive();
    }
    return this.summary();
  }

  private advance(): void {
    let changed = true;
    let guard = 0;
    while (changed && guard++ < 5000) {
      changed = false;
      const state = this.state;
      if (!state || state.status !== 'running') return;
      const limits = resolveWorkflowLimits(this.definition.limits);
      if (this.checkBudget(limits)) return;
      for (const nodeDef of this.definition.nodes) {
        const nodeState = state.nodes[nodeDef.id];
        if (!nodeState || nodeState.status !== 'pending') continue;
        const activation = evaluateNodeActivation(this.definition, state, nodeDef.id);
        if (activation.action === 'wait') continue;
        if (activation.action === 'skip') {
          this.recordEvent({
            type: 'node.state',
            data: { nodeId: nodeDef.id, status: 'skipped', error: activation.reason },
          });
          changed = true;
          continue;
        }
        if (nodeDef.when !== undefined && nodeDef.when.trim().length > 0) {
          const scope = buildWorkflowScope(state, { attempt: nodeState.attempts + 1 });
          const gate = Boolean(evaluateWorkflowExpression(nodeDef.when, scope));
          if (!gate) {
            this.recordEvent({
              type: 'node.state',
              data: { nodeId: nodeDef.id, status: 'skipped', error: '节点入口条件未满足' },
            });
            changed = true;
            continue;
          }
        }
        if (nodeDef.type === 'branch' || nodeDef.type === 'merge') {
          this.succeedControlNode(nodeDef, activation.activeSources);
          changed = true;
          continue;
        }
        if (this.active.size >= limits.maxParallel) continue;
        if (state.executions >= limits.maxNodes) {
          this.finishRun('failed', `节点执行次数超出预算（${limits.maxNodes}）`);
          return;
        }
        this.startNodeExecution(nodeDef);
        changed = true;
      }
    }
  }

  private checkBudget(limits: ReturnType<typeof resolveWorkflowLimits>): boolean {
    const state = this.state;
    if (!state) return true;
    if (
      limits.maxTokens !== undefined &&
      state.usage.inputTokens + state.usage.outputTokens > limits.maxTokens
    ) {
      this.finishRun(
        'failed',
        `token 预算超限：${state.usage.inputTokens + state.usage.outputTokens} > ${limits.maxTokens}`,
      );
      return true;
    }
    if (limits.maxDurationMs !== undefined && this.now() - state.startedAt > limits.maxDurationMs) {
      this.finishRun(
        'failed',
        `运行时长预算超限：${this.now() - state.startedAt}ms > ${limits.maxDurationMs}ms`,
      );
      return true;
    }
    return false;
  }

  private succeedControlNode(nodeDef: WorkflowNode, activeSources: readonly string[]): void {
    const state = this.state!;
    const nodeState = state.nodes[nodeDef.id]!;
    let output = '';
    if (nodeDef.type === 'merge') {
      const join = nodeDef.join ?? 'all';
      if (join === 'any') {
        const picked =
          activeSources.find((id) => (state.nodes[id]?.output ?? '').length > 0) ?? activeSources[0];
        output = picked ? state.nodes[picked]?.output ?? '' : '';
      } else {
        output = activeSources
          .map((id) => ({ id, output: state.nodes[id]?.output ?? '' }))
          .filter((entry) => entry.output.length > 0)
          .map((entry) => `[${entry.id}] ${entry.output}`)
          .join('\n');
      }
    }
    const generation = nodeState.generation || state.generation;
    this.recordEvent({
      type: 'node.state',
      data: {
        nodeId: nodeDef.id,
        status: 'succeeded',
        generation,
        attempts: nodeState.attempts + 1,
        output,
      },
    });
    this.recordEdgeDecisions(nodeDef.id, generation);
  }

  private recordEdgeDecisions(nodeId: string, generation: number): void {
    const state = this.state;
    if (!state) return;
    const scope = buildWorkflowScope(state);
    for (const edge of outgoingEdges(this.definition, nodeId)) {
      let taken = true;
      if (edge.when !== undefined && edge.when.trim().length > 0) {
        try {
          taken = Boolean(evaluateWorkflowExpression(edge.when, scope));
        } catch {
          taken = false;
        }
      }
      this.recordEvent({
        type: 'edge.decision',
        data: { from: edge.from, to: edge.to, taken, generation },
      });
    }
  }

  private startNodeExecution(nodeDef: WorkflowNode): void {
    const state = this.state!;
    const limits = resolveWorkflowLimits(this.definition.limits);
    const nodeState = state.nodes[nodeDef.id]!;
    const attempt = nodeState.attempts + 1;
    const generation = nodeState.generation || state.generation;
    const snapshotSeq = this.getShadowSeq?.();
    this.recordEvent({
      type: 'node.state',
      data: {
        nodeId: nodeDef.id,
        status: 'running',
        attempts: attempt,
        generation,
        incrementExecution: true,
        ...(snapshotSeq !== undefined ? { snapshotSeq } : {}),
      },
    });
    const controller = new AbortController();
    let execution: Promise<WorkflowAgentResult>;
    try {
      execution = this.executeNode(nodeDef, attempt, generation, limits, controller.signal);
    } catch (err) {
      execution = Promise.resolve({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const promise = execution
      .then((result) => {
        this.finishNodeExecution(nodeDef, attempt, generation, result);
      })
      .catch((err) => {
        this.finishNodeExecution(nodeDef, attempt, generation, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.active.delete(nodeDef.id);
        this.notify();
      });
    this.active.set(nodeDef.id, { controller, promise });
  }

  private async executeNode(
    nodeDef: WorkflowNode,
    attempt: number,
    generation: number,
    limits: ReturnType<typeof resolveWorkflowLimits>,
    signal: AbortSignal,
  ): Promise<WorkflowAgentResult> {
    const state = this.state!;
    const nodeState = state.nodes[nodeDef.id]!;
    const scope = buildWorkflowScope(state, {
      attempt,
      generation,
      ...(nodeState.feedback !== undefined ? { feedback: nodeState.feedback } : {}),
    });
    if (nodeDef.type === 'workflow-call') {
      return this.executeWorkflowCall(nodeDef, attempt, scope, limits, signal);
    }
    if (nodeDef.type === 'map') {
      return this.executeMapNode(nodeDef, attempt, generation, scope, limits, signal);
    }
    return this.executeAgentNode(nodeDef, attempt, generation, scope, limits, nodeState.feedback, signal);
  }

  private async executeAgentNode(
    nodeDef: WorkflowNode,
    attempt: number,
    generation: number,
    scope: Record<string, unknown>,
    limits: ReturnType<typeof resolveWorkflowLimits>,
    feedback: string | undefined,
    signal: AbortSignal,
    overrides: { task?: string; item?: unknown; index?: number; tagSuffix?: string } = {},
  ): Promise<WorkflowAgentResult> {
    const task =
      overrides.task ??
      renderWorkflowTemplate(nodeDef.task ?? '', {
        ...scope,
        ...(overrides.item !== undefined ? { item: overrides.item } : {}),
        ...(overrides.index !== undefined ? { index: overrides.index } : {}),
      });
    if (task.trim().length === 0) {
      return { ok: false, error: `节点 ${nodeDef.id} 任务模板为空` };
    }
    const request: WorkflowAgentRequest = {
      runId: this.runId,
      workflowId: this.definition.id,
      nodeId: nodeDef.id,
      nodeType: nodeDef.type === 'map' ? 'map' : 'agent',
      attempt,
      generation,
      task,
      ...(overrides.item !== undefined ? { item: overrides.item } : {}),
      ...(overrides.index !== undefined ? { index: overrides.index } : {}),
      ...(nodeDef.profile ? { profile: nodeDef.profile } : {}),
      ...(nodeDef.mode ? { mode: nodeDef.mode } : {}),
      ...(nodeDef.paths ? { paths: nodeDef.paths } : {}),
      maxSteps: nodeDef.maxSteps ?? limits.maxAgentSteps,
      ...(feedback ? { feedback } : {}),
      tag: `${this.runId}:${nodeDef.id}:${attempt}${overrides.tagSuffix ?? ''}`,
      signal,
      ...(this.skills ? { skills: this.skills } : {}),
    };
    return this.executor.execute(request);
  }

  private async executeWorkflowCall(
    nodeDef: WorkflowNode,
    attempt: number,
    scope: Record<string, unknown>,
    limits: ReturnType<typeof resolveWorkflowLimits>,
    signal: AbortSignal,
  ): Promise<WorkflowAgentResult> {
    const nested =
      nodeDef.workflow ??
      (nodeDef.workflowId ? this.resolveWorkflow?.(nodeDef.workflowId) : undefined);
    if (!nested) {
      return { ok: false, error: `找不到嵌套工作流: ${nodeDef.workflowId ?? '(未定义)'}` };
    }
    const effectiveMaxDepth = this.maxDepthLimit ?? limits.maxDepth;
    if (this.depth + 1 > effectiveMaxDepth) {
      return { ok: false, error: `嵌套工作流深度超出上限（${effectiveMaxDepth}）` };
    }
    const childInputs: Record<string, unknown> = {};
    for (const [key, template] of Object.entries(nodeDef.inputs ?? {})) {
      childInputs[key] = renderWorkflowTemplate(template, scope);
    }
    const childRunId = `${this.runId}.n-${nodeDef.id}-a${attempt}`;
    const child = new WorkflowScheduler({
      definition: nested,
      inputs: childInputs,
      runId: childRunId,
      executor: this.executor,
      now: this.now,
      depth: this.depth + 1,
      maxDepth: effectiveMaxDepth,
      ...(this.store ? { store: this.store } : {}),
      ...(this.emitSink ? { emit: this.emitSink } : {}),
      ...(this.getShadowSeq ? { getShadowSeq: this.getShadowSeq } : {}),
      ...(this.resolveWorkflow ? { resolveWorkflow: this.resolveWorkflow } : {}),
      ...(this.refundQuota ? { refundQuota: this.refundQuota } : {}),
      ...(this.skills ? { skills: this.skills } : {}),
    });
    const onAbort = (): void => {
      child.cancel('父工作流中止');
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      const summary = await child.run();
      const ok = summary.status === 'succeeded';
      return {
        ok,
        output: summary.output,
        ...(ok ? {} : { error: summary.error ?? `嵌套工作流失败（${summary.status}）` }),
        usage: { ...summary.usage },
        steps: summary.executions,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async executeMapNode(
    nodeDef: WorkflowNode,
    attempt: number,
    generation: number,
    scope: Record<string, unknown>,
    limits: ReturnType<typeof resolveWorkflowLimits>,
    signal: AbortSignal,
  ): Promise<WorkflowAgentResult> {
    const resolved = resolveWorkflowValue(nodeDef.items ?? '', scope);
    if (!Array.isArray(resolved)) {
      return { ok: false, error: `map 节点 ${nodeDef.id} 的 items 必须解析为数组` };
    }
    if (resolved.length > limits.maxMapItems) {
      return {
        ok: false,
        error: `map 节点 ${nodeDef.id} 项数 ${resolved.length} 超出上限 ${limits.maxMapItems}`,
      };
    }
    const itemTemplate = nodeDef.itemTask ?? nodeDef.task ?? '';
    const join = nodeDef.join ?? 'all';
    const items: unknown[] = resolved;
    if (items.length === 0) {
      return join === 'all'
        ? { ok: true, output: '[]', items: [], steps: 0, usage: { inputTokens: 0, outputTokens: 0 } }
        : { ok: false, error: 'map 节点没有可执行项', items: [] };
    }
    const concurrency = Math.max(
      1,
      Math.min(limits.maxParallel, nodeDef.concurrency ?? limits.maxParallel, items.length),
    );
    const itemStates: WorkflowMapItemState[] = items.map((_, index) => ({
      index,
      status: 'pending',
    }));
    const results = new Array<WorkflowAgentResult | undefined>(items.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) break;
        if (signal.aborted) {
          itemStates[index] = { index, status: 'skipped', error: '已中止' };
          continue;
        }
        itemStates[index] = { index, status: 'running' };
        const item = items[index];
        const result = await this.executeAgentNode(
          nodeDef,
          attempt,
          generation,
          scope,
          limits,
          undefined,
          signal,
          {
            task: renderWorkflowTemplate(itemTemplate, { ...scope, item, index }),
            item,
            index,
            tagSuffix: `:${index}`,
          },
        );
        results[index] = result;
        itemStates[index] = result.ok
          ? { index, status: 'succeeded', output: result.output ?? '' }
          : { index, status: 'failed', error: result.error ?? '执行失败' };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const defined = results.filter((result): result is WorkflowAgentResult => result !== undefined);
    const finalItems = itemStates.map((item) => ({ ...item }));
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let steps = 0;
    for (const result of defined) {
      usage.inputTokens += result.usage?.inputTokens ?? 0;
      usage.outputTokens += result.usage?.outputTokens ?? 0;
      steps += result.steps ?? 0;
    }
    const ok = join === 'all' ? defined.length === items.length && defined.every((r) => r.ok) : defined.some((r) => r.ok);
    const outputs = itemStates
      .filter((item) => item.status === 'succeeded')
      .map((item) => item.output ?? '');
    if (!ok) {
      const failure = defined.find((result) => !result.ok);
      return {
        ok: false,
        error: failure?.error ?? 'map 节点执行失败',
        items: finalItems,
        usage,
        steps,
      };
    }
    return {
      ok: true,
      output: JSON.stringify(outputs),
      items: finalItems,
      usage,
      steps,
    };
  }

  private finishNodeExecution(
    nodeDef: WorkflowNode,
    attempt: number,
    generation: number,
    result: WorkflowAgentResult,
  ): void {
    const state = this.state;
    if (!state) return;
    if (state.status === 'cancelled' || state.status === 'succeeded' || state.status === 'failed') {
      return;
    }
    const nodeState = state.nodes[nodeDef.id];
    if (!nodeState || nodeState.generation !== generation) return;
    const usage = result.usage ?? { inputTokens: 0, outputTokens: 0 };
    if (usage.inputTokens > 0 || usage.outputTokens > 0) {
      this.recordEvent({
        type: 'usage',
        data: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
      });
    }
    if (result.ok) {
      this.recordEvent({
        type: 'node.state',
        data: {
          nodeId: nodeDef.id,
          status: 'succeeded',
          generation,
          attempts: attempt,
          output: result.output ?? '',
          usage,
          steps: result.steps ?? nodeState.steps,
          ...(result.items ? { items: result.items } : {}),
        },
      });
      this.recordEdgeDecisions(nodeDef.id, generation);
      return;
    }
    const error = result.error ?? '节点执行失败';
    this.recordEvent({
      type: 'node.state',
      data: {
        nodeId: nodeDef.id,
        status: 'failed',
        generation,
        attempts: attempt,
        error,
        usage,
        steps: result.steps ?? nodeState.steps,
        ...(result.items ? { items: result.items } : {}),
      },
    });
    this.handleNodeFailure(nodeDef, error);
  }

  private handleNodeFailure(nodeDef: WorkflowNode, error: string): void {
    const state = this.state;
    if (!state) return;
    const policy: WorkflowFailurePolicy | undefined = nodeDef.onFailure ?? this.definition.onFailure;
    const plan = planAutoRollback(this.definition, state, nodeDef.id, policy);
    if (!plan) return;
    let refunded = 0;
    for (const nodeId of plan.nodeIds) {
      const node = state.nodes[nodeId];
      if (!node) continue;
      refunded += node.usage.inputTokens + node.usage.outputTokens;
    }
    this.recordEvent({
      type: 'rollback',
      data: {
        failedNode: nodeDef.id,
        toNode: policy?.rollbackTo ?? nodeDef.id,
        generation: plan.generation,
        rollbacks: plan.rollbacks,
        nodeIds: plan.nodeIds,
        ...(plan.feedback ? { feedback: plan.feedback } : {}),
        reason: `节点 ${nodeDef.id} 失败自动回滚`,
        error,
      },
    });
    if (refunded > 0) this.refundQuota?.(refunded);
    if (!plan.retry) {
      this.paused = true;
      if (this.state && this.state.status !== 'paused') {
        this.recordEvent({
          type: 'run.status',
          data: { status: 'paused', reason: '自动回滚后按策略暂停' },
        });
      }
    }
  }

  private finishRun(status: WorkflowRunStatus, reason?: string): void {
    const state = this.state;
    if (!state || isTerminalRunStatus(state.status)) return;
    let finalReason = reason;
    if (finalReason === undefined && status === 'failed') {
      const failed = Object.values(state.nodes).find((node) => node.status === 'failed');
      if (failed) finalReason = `节点 ${failed.id} 失败：${failed.error ?? '未知错误'}`;
    }
    this.recordEvent({
      type: 'run.status',
      data: { status, ...(finalReason ? { reason: finalReason } : {}) },
    });
    this.recordEvent({
      type: 'run.finished',
      data: {
        status,
        ...(finalReason ? { reason: finalReason } : {}),
        usage: { ...(this.state?.usage ?? { inputTokens: 0, outputTokens: 0 }) },
      },
    });
    if (status !== 'succeeded') this.abortActive();
  }

  private requestCancel(reason: string): void {
    this.cancel(reason);
    this.notify();
  }
}
