import type { Usage } from '@loom/protocol';
import {
  collectDescendants,
  collectSubtree,
  getNode,
  resolveWorkflowLimits,
  type WorkflowDefinition,
  type WorkflowFailurePolicy,
} from './definition.ts';
import { renderWorkflowTemplate } from './expression.ts';
import {
  applyNodeInvalidation,
  buildWorkflowScope,
  cloneWorkflowState,
  type WorkflowRunState,
  type WorkflowRunStatus,
} from './state.ts';

/** 回退时的文件处理策略：subtree=撤销子树补丁；snapshot=恢复快照；none=不动文件。 */
export type WorkflowFilesMode = 'subtree' | 'snapshot' | 'none';

export interface WorkflowControlRequestBase {
  runId?: string;
}

export type WorkflowControlRequest =
  | (WorkflowControlRequestBase & { type: 'pause'; reason?: string })
  | (WorkflowControlRequestBase & { type: 'resume' })
  | (WorkflowControlRequestBase & { type: 'cancel'; reason?: string })
  | (WorkflowControlRequestBase & {
      type: 'skip';
      nodeId: string;
      reason?: string;
      autoResume?: boolean;
    })
  | (WorkflowControlRequestBase & {
      type: 'retry';
      nodeId: string;
      autoResume?: boolean;
    })
  | (WorkflowControlRequestBase & {
      type: 'rewind';
      toNode: string;
      /** 是否重跑目标节点本身（默认 true）；false 表示保留目标结果仅回退其后代。 */
      rerunTarget?: boolean;
      overrides?: Record<string, unknown>;
      autoResume?: boolean;
      files?: WorkflowFilesMode;
      snapshotSeq?: number;
      feedback?: string;
    })
  | (WorkflowControlRequestBase & {
      type: 'restore';
      toNode?: string;
      files?: WorkflowFilesMode;
      snapshotSeq?: number;
    })
  | (WorkflowControlRequestBase & {
      type: 'fork';
      newRunId?: string;
      fromNode?: string;
      rerunTarget?: boolean;
      overrides?: Record<string, unknown>;
      autoResume?: boolean;
      files?: WorkflowFilesMode;
      snapshotSeq?: number;
    });

export interface WorkflowControlResult {
  ok: boolean;
  action: string;
  runId: string;
  status?: WorkflowRunStatus;
  error?: string;
  nodeIds?: string[];
  files?: string[];
  conflicts?: string[];
  newRunId?: string;
  output?: string;
  usage?: Usage;
  rollbacks?: number;
  /** 回退后返还的授予额度 token 数（真实消耗台账不变）。 */
  refundedTokens?: number;
}

export interface WorkflowApprovalRequest {
  runId: string;
  action: string;
  nodeIds: string[];
  reason: string;
}

export interface WorkflowRewindPlan {
  nodeIds: string[];
  generation: number;
  feedback?: Record<string, string>;
}

/** rewind/retry 的失效节点集合与代次：只失效目标子树（rerunTarget=false 时不含目标本身）。 */
export function planRewindInvalidation(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  opts: { toNode: string; rerunTarget?: boolean; feedback?: string },
): WorkflowRewindPlan {
  const node = getNode(definition, opts.toNode);
  const includeTarget = opts.rerunTarget !== false;
  const nodeIds = includeTarget
    ? collectSubtree(definition, opts.toNode)
    : collectDescendants(definition, opts.toNode);
  const generation = state.generation + 1;
  const feedback = opts.feedback !== undefined ? { [node.id]: opts.feedback } : undefined;
  return {
    nodeIds,
    generation,
    ...(feedback ? { feedback } : {}),
  };
}

export interface WorkflowRollbackPlan {
  nodeIds: string[];
  generation: number;
  rollbacks: number;
  feedback?: Record<string, string>;
  retry: boolean;
}

/**
 * 自动回滚计划：节点失败时按 onFailure/limits 计算失效子树、代次、反馈与是否重跑。
 * 超过 maxRollbacks 或未配置 rollbackTo 时返回 null（不再回滚）。
 */
