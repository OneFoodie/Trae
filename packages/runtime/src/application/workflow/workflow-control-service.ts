import type { PatchEngine } from '@loom/patch';
import {
  affectedNodesForControl,
  createForkState,
  evaluateControlApproval,
  planRewindInvalidation,
  type WorkflowApprovalRequest,
  type WorkflowControlRequest,
  type WorkflowControlResult,
  type WorkflowFilesMode,
} from '../../domain/harness/workflow/control.ts';
import { collectSubtree, getNode } from '../../domain/harness/workflow/definition.ts';
import type { WorkflowRunState } from '../../domain/harness/workflow/state.ts';
import type { WorkflowRunSummary, WorkflowScheduler } from './workflow-scheduler.ts';

export type WorkflowPatchBridge = Pick<
  PatchEngine,
  'findByTag' | 'previewUndo' | 'undoSet' | 'previewRestoreSnapshot' | 'restoreSnapshot'
>;

export interface WorkflowControlServiceDeps {
  scheduler: WorkflowScheduler;
  patch?: WorkflowPatchBridge;
  /** 控制操作审批（受保护节点/不可逆副作用节点）；缺省自动放行。 */
  approve?: (request: WorkflowApprovalRequest) => Promise<boolean>;
  /** 回退/重试时返还被失效节点的授予额度（仅 granted，不减少真实消耗台账）。 */
  refundQuota?: (tokens: number) => void;
  /** 分叉时创建子调度器；缺省使用 scheduler.fork，并通过 onForked 登记。 */
  createFork?: (state: WorkflowRunState) => WorkflowScheduler;
  onForked?: (scheduler: WorkflowScheduler) => void;
}

interface FilesPlan {
  ok: boolean;
  mode: WorkflowFilesMode;
  previewFiles: string[];
  conflicts: string[];
  checkpointIds?: string[];
  snapshotSeq?: number;
  error?: string;
}

interface FilesApplyResult {
  ok: boolean;
  restored: string[];
  conflicts: string[];
  error?: string;
}

/**
 * 工作流控制服务：串行化控制请求（single-flight），执行
 * preview → control.prepared（+影子备份）→ 补丁撤销/快照恢复 → control.applied → 恢复调度。
 * 文件冲突时原子失败：不写任何文件、不改变任何节点状态。
 */
export class WorkflowControlService {
  private queue: Promise<unknown> = Promise.resolve();
  private forkSeq = 0;

  constructor(private readonly deps: WorkflowControlServiceDeps) {}

