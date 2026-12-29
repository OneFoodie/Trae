/** 工作流 DSL 定义与校验：纯领域模型，不依赖任何 IO/应用层。 */
export type WorkflowNodeType = 'agent' | 'branch' | 'map' | 'merge' | 'workflow-call';

export type WorkflowAgentProfile = 'explorer' | 'reviewer' | 'editor' | 'general';

export type WorkflowJoinMode = 'all' | 'any';

export interface WorkflowFailurePolicy {
  /** 失败时自动回退到的节点（含其全部后代将失效并重跑）。 */
  rollbackTo?: string;
  /** 允许的自动回滚次数上限（缺省取 limits.maxRollbacks，再缺省 1）。 */
  maxRollbacks?: number;
  /** 回滚后是否重试（默认 true）；false 表示只回退不重跑。 */
  retry?: boolean;
  /** 回滚反馈模板，可引用 {{failure.error}} / {{failure.nodeId}} / {{rollbacks}}。 */
  feedback?: string;
}

export interface WorkflowNode {
  id: string;
  type: WorkflowNodeType;
  name?: string;
  /** agent 任务模板 / map 项任务模板（可用 {{item}} / {{index}}）。 */
  task?: string;
  /** map 项列表表达式（数组）。 */
  items?: string;
  /** map 子任务模板（缺省回退 task）。 */
  itemTask?: string;
  /** map 项并发上限（受 limits.maxParallel 约束）。 */
  concurrency?: number;
  /** 汇聚模式：merge/join 节点默认 all，可设为 any。 */
  join?: WorkflowJoinMode;
  profile?: WorkflowAgentProfile;
  mode?: 'readonly' | 'general';
  paths?: string[];
  maxSteps?: number;
  /** 嵌套工作流（内联定义或通过 workflowId 从注册表解析）。 */
  workflow?: WorkflowDefinition;
  workflowId?: string;
  /** workflow-call 输入模板映射。 */
  inputs?: Record<string, string>;
  /** 节点入口条件；false 时直接跳过。 */
  when?: string;
  onFailure?: WorkflowFailurePolicy;
  /** 受保护节点：针对它的控制操作（rewind/retry/skip/fork）需审批。 */
  protected?: boolean;
  /** 不可逆副作用节点：回退/重跑需审批。 */
  irreversible?: boolean;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  /** 边条件表达式；缺省表示总是激活。 */
  when?: string;
  label?: string;
}

export interface WorkflowLimits {
  /** 节点执行次数上限（含重试与回滚重跑）。 */
  maxNodes?: number;
  /** 运行累计 token 上限（input + output）。 */
  maxTokens?: number;
  /** 运行墙钟时长上限（毫秒）。 */
  maxDurationMs?: number;
  /** 全局并行节点上限。 */
  maxParallel?: number;
  /** 单节点子代理步数上限。 */
  maxAgentSteps?: number;
  /** 自动回滚次数上限。 */
  maxRollbacks?: number;
  /** 嵌套 workflow-call 深度上限。 */
  maxDepth?: number;
  /** map 单节点最大展开项数。 */
  maxMapItems?: number;
}

export interface WorkflowDefinition {
  id: string;
  name?: string;
  version?: number;
  description?: string;
  inputs?: Record<string, unknown>;
  nodes: WorkflowNode[];
  edges?: WorkflowEdge[];
  limits?: WorkflowLimits;
  /** 入口节点 id；缺省为全部入度为 0 的节点。 */
  entry?: string[];
  onFailure?: WorkflowFailurePolicy;
}

export interface ResolvedWorkflowLimits {
  maxNodes: number;
  maxTokens: number | undefined;
  maxDurationMs: number | undefined;
  maxParallel: number;
  maxAgentSteps: number;
  maxRollbacks: number;
  maxDepth: number;
  maxMapItems: number;
}

export class WorkflowDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowDefinitionError';
  }
}

const NODE_TYPES = new Set<WorkflowNodeType>(['agent', 'branch', 'map', 'merge', 'workflow-call']);
const PROFILES = new Set<WorkflowAgentProfile>(['explorer', 'reviewer', 'editor', 'general']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, field: string, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new WorkflowDefinitionError(`缺少字段 ${field}`);
    return undefined;
  }
  if (typeof value !== 'string') throw new WorkflowDefinitionError(`字段 ${field} 必须是字符串`);
  return value;
}

function asNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkflowDefinitionError(`字段 ${field} 必须是数字`);
  }
  return value;
}

function asPositiveInt(value: unknown, field: string): number | undefined {
  const num = asNumber(value, field);
  if (num === undefined) return undefined;
  const floored = Math.floor(num);
  if (floored < 1) throw new WorkflowDefinitionError(`字段 ${field} 必须是正整数`);
  return floored;
}

function asNonNegativeInt(value: unknown, field: string): number | undefined {
  const num = asNumber(value, field);
  if (num === undefined) return undefined;
  const floored = Math.floor(num);
  if (floored < 0) throw new WorkflowDefinitionError(`字段 ${field} 不能为负数`);
  return floored;
}

function parseFailurePolicy(raw: unknown, field: string): WorkflowFailurePolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new WorkflowDefinitionError(`字段 ${field} 必须是对象`);
  const rollbackTo = asString(raw.rollbackTo, `${field}.rollbackTo`);
  const maxRollbacks = asNonNegativeInt(raw.maxRollbacks, `${field}.maxRollbacks`);
  const feedback = asString(raw.feedback, `${field}.feedback`);
  const retry = raw.retry === undefined ? undefined : Boolean(raw.retry);
  return {
    ...(rollbackTo !== undefined ? { rollbackTo } : {}),
    ...(maxRollbacks !== undefined ? { maxRollbacks } : {}),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(retry !== undefined ? { retry } : {}),
  };
}