export function planAutoRollback(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  failedNodeId: string,
  policy: WorkflowFailurePolicy | undefined,
): WorkflowRollbackPlan | null {
  const rollbackTo = policy?.rollbackTo;
  if (rollbackTo === undefined) return null;
  const limits = resolveWorkflowLimits(definition.limits);
  const maxRollbacks = policy?.maxRollbacks ?? limits.maxRollbacks;
  if (state.rollbacks >= maxRollbacks) return null;
  const target = getNode(definition, rollbackTo);
  const failedNode = state.nodes[failedNodeId];
  const error = failedNode?.error ?? '节点执行失败';
  const invalidated = new Set<string>([
    ...collectSubtree(definition, target.id),
    ...collectSubtree(definition, failedNodeId),
  ]);
  const generation = state.generation + 1;
  const rollbacks = state.rollbacks + 1;
  const feedback: Record<string, string> = {};
  if (policy?.feedback !== undefined) {
    const scope = buildWorkflowScope(state, {
      failure: {
        nodeId: failedNodeId,
        error,
        output: failedNode?.output ?? '',
        attempt: failedNode?.attempts ?? 0,
      },
      attempt: failedNode?.attempts ?? 0,
      rollbacks,
      generation,
    });
    const rendered = renderWorkflowTemplate(policy.feedback, scope);
    feedback[target.id] = rendered;
    feedback[failedNodeId] = rendered;
  }
  return {
    nodeIds: [...invalidated],
    generation,
    rollbacks,
    ...(Object.keys(feedback).length > 0 ? { feedback } : {}),
    retry: policy?.retry !== false,
  };
}

/** 生成分叉运行状态：新 runId、合并输入覆盖、可选从某节点起回退重跑，且不影响源运行。 */
export function createForkState(
  source: WorkflowRunState,
  opts: {
    newRunId: string;
    overrides?: Record<string, unknown>;
    fromNode?: string;
    rerunTarget?: boolean;
    autoResume?: boolean;
    forkedFromSeq?: number;
  },
): WorkflowRunState {
  const state = cloneWorkflowState(source);
  state.runId = opts.newRunId;
  state.forkedFrom = { runId: source.runId, seq: opts.forkedFromSeq ?? 0 };
  if (opts.overrides) {
    state.inputs = { ...state.inputs, ...opts.overrides };
  }
  delete state.finishedAt;
  delete state.lastError;
  delete state.lastFailure;
  if (opts.fromNode !== undefined) {
    const plan = planRewindInvalidation(source.definition, state, {
      toNode: opts.fromNode,
      ...(opts.rerunTarget !== undefined ? { rerunTarget: opts.rerunTarget } : {}),
    });
    applyNodeInvalidation(state, plan.nodeIds, plan.generation, plan.feedback);
  }
  state.status = opts.autoResume ? 'running' : 'paused';
  return state;
}

/** 判断控制操作是否需要审批：受保护节点或涉及已执行不可逆副作用节点时。 */
export function evaluateControlApproval(
  definition: WorkflowDefinition,
  state: WorkflowRunState,
  request: WorkflowControlRequest,
  affectedNodeIds: readonly string[],
): WorkflowApprovalRequest | null {
  if (request.type === 'pause' || request.type === 'resume' || request.type === 'cancel') {
    return null;
  }
  const protectedNodes: string[] = [];
  const irreversibleNodes: string[] = [];
  for (const nodeId of affectedNodeIds) {
    const node = definition.nodes.find((item) => item.id === nodeId);
    if (!node) continue;
    if (node.protected) protectedNodes.push(nodeId);
    const nodeState = state.nodes[nodeId];
    const executed =
      nodeState !== undefined &&
      (nodeState.status === 'succeeded' || nodeState.status === 'failed' || nodeState.attempts > 0);
    if (node.irreversible && executed) irreversibleNodes.push(nodeId);
  }
  if (protectedNodes.length === 0 && irreversibleNodes.length === 0) return null;
  const reasons: string[] = [];
  if (protectedNodes.length > 0) reasons.push(`受保护节点 ${protectedNodes.join(', ')}`);
  if (irreversibleNodes.length > 0) reasons.push(`不可逆副作用节点 ${irreversibleNodes.join(', ')}`);
  return {
    runId: state.runId,
    action: request.type,
    nodeIds: [...new Set([...protectedNodes, ...irreversibleNodes])],
    reason: `工作流控制操作 ${request.type} 涉及${reasons.join('、')}，需要审批确认`,
  };
}

/** 控制操作影响的节点集合（用于审批与失效计算）。 */
export function affectedNodesForControl(
  definition: WorkflowDefinition,
  request: WorkflowControlRequest,
): string[] {
  switch (request.type) {
    case 'skip':
    case 'retry':
      return collectSubtree(definition, request.nodeId);
    case 'rewind':
      return request.rerunTarget === false
        ? collectDescendants(definition, request.toNode)
        : collectSubtree(definition, request.toNode);
    case 'restore':
      return request.toNode ? collectSubtree(definition, request.toNode) : [];
    case 'fork':
      if (!request.fromNode) return [];
      return request.rerunTarget === false
        ? collectDescendants(definition, request.fromNode)
        : collectSubtree(definition, request.fromNode);
    default:
      return [];
  }
}