  handle(request: WorkflowControlRequest): Promise<WorkflowControlResult> {
    const run = this.queue.then(
      () => this.execute(request),
      () => this.execute(request),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async execute(request: WorkflowControlRequest): Promise<WorkflowControlResult> {
    const scheduler = this.deps.scheduler;
    const action = request.type;
    let state: WorkflowRunState;
    try {
      state = scheduler.getState();
    } catch {
      return { ok: false, action, runId: scheduler.runId, error: '工作流尚未启动' };
    }
    if (request.runId !== undefined && request.runId !== scheduler.runId) {
      return {
        ok: false,
        action,
        runId: scheduler.runId,
        error: `runId 不匹配：期望 ${scheduler.runId}，收到 ${request.runId}`,
      };
    }
    if (request.type === 'pause') {
      scheduler.pause(request.reason);
      return { ok: true, action, runId: scheduler.runId, status: scheduler.getState().status };
    }
    if (request.type === 'cancel') {
      scheduler.cancel(request.reason);
      return { ok: true, action, runId: scheduler.runId, status: 'cancelled' };
    }
    if (request.type === 'resume') {
      const summary = await scheduler.resume();
      return this.summaryResult(action, summary);
    }
    if (request.type === 'skip') {
      return this.handleSkip(request, state);
    }
    if (request.type === 'retry') {
      return this.handleRetry(request, state);
    }
    if (request.type === 'rewind') {
      return this.handleRewind(request, state);
    }
    if (request.type === 'restore') {
      return this.handleRestore(request, state);
    }
    return this.handleFork(request, state);
  }

  private async authorize(
    request: WorkflowControlRequest,
    state: WorkflowRunState,
    affected: readonly string[],
  ): Promise<WorkflowControlResult | null> {
    const approval = evaluateControlApproval(state.definition, state, request, affected);
    if (!approval) return null;
    let approved = false;
    if (this.deps.approve) {
      try {
        approved = await this.deps.approve(approval);
      } catch {
        approved = false;
      }
    } else {
      approved = true;
    }
    if (approved) return null;
    return {
      ok: false,
      action: request.type,
      runId: state.runId,
      error: `控制操作未通过审批：${approval.reason}`,
      nodeIds: approval.nodeIds,
    };
  }

  private recordPrepared(
    action: string,
    runId: string,
    nodeIds: readonly string[],
    plan: FilesPlan,
  ): void {
    this.deps.scheduler.recordEvent({
      type: 'control.prepared',
      data: {
        action,
        runId,
        ...(nodeIds.length > 0 ? { nodeIds: [...nodeIds] } : {}),
        files: plan.previewFiles,
        conflicts: plan.conflicts,
        ...(plan.snapshotSeq !== undefined ? { snapshotSeq: plan.snapshotSeq } : {}),
      },
    });
  }

  private recordApplied(
    action: string,
    runId: string,
    ok: boolean,
    extra: {
      nodeIds?: readonly string[];
      files?: readonly string[];
      newRunId?: string;
      error?: string;
    } = {},
  ): void {
    this.deps.scheduler.recordEvent({
      type: 'control.applied',
      data: {
        action,
        runId,
        ok,
        ...(extra.nodeIds && extra.nodeIds.length > 0 ? { nodeIds: [...extra.nodeIds] } : {}),
        ...(extra.files && extra.files.length > 0 ? { files: [...extra.files] } : {}),
        ...(extra.newRunId ? { newRunId: extra.newRunId } : {}),
        ...(extra.error ? { error: extra.error } : {}),
      },
    });
  }

  private planFiles(
    runId: string,
    state: WorkflowRunState,
    mode: WorkflowFilesMode,
    nodeIds: readonly string[],
    snapshotSeq: number | undefined,
  ): FilesPlan {
    if (mode === 'none') {
      return { ok: true, mode, previewFiles: [], conflicts: [] };
    }
    const patch = this.deps.patch;
    if (!patch) {
      return {
        ok: false,
        mode,
        previewFiles: [],
        conflicts: [],
        error: '当前运行未配置 Patch 引擎，无法执行文件撤销/快照恢复',
      };
    }
    if (mode === 'snapshot') {
      if (snapshotSeq === undefined) {
        return {
          ok: false,
          mode,
          previewFiles: [],
          conflicts: [],
          error: '缺少快照序号 snapshotSeq（目标节点无快照记录）',
        };
      }
      const preview = patch.previewRestoreSnapshot(snapshotSeq);
      return {
        ok: preview.ok,
        mode,
        previewFiles: preview.files,
        conflicts: preview.conflicts,
        snapshotSeq,
        ...(preview.ok ? {} : { error: `文件冲突：${preview.conflicts.join(', ')}` }),
      };
    }
    const idSet = new Set<string>();
    for (const nodeId of nodeIds) {
      for (const id of patch.findByTag(`${runId}:${nodeId}`)) idSet.add(id);
    }
    const ids = [...idSet];
    const preview = patch.previewUndo(ids);
    return {
      ok: preview.ok,
      mode,
      previewFiles: preview.files,
      conflicts: preview.conflicts,
      checkpointIds: ids,
      ...(preview.ok ? {} : { error: `文件冲突：${preview.conflicts.join(', ')}` }),
    };
  }

  private executeFiles(plan: FilesPlan): FilesApplyResult {
    if (!plan.ok) {
      return {
        ok: false,
        restored: [],
        conflicts: plan.conflicts,
        ...(plan.error ? { error: plan.error } : {}),
      };
    }
    if (plan.mode === 'none') return { ok: true, restored: [], conflicts: [] };
    const patch = this.deps.patch;
    if (!patch) {
      return { ok: false, restored: [], conflicts: [], error: '未配置 Patch 引擎' };
    }
    const result =
      plan.mode === 'snapshot'
        ? patch.restoreSnapshot(plan.snapshotSeq ?? 0)
        : patch.undoSet(plan.checkpointIds ?? []);
    return {
      ok: result.ok,
      restored: result.restored,
      conflicts: result.conflicts,
      ...(result.ok ? {} : { error: `文件冲突：${result.conflicts.join(', ')}` }),
    };
  }

  private async resumeScheduler(): Promise<WorkflowRunSummary> {
    const scheduler = this.deps.scheduler;
    if (scheduler.getState().status !== 'running') {
      scheduler.recordEvent({ type: 'run.status', data: { status: 'running' } });
    }
    return scheduler.resume();
  }

  /** 汇总指定节点此前消耗的 token（用于回退时返还授予额度，真实台账不回退）。 */
  private nodeTokens(state: WorkflowRunState, nodeIds: readonly string[]): number {
    let tokens = 0;
    for (const nodeId of nodeIds) {
      const node = state.nodes[nodeId];
      if (!node) continue;
      tokens += node.usage.inputTokens + node.usage.outputTokens;
    }
    return tokens;
  }

  private summaryResult(action: string, summary: WorkflowRunSummary): WorkflowControlResult {
    return {
      ok: true,
      action,
      runId: summary.runId,
      status: summary.status,
      output: summary.output,
      usage: summary.usage,
      rollbacks: summary.rollbacks,
      ...(summary.error ? { error: summary.error } : {}),
    };
  }

  private async handleSkip(
    request: Extract<WorkflowControlRequest, { type: 'skip' }>,
    state: WorkflowRunState,
  ): Promise<WorkflowControlResult> {
    let node;
    try {
      node = getNode(state.definition, request.nodeId);
    } catch (err) {
      return {
        ok: false,
        action: 'skip',
        runId: state.runId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const nodeState = state.nodes[node.id];
    if (nodeState?.status === 'running') {
      return { ok: false, action: 'skip', runId: state.runId, error: `节点 ${node.id} 正在执行，请先暂停或取消` };
    }
    if (nodeState?.status === 'succeeded') {
      return { ok: false, action: 'skip', runId: state.runId, error: `节点 ${node.id} 已成功，无需跳过` };
    }
    const affected = affectedNodesForControl(state.definition, request);
    const denied = await this.authorize(request, state, affected);
    if (denied) return denied;
    const plan: FilesPlan = { ok: true, mode: 'none', previewFiles: [], conflicts: [] };
    this.recordPrepared('skip', state.runId, [node.id], plan);
    if (nodeState?.status !== 'skipped') {
      this.deps.scheduler.recordEvent({
        type: 'node.state',
        data: {
          nodeId: node.id,
          status: 'skipped',
          error: request.reason ?? '手动跳过',
          generation: nodeState?.generation ?? state.generation,
          attempts: nodeState?.attempts ?? 0,
        },
      });
    }
    this.recordApplied('skip', state.runId, true, { nodeIds: [node.id] });
    if (request.autoResume === false) {
      this.deps.scheduler.reopenPaused('跳过节点后等待恢复');
      return { ok: true, action: 'skip', runId: state.runId, status: 'paused', nodeIds: [node.id] };
    }
    const summary = await this.resumeScheduler();
    return { ...this.summaryResult('skip', summary), nodeIds: [node.id] };
  }

  private async handleRetry(
    request: Extract<WorkflowControlRequest, { type: 'retry' }>,
    state: WorkflowRunState,
  ): Promise<WorkflowControlResult> {
    let node;
    try {
      node = getNode(state.definition, request.nodeId);
    } catch (err) {
      return {
        ok: false,
        action: 'retry',
        runId: state.runId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const nodeState = state.nodes[node.id];
    if (nodeState?.status === 'running') {
      return { ok: false, action: 'retry', runId: state.runId, error: `节点 ${node.id} 正在执行` };
    }
    const affected = affectedNodesForControl(state.definition, request);
    const denied = await this.authorize(request, state, affected);
    if (denied) return denied;
    const plan = planRewindInvalidation(state.definition, state, {
      toNode: node.id,
      rerunTarget: true,
    });
    const filesPlan: FilesPlan = { ok: true, mode: 'none', previewFiles: [], conflicts: [] };
    this.recordPrepared('retry', state.runId, plan.nodeIds, filesPlan);
    this.deps.scheduler.abortNodes(plan.nodeIds);
    this.deps.scheduler.recordEvent({
      type: 'nodes.invalidated',
      data: {
        nodeIds: plan.nodeIds,
        generation: plan.generation,
        ...(plan.feedback ? { feedback: plan.feedback } : {}),
        reason: `手动重试节点 ${node.id}`,
      },
    });
    this.recordApplied('retry', state.runId, true, { nodeIds: plan.nodeIds });
    if (request.autoResume === false) {
      this.deps.scheduler.reopenPaused('重试节点后等待恢复');
      return { ok: true, action: 'retry', runId: state.runId, status: 'paused', nodeIds: plan.nodeIds };
    }
    const summary = await this.resumeScheduler();
    return { ...this.summaryResult('retry', summary), nodeIds: plan.nodeIds };
  }

  private async handleRewind(
    request: Extract<WorkflowControlRequest, { type: 'rewind' }>,
    state: WorkflowRunState,
  ): Promise<WorkflowControlResult> {
    let node;
    try {
      node = getNode(state.definition, request.toNode);
    } catch (err) {
      return {
        ok: false,
        action: 'rewind',
        runId: state.runId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const affected = affectedNodesForControl(state.definition, request);
    const denied = await this.authorize(request, state, affected);
    if (denied) return denied;
    const plan = planRewindInvalidation(state.definition, state, {
      toNode: node.id,
      ...(request.rerunTarget !== undefined ? { rerunTarget: request.rerunTarget } : {}),
      ...(request.feedback !== undefined ? { feedback: request.feedback } : {}),
    });
    const mode: WorkflowFilesMode = request.files ?? 'subtree';
    const snapshotSeq =
      request.snapshotSeq ?? (mode === 'snapshot' ? state.nodes[node.id]?.snapshotSeq : undefined);
    const filesPlan = this.planFiles(state.runId, state, mode, plan.nodeIds, snapshotSeq);
    this.recordPrepared('rewind', state.runId, plan.nodeIds, filesPlan);
    const filesResult = this.executeFiles(filesPlan);
    if (!filesResult.ok) {
      const error = filesResult.error ?? '文件冲突，回退已原子中止';
      this.recordApplied('rewind', state.runId, false, { nodeIds: plan.nodeIds, error });
      return {
        ok: false,
        action: 'rewind',
        runId: state.runId,
        error,
        nodeIds: plan.nodeIds,
        conflicts: filesResult.conflicts,
        files: [],
      };
    }
    const refundedTokens = this.nodeTokens(state, plan.nodeIds);
    if (request.overrides && Object.keys(request.overrides).length > 0) {
      this.deps.scheduler.recordEvent({
        type: 'inputs.updated',
        data: { inputs: request.overrides },
      });
    }
    this.deps.scheduler.abortNodes(plan.nodeIds);
    this.deps.scheduler.recordEvent({
      type: 'nodes.invalidated',
      data: {
        nodeIds: plan.nodeIds,
        generation: plan.generation,
        ...(plan.feedback ? { feedback: plan.feedback } : {}),
        reason: `回退到节点 ${node.id}`,
      },
    });
    if (refundedTokens > 0) this.deps.refundQuota?.(refundedTokens);
    this.recordApplied('rewind', state.runId, true, {
      nodeIds: plan.nodeIds,
      files: filesResult.restored,
    });
    if (request.autoResume === false) {
      this.deps.scheduler.reopenPaused('回退完成，等待恢复');
      return {
        ok: true,
        action: 'rewind',
        runId: state.runId,
        status: 'paused',
        nodeIds: plan.nodeIds,
        files: filesResult.restored,
        ...(refundedTokens > 0 ? { refundedTokens } : {}),
      };
    }
    const summary = await this.resumeScheduler();
    return {
      ...this.summaryResult('rewind', summary),
      nodeIds: plan.nodeIds,
      files: filesResult.restored,
      ...(refundedTokens > 0 ? { refundedTokens } : {}),
    };
  }

  private async handleRestore(
    request: Extract<WorkflowControlRequest, { type: 'restore' }>,
    state: WorkflowRunState,
  ): Promise<WorkflowControlResult> {
    let nodeIds: string[];
    if (request.toNode !== undefined) {
      try {
        getNode(state.definition, request.toNode);
      } catch (err) {
        return {
          ok: false,
          action: 'restore',
          runId: state.runId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      nodeIds = collectSubtree(state.definition, request.toNode);
    } else {
      nodeIds = state.definition.nodes.map((item) => item.id);
    }
    const affected = affectedNodesForControl(state.definition, request);
    const denied = await this.authorize(request, state, affected);
    if (denied) return denied;
    const mode: WorkflowFilesMode = request.files ?? 'subtree';
    const snapshotSeq =
      request.snapshotSeq ??
      (request.toNode !== undefined ? state.nodes[request.toNode]?.snapshotSeq : undefined);
    const filesPlan = this.planFiles(state.runId, state, mode, nodeIds, snapshotSeq);
    this.recordPrepared('restore', state.runId, nodeIds, filesPlan);
    const filesResult = this.executeFiles(filesPlan);
    if (!filesResult.ok) {
      const error = filesResult.error ?? '文件冲突，恢复已原子中止';
      this.recordApplied('restore', state.runId, false, { nodeIds, error });
      return {
        ok: false,
        action: 'restore',
        runId: state.runId,
        error,
        nodeIds,
        conflicts: filesResult.conflicts,
        files: [],
      };
    }
    this.recordApplied('restore', state.runId, true, {
      nodeIds,
      files: filesResult.restored,
    });
    return {
      ok: true,
      action: 'restore',
      runId: state.runId,
      status: state.status,
      nodeIds,
      files: filesResult.restored,
    };
  }

  private async handleFork(
    request: Extract<WorkflowControlRequest, { type: 'fork' }>,
    state: WorkflowRunState,
  ): Promise<WorkflowControlResult> {
    if (request.fromNode !== undefined) {
      try {
        getNode(state.definition, request.fromNode);
      } catch (err) {
        return {
          ok: false,
          action: 'fork',
          runId: state.runId,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    const newRunId = request.newRunId ?? `${state.runId}-fork-${++this.forkSeq}`;
    if (newRunId === state.runId) {
      return { ok: false, action: 'fork', runId: state.runId, error: '分叉 runId 不能与源运行相同' };
    }
    const affected = affectedNodesForControl(state.definition, request);
    const denied = await this.authorize(request, state, affected);
    if (denied) return denied;
    const mode: WorkflowFilesMode = request.files ?? 'none';
    const fileNodeIds =
      request.fromNode !== undefined
        ? affected
        : state.definition.nodes.map((item) => item.id);
    const snapshotSeq =
      request.snapshotSeq ??
      (mode === 'snapshot' && request.fromNode !== undefined
        ? state.nodes[request.fromNode]?.snapshotSeq
        : undefined);
    const filesPlan = this.planFiles(state.runId, state, mode, fileNodeIds, snapshotSeq);
    this.recordPrepared('fork', state.runId, affected, filesPlan);
    const filesResult = this.executeFiles(filesPlan);
    if (!filesResult.ok) {
      const error = filesResult.error ?? '文件冲突，分叉已原子中止';
      this.recordApplied('fork', state.runId, false, { nodeIds: affected, error });
      return {
        ok: false,
        action: 'fork',
        runId: state.runId,
        error,
        conflicts: filesResult.conflicts,
      };
    }
    const autoResume = request.autoResume !== false;
    const forkState = createForkState(state, {
      newRunId,
      autoResume,
      forkedFromSeq: this.deps.scheduler.currentSeq(),
      ...(request.overrides ? { overrides: request.overrides } : {}),
      ...(request.fromNode !== undefined ? { fromNode: request.fromNode } : {}),
      ...(request.rerunTarget !== undefined ? { rerunTarget: request.rerunTarget } : {}),
    });
    const child = this.deps.createFork
      ? this.deps.createFork(forkState)
      : this.deps.scheduler.fork(forkState);
    this.deps.onForked?.(child);
    this.recordApplied('fork', state.runId, true, {
      nodeIds: affected,
      files: filesResult.restored,
      newRunId,
    });
    if (!autoResume) {
      child.initialize();
      return {
        ok: true,
        action: 'fork',
        runId: state.runId,
        newRunId,
        status: 'paused',
        nodeIds: affected,
        files: filesResult.restored,
      };
    }
    const summary = await child.run();
    return {
      ...this.summaryResult('fork', summary),
      runId: state.runId,
      newRunId,
      nodeIds: affected,
      files: filesResult.restored,
    };
  }
}