function parseNode(raw: unknown, index: number): WorkflowNode {
  if (!isRecord(raw)) throw new WorkflowDefinitionError(`nodes[${index}] 必须是对象`);
  const id = asString(raw.id, `nodes[${index}].id`, true)!;
  if (id.trim().length === 0) throw new WorkflowDefinitionError(`nodes[${index}].id 不能为空`);
  const typeRaw = asString(raw.type, `nodes[${index}].type`, true)!;
  if (!NODE_TYPES.has(typeRaw as WorkflowNodeType)) {
    throw new WorkflowDefinitionError(`节点 ${id} 类型非法: ${typeRaw}`);
  }
  const type = typeRaw as WorkflowNodeType;
  const profileRaw = asString(raw.profile, `nodes[${index}].profile`);
  if (profileRaw !== undefined && !PROFILES.has(profileRaw as WorkflowAgentProfile)) {
    throw new WorkflowDefinitionError(`节点 ${id} profile 非法: ${profileRaw}`);
  }
  const modeRaw = asString(raw.mode, `nodes[${index}].mode`);
  if (modeRaw !== undefined && modeRaw !== 'readonly' && modeRaw !== 'general') {
    throw new WorkflowDefinitionError(`节点 ${id} mode 非法: ${modeRaw}`);
  }
  const joinRaw = asString(raw.join, `nodes[${index}].join`);
  if (joinRaw !== undefined && joinRaw !== 'all' && joinRaw !== 'any') {
    throw new WorkflowDefinitionError(`节点 ${id} join 非法: ${joinRaw}`);
  }
  const task = asString(raw.task, `nodes[${index}].task`);
  const items = asString(raw.items, `nodes[${index}].items`);
  const itemTask = asString(raw.itemTask, `nodes[${index}].itemTask`);
  const pathsRaw = raw.paths;
  let paths: string[] | undefined;
  if (pathsRaw !== undefined && pathsRaw !== null) {
    if (!Array.isArray(pathsRaw) || pathsRaw.some((item) => typeof item !== 'string')) {
      throw new WorkflowDefinitionError(`节点 ${id} paths 必须是字符串数组`);
    }
    paths = pathsRaw as string[];
  }
  let inputs: Record<string, string> | undefined;
  if (raw.inputs !== undefined && raw.inputs !== null) {
    if (!isRecord(raw.inputs)) throw new WorkflowDefinitionError(`节点 ${id} inputs 必须是对象`);
    inputs = {};
    for (const [key, value] of Object.entries(raw.inputs)) {
      if (typeof value !== 'string') {
        throw new WorkflowDefinitionError(`节点 ${id} inputs.${key} 必须是字符串模板`);
      }
      inputs[key] = value;
    }
  }
  let workflow: WorkflowDefinition | undefined;
  if (raw.workflow !== undefined && raw.workflow !== null) {
    workflow = normalizeWorkflowDefinition(raw.workflow);
  }
  const workflowId = asString(raw.workflowId, `nodes[${index}].workflowId`);
  if (type === 'agent' && (task === undefined || task.trim().length === 0)) {
    throw new WorkflowDefinitionError(`agent 节点 ${id} 缺少 task`);
  }
  if (type === 'map') {
    if (items === undefined || items.trim().length === 0) {
      throw new WorkflowDefinitionError(`map 节点 ${id} 缺少 items 表达式`);
    }
    const effectiveTask = itemTask ?? task;
    if (effectiveTask === undefined || effectiveTask.trim().length === 0) {
      throw new WorkflowDefinitionError(`map 节点 ${id} 缺少 itemTask/task`);
    }
  }
  if (type === 'workflow-call' && workflow === undefined && (workflowId === undefined || workflowId.trim().length === 0)) {
    throw new WorkflowDefinitionError(`workflow-call 节点 ${id} 需要 workflow 或 workflowId`);
  }
  const name = asString(raw.name, `nodes[${index}].name`);
  const when = asString(raw.when, `nodes[${index}].when`);
  const maxSteps = asPositiveInt(raw.maxSteps, `nodes[${index}].maxSteps`);
  const concurrency = asPositiveInt(raw.concurrency, `nodes[${index}].concurrency`);
  const onFailure = parseFailurePolicy(raw.onFailure, `nodes[${index}].onFailure`);
  return {
    id,
    type,
    ...(name !== undefined ? { name } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(items !== undefined ? { items } : {}),
    ...(itemTask !== undefined ? { itemTask } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(joinRaw !== undefined ? { join: joinRaw } : {}),
    ...(profileRaw !== undefined ? { profile: profileRaw as WorkflowAgentProfile } : {}),
    ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
    ...(workflowId !== undefined ? { workflowId } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(when !== undefined ? { when } : {}),
    ...(onFailure !== undefined ? { onFailure } : {}),
    ...(raw.protected === true ? { protected: true } : {}),
    ...(raw.irreversible === true ? { irreversible: true } : {}),
  };
}

/**
 * 校验并规范化工作流定义（支持来自工具 JSON 的原始对象）：
 * 校验节点/边引用、入口、失败策略引用与图无环性，并补齐默认字段。
 */
export function normalizeWorkflowDefinition(raw: unknown): WorkflowDefinition {
  if (!isRecord(raw)) throw new WorkflowDefinitionError('工作流定义必须是对象');
  const id = asString(raw.id, 'id', true)!.trim();
  if (id.length === 0) throw new WorkflowDefinitionError('工作流 id 不能为空');
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    throw new WorkflowDefinitionError('工作流至少需要一个节点');
  }
  const nodes = raw.nodes.map((node, index) => parseNode(node, index));
  const nodeIds = new Set<string>();
  for (const node of nodes) {
    if (nodeIds.has(node.id)) throw new WorkflowDefinitionError(`节点 id 重复: ${node.id}`);
    nodeIds.add(node.id);
  }
  const edges: WorkflowEdge[] = [];
  if (raw.edges !== undefined && raw.edges !== null) {
    if (!Array.isArray(raw.edges)) throw new WorkflowDefinitionError('edges 必须是数组');
    const edgeKeys = new Set<string>();
    raw.edges.forEach((edgeRaw, index) => {
      if (!isRecord(edgeRaw)) throw new WorkflowDefinitionError(`edges[${index}] 必须是对象`);
      const from = asString(edgeRaw.from, `edges[${index}].from`, true)!;
      const to = asString(edgeRaw.to, `edges[${index}].to`, true)!;
      if (!nodeIds.has(from)) throw new WorkflowDefinitionError(`边引用了不存在的节点: ${from}`);
      if (!nodeIds.has(to)) throw new WorkflowDefinitionError(`边引用了不存在的节点: ${to}`);
      if (from === to) throw new WorkflowDefinitionError(`不支持自环边: ${from} -> ${to}`);
      const key = `${from}->${to}`;
      if (edgeKeys.has(key)) throw new WorkflowDefinitionError(`重复的边: ${key}`);
      edgeKeys.add(key);
      const when = asString(edgeRaw.when, `edges[${index}].when`);
      const label = asString(edgeRaw.label, `edges[${index}].label`);
      edges.push({
        from,
        to,
        ...(when !== undefined ? { when } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    });
  }
  const entryRaw = raw.entry;
  let entry: string[] | undefined;
  if (entryRaw !== undefined && entryRaw !== null) {
    if (!Array.isArray(entryRaw) || entryRaw.some((item) => typeof item !== 'string')) {
      throw new WorkflowDefinitionError('entry 必须是字符串数组');
    }
    entry = entryRaw as string[];
    for (const nodeId of entry) {
      if (!nodeIds.has(nodeId)) throw new WorkflowDefinitionError(`entry 引用了不存在的节点: ${nodeId}`);
    }
  }
  const limitsRaw = raw.limits;
  let limits: WorkflowLimits | undefined;
  if (limitsRaw !== undefined && limitsRaw !== null) {
    if (!isRecord(limitsRaw)) throw new WorkflowDefinitionError('limits 必须是对象');
    limits = {
      ...(asPositiveInt(limitsRaw.maxNodes, 'limits.maxNodes') !== undefined
        ? { maxNodes: asPositiveInt(limitsRaw.maxNodes, 'limits.maxNodes')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxTokens, 'limits.maxTokens') !== undefined
        ? { maxTokens: asPositiveInt(limitsRaw.maxTokens, 'limits.maxTokens')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxDurationMs, 'limits.maxDurationMs') !== undefined
        ? { maxDurationMs: asPositiveInt(limitsRaw.maxDurationMs, 'limits.maxDurationMs')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxParallel, 'limits.maxParallel') !== undefined
        ? { maxParallel: asPositiveInt(limitsRaw.maxParallel, 'limits.maxParallel')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxAgentSteps, 'limits.maxAgentSteps') !== undefined
        ? { maxAgentSteps: asPositiveInt(limitsRaw.maxAgentSteps, 'limits.maxAgentSteps')! }
        : {}),
      ...(asNonNegativeInt(limitsRaw.maxRollbacks, 'limits.maxRollbacks') !== undefined
        ? { maxRollbacks: asNonNegativeInt(limitsRaw.maxRollbacks, 'limits.maxRollbacks')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxDepth, 'limits.maxDepth') !== undefined
        ? { maxDepth: asPositiveInt(limitsRaw.maxDepth, 'limits.maxDepth')! }
        : {}),
      ...(asPositiveInt(limitsRaw.maxMapItems, 'limits.maxMapItems') !== undefined
        ? { maxMapItems: asPositiveInt(limitsRaw.maxMapItems, 'limits.maxMapItems')! }
        : {}),
    };
  }
  const onFailure = parseFailurePolicy(raw.onFailure, 'onFailure');
  for (const node of nodes) {
    const policy = node.onFailure;
    if (policy?.rollbackTo !== undefined && !nodeIds.has(policy.rollbackTo)) {
      throw new WorkflowDefinitionError(`节点 ${node.id} onFailure.rollbackTo 引用了不存在的节点: ${policy.rollbackTo}`);
    }
  }
  if (onFailure?.rollbackTo !== undefined && !nodeIds.has(onFailure.rollbackTo)) {
    throw new WorkflowDefinitionError(`onFailure.rollbackTo 引用了不存在的节点: ${onFailure.rollbackTo}`);
  }
  const definition: WorkflowDefinition = {
    id,
    ...(asString(raw.name, 'name') !== undefined ? { name: asString(raw.name, 'name')! } : {}),
    ...(asNumber(raw.version, 'version') !== undefined
      ? { version: asNumber(raw.version, 'version')! }
      : {}),
    ...(asString(raw.description, 'description') !== undefined
      ? { description: asString(raw.description, 'description')! }
      : {}),
    ...(isRecord(raw.inputs) ? { inputs: { ...raw.inputs } } : {}),
    nodes,
    ...(edges.length > 0 ? { edges } : {}),
    ...(limits !== undefined ? { limits } : {}),
    ...(entry !== undefined ? { entry } : {}),
    ...(onFailure !== undefined ? { onFailure } : {}),
  };
  assertWorkflowAcyclic(definition);
  return definition;
}

/** 图必须无环：回退/重跑由控制层与 onFailure 语义承担，不通过环边表达。 */
export function assertWorkflowAcyclic(definition: WorkflowDefinition): void {
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  const adjacency = new Map<string, string[]>();
  for (const id of nodes.keys()) adjacency.set(id, []);
  for (const edge of definition.edges ?? []) {
    adjacency.get(edge.from)!.push(edge.to);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, trail: string[]): void => {
    const current = state.get(id);
    if (current === 'done') return;
    if (current === 'visiting') {
      throw new WorkflowDefinitionError(`工作流图存在环: ${[...trail, id].join(' -> ')}`);
    }
    state.set(id, 'visiting');
    for (const next of adjacency.get(id) ?? []) visit(next, [...trail, id]);
    state.set(id, 'done');
  };
  for (const id of nodes.keys()) visit(id, []);
}

export function resolveWorkflowLimits(limits: WorkflowLimits | undefined): ResolvedWorkflowLimits {
  return {
    maxNodes: limits?.maxNodes ?? 100,
    maxTokens: limits?.maxTokens,
    maxDurationMs: limits?.maxDurationMs,
    maxParallel: Math.max(1, Math.min(16, limits?.maxParallel ?? 4)),
    maxAgentSteps: Math.max(1, Math.min(12, limits?.maxAgentSteps ?? 6)),
    maxRollbacks: Math.max(0, Math.min(20, limits?.maxRollbacks ?? 1)),
    maxDepth: Math.max(1, Math.min(8, limits?.maxDepth ?? 4)),
    maxMapItems: Math.max(1, Math.min(200, limits?.maxMapItems ?? 50)),
  };
}

export function getNode(definition: WorkflowDefinition, nodeId: string): WorkflowNode {
  const node = definition.nodes.find((item) => item.id === nodeId);
  if (!node) throw new WorkflowDefinitionError(`未知节点: ${nodeId}`);
  return node;
}

export function incomingEdges(definition: WorkflowDefinition, nodeId: string): WorkflowEdge[] {
  return (definition.edges ?? []).filter((edge) => edge.to === nodeId);
}

export function outgoingEdges(definition: WorkflowDefinition, nodeId: string): WorkflowEdge[] {
  return (definition.edges ?? []).filter((edge) => edge.from === nodeId);
}

/** 入口节点：显式 entry 优先，缺省为所有入度为 0 的节点。 */
export function resolveEntryNodes(definition: WorkflowDefinition): string[] {
  if (definition.entry && definition.entry.length > 0) return [...definition.entry];
  const incoming = new Set((definition.edges ?? []).map((edge) => edge.to));
  return definition.nodes.filter((node) => !incoming.has(node.id)).map((node) => node.id);
}

/** 计算节点自身及全部后代（不含节点本身的结果由调用方过滤）。 */
export function collectDescendants(definition: WorkflowDefinition, nodeId: string): string[] {
  const adjacency = new Map<string, string[]>();
  for (const edge of definition.edges ?? []) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  const result = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (next === nodeId || result.has(next)) continue;
      result.add(next);
      queue.push(next);
    }
  }
  return [...result];
}

/** 节点子树（含节点自身）。 */
export function collectSubtree(definition: WorkflowDefinition, nodeId: string): string[] {
  return [nodeId, ...collectDescendants(definition, nodeId)];
}

/** 终端节点：没有出边的节点。 */
export function resolveSinkNodes(definition: WorkflowDefinition): string[] {
  const sources = new Set((definition.edges ?? []).map((edge) => edge.from));
  return definition.nodes.filter((node) => !sources.has(node.id)).map((node) => node.id);
}
