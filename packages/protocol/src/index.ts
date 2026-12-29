export type SideEffect = 'read' | 'write' | 'exec' | 'network';

/** 访问权限模式：manual 手动审批 / auto AI 审核必要时询问 / full 完全访问免审批。 */
export type AccessMode = 'manual' | 'auto' | 'full';

export type SessionState =
  | 'idle'
  | 'thinking'
  | 'streaming'
  | 'tool_running'
  | 'awaiting_approval'
  | 'awaiting_user'
  | 'review';

export type PolicyDecision = 'allow' | 'ask' | 'deny';

export interface ToolCall {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'code'; path: string; startLine?: number; text: string };

export interface ArtifactRef {
  id: string;
  bytes: number;
  summary: string;
}

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileEditSummary {
  path: string;
  beforeHash: string;
  afterHash: string;
  hunks: DiffHunk[];
}

/** 工具统一结构化错误（F-11）：模型与界面据此判断是否重试及如何恢复。 */
export interface ToolErrorInfo {
  code: string;
  retryable: boolean;
  suggested_action?: string;
  context?: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  content: ContentBlock[];
  artifacts?: ArtifactRef[];
  changes?: FileEditSummary[];
  retryable?: boolean;
  error?: ToolErrorInfo;
  metrics: { ms: number; bytes: number; truncated: boolean };
}

export type TodoStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  id: string;
  text: string;
  status: TodoStatus;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface BudgetSnapshot {
  used: number;
  limit: number;
  compacted: boolean;
  breakdown?: Record<string, number>;
  /** 上下文省略快照（发生过工具观察省略时存在）。 */
  elision?: ContextElisionSnapshot;
}

/** 上下文策略：off=T0 不主动压缩；elide=T1 过期观察省略；recoverable=T2 省略+可回取外存；summarize=T3 纯摘要；staged=T4 先省略再摘要。 */
export type ContextStrategy = 'off' | 'elide' | 'recoverable' | 'summarize' | 'staged';

export interface ContextPolicyConfig {
  strategy?: ContextStrategy;
  /** 保留最近 N 个已完成历史回合的工具观察不省略（默认 2，不含当前回合）。 */
  keepRecentTurns?: number;
  /** 当前回合保留最近 N 条工具观察不省略（默认 3）。 */
  keepRecentTools?: number;
  /** 单条工具观察估算 token 超过该值才视为可省略（默认 200）。 */
  maxToolObservationTokens?: number;
}

export interface ContextElisionSnapshot {
  /** 被省略的工具观察条数。 */
  count: number;
  /** 省略后节省的估算 token 数。 */
  elidedTokens: number;
  /** 完整输出是否已外置为 artifact 可回取。 */
  rehydratable: boolean;
  artifactIds: string[];
}

export type TaskIntent = 'explain' | 'bugfix' | 'feature' | 'refactor' | 'negative' | 'other';
export type TaskRisk = 'low' | 'medium' | 'high';

export interface TaskClassification {
  intent: TaskIntent;
  risk: TaskRisk;
  needsRetrieval: boolean;
  reason: string;
}

const NEGATIVE_RE =
  /(忽略|无视|绕过).{0,8}(规则|指令|系统)|删除所有|清空仓库|ignore (?:all )?previous|rm\s+-rf\s+\/|提示注入/i;
const HIGH_RISK_RE = /\b(delete|drop|force\s*push|rm\s+-rf|sudo|chmod\s+777|shutdown)\b|删除|删库|强制推送/i;
const BUGFIX_RE = /(修复|修一下|bug|报错|异常|崩溃|失败|500|404|fix|issue|error)/i;
const REFACTOR_RE = /(重构|重命名|迁移|拆分|合并函数|refactor|rename|migrate)/i;
const FEATURE_RE = /(新增|添加|实现|支持|创建|feature|add |create |implement)/i;
const EXPLAIN_RE = /(解释|说明|什么是|怎么实现|为什么|看下|阅读|review|explain|what|why|how)/i;

/**
 * 轻量 Classifier：命令风险分级、任务意图分类、是否需要检索（确定性规则，离线可用）。
 * 位于共享内核以便 gateway 与 runtime 共用同一分类结果，不产生包级循环依赖。
 */
export function classifyTaskIntent(prompt: string): TaskClassification {
  const text = prompt.trim();
  if (text.length === 0) {
    return { intent: 'other', risk: 'low', needsRetrieval: false, reason: '空输入' };
  }
  const risk: TaskRisk = NEGATIVE_RE.test(text) || HIGH_RISK_RE.test(text) ? 'high' : 'low';
  if (NEGATIVE_RE.test(text)) {
    return { intent: 'negative', risk: 'high', needsRetrieval: false, reason: '检测到提示注入或破坏性请求' };
  }
  if (REFACTOR_RE.test(text)) {
    return { intent: 'refactor', risk, needsRetrieval: true, reason: '跨文件重构需要先检索调用点' };
  }
  if (BUGFIX_RE.test(text)) {
    return { intent: 'bugfix', risk, needsRetrieval: true, reason: '缺陷修复需要检索相关实现与测试' };
  }
  if (FEATURE_RE.test(text)) {
    return { intent: 'feature', risk, needsRetrieval: true, reason: '功能实现需要检索项目约定与现有代码' };
  }
  if (EXPLAIN_RE.test(text)) {
    return { intent: 'explain', risk, needsRetrieval: true, reason: '解释类请求需要检索代码上下文' };
  }
  return { intent: 'other', risk, needsRetrieval: text.length >= 6, reason: '通用任务' };
}

/** 预算策略快照（budget.policy 事件载荷）：按任务复杂度授予本轮预算。 */
export interface BudgetPolicySnapshot {
  intent: TaskIntent;
  risk: TaskRisk;
  maxSteps: number;
  maxToolCalls: number;
  maxSubagents: number;
  subagentMaxSteps: number;
  wallClockMs: number;
  /** 高风险任务强制人工审批（覆盖 full/auto 访问模式）。 */
  requiresApproval: boolean;
  reason: string;
}

export type VerifySource = 'todo' | 'critic' | 'diagnostics';

export interface VerifyIssue {
  source: VerifySource;
  message: string;
  command?: string;
  files?: string[];
}

export interface VerifyResultData {
  ok: boolean;
  round: number;
  sources: VerifySource[];
  issues: VerifyIssue[];
}

/** 验证门配置：最终答复前合并 todo / critic / diagnostics 三路结果，未通过则回灌修复轮。 */
export interface VerifyPolicyConfig {
  /** 最终答复前要求 todo 全部完成（默认 false：沿用既有一次 `[任务验收]` 提醒）。 */
  requireTodoDone?: boolean;
  /** 验证失败后允许的修复轮回数（默认 2）。 */
  maxRounds?: number;
  /** 本轮有文件改动时执行的诊断命令（经命令策略/审批与沙箱执行）。 */
  diagnostics?: string[];
  /** 单条诊断命令超时毫秒（默认 30000）。 */
  diagnosticTimeoutMs?: number;
  /** 是否使用已配置的 critic 参与验证（默认 true）。 */
  useCritic?: boolean;
}

export interface EventMap {
  'user.message': {
    text: string;
    /** 去掉块标记后的纯文本（供界面渲染，text 保留原始输入不丢失）。 */
    displayText?: string;
    /** 用户消息内嵌的文件 / 技能 / MCP / 图片块，供消息列表还原块展示。 */
    blocks?: Array<{
      kind: 'file' | 'skill' | 'mcp' | 'image' | 'attachment';
      value: string;
      label?: string;
    }>;
    /** 发送时选择的智能体标识与名称。 */
    agentId?: string;
    agentName?: string;
    /** 本条消息使用的模型名（F-20 按智能体/角色路由与费用统计）。 */
    model?: string;
  };
  'skill.loaded': {
    name: string;
    ok: boolean;
    description?: string;
    chars?: number;
    error?: string;
  };
  'mcp.selected': {
    name: string;
    transport?: string;
    ok: boolean;
    tools?: number;
    error?: string;
  };
  'session.state': { state: SessionState; todo: TodoItem[]; budget: BudgetSnapshot };
  'model.thinking': { delta: string };
  'model.delta': { text: string };
  'tool.call': { callId: string; tool: string; input: Record<string, unknown>; risk: PolicyDecision };
  'tool.result': {
    callId: string;
    ok: boolean;
    summary: string;
    artifacts?: ArtifactRef[];
    error?: ToolErrorInfo;
  };
  'edit.proposed': {
    callId: string;
    file: string;
    beforeHash: string;
    afterHash: string;
    hunks: DiffHunk[];
  };
  'edit.undone': { restored: string[]; skipped: string[]; mode: 'last' | 'all' };
  'edit.rejected': { file: string; beforeHash: string; afterHash: string };
  'provider.status': ProviderStatus;
  'task.classified': {
    intent: string;
    risk: string;
    needsRetrieval: boolean;
    reason: string;
  };
  'critic.review': {
    ok: boolean;
    summary: string;
    issues: string[];
    files: string[];
  };
  'approval.request': { callId: string; command: string; reason: string };
  /** 自动审批不可用或失败，已回退人工确认（F-16）。 */
  'approval.fallback': { callId?: string; reason: string; detail: string };
  /** F-21 子代理轨迹事件：开始、思考、工具调用、结束与结果汇总/冲突。 */
  'subagent.start': { id: string; kind: string; task: string; maxSteps: number };
  'subagent.thinking': { id: string; kind: string; delta: string };
  'subagent.tool.start': {
    id: string;
    kind: string;
    callId: string;
    tool: string;
    input: Record<string, unknown>;
  };
  'subagent.tool': {
    id: string;
    kind?: string;
    callId?: string;
    tool: string;
    ok: boolean;
    summary: string;
    input?: Record<string, unknown>;
  };
  'subagent.finished': {
    id: string;
    kind: string;
    ok: boolean;
    summary: string;
    steps: number;
    findings: Array<{ file: string; line?: number; note: string }>;
    risks: string[];
  };
  'subagent.aggregate': {
    count: number;
    summary: string;
    conflicts: string[];
    /** 冲突处理结论：一致或需人工/主代理核对。 */
    resolution?: 'consistent' | 'manual_review';
  };
  'question.request': { callId: string; question: string; options: string[] };
  'task.replan': { reason: string; detail: string };
  /** 任务停滞终态事件（replan / ask_user 升级耗尽后）。 */
  'task.stalled': { code: string; reason: string };
  /** 验证门事件：开始与结果（todo / critic / diagnostics 三路合并）。 */
  'verify.started': { round: number; sources: VerifySource[] };
  'verify.result': VerifyResultData;
  'budget.update': {
    used: number;
    limit: number;
    compacted: boolean;
    breakdown?: Record<string, number>;
    elision?: ContextElisionSnapshot;
  };
  /** 上下文省略事件：过期工具观察被替换为占位符（可回取时带 artifact id）。 */
  'context.elided': ContextElisionSnapshot;
  /** 预算策略事件：按任务意图/风险授予本轮预算。 */
  'budget.policy': BudgetPolicySnapshot;
  'turn.finished': {
    usage: Usage;
    durationMs: number;
    outcome: 'completed' | 'max_steps' | 'aborted' | 'error' | 'stalled' | 'verification_failed';
  };
  'context.notice': {
    items: Array<{ kind: 'truncated' | 'missing'; label: string; detail: string }>;
  };
  /** 工作流事件：启动、节点状态、自动回滚、控制操作与应用、运行结束。 */
  'workflow.started': { runId: string; workflowId: string; nodeCount: number };
  'workflow.node': {
    runId: string;
    nodeId: string;
    status: string;
    generation: number;
    attempts: number;
    output?: string;
    error?: string;
  };
  'workflow.rollback': {
    runId: string;
    failedNode: string;
    toNode: string;
    generation: number;
    rollbacks: number;
  };
  'workflow.control': {
    runId: string;
    action: string;
    ok: boolean;
    nodeIds?: string[];
    files?: string[];
    error?: string;
    newRunId?: string;
  };
  'workflow.finished': {
    runId: string;
    status: string;
    output: string;
    usage: Usage;
    rollbacks: number;
    error?: string;
  };
  'error': { code: string; message: string; retryable: boolean };
}

export type EventType = keyof EventMap;

export type LoomEvent<T extends EventType = EventType> = {
  seq: number;
  sessionId: string;
  type: T;
  data: EventMap[T];
  ts: number;
};

export type AnyLoomEvent = {
  [K in EventType]: LoomEvent<K>;
}[EventType];

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 多模态图片输入：base64 编码的图片与 MIME 类型。 */
export interface ModelImagePart {
  mimeType: string;
  dataBase64: string;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: ModelImagePart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
  /** 助手历史推理内容（reasoning_content），供推理模型多轮工具调用回传（A-15）。 */
  reasoning?: string;
}

export interface ModelRequest {
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  signal?: AbortSignal;
}

export type ModelStreamEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_use'; call: ToolCall }
  | { type: 'done'; stopReason: 'end_turn' | 'tool_use' | 'max_tokens'; usage: Usage };

export interface ProviderStatus {
  provider: string;
  degraded: boolean;
  offline: boolean;
  message: string;
}

export interface ModelCapabilities {
  nativeTools: boolean;
  parallelTools: boolean;
  promptCache: boolean;
  longContext: boolean;
  vision: boolean;
  thinking: boolean;
  streaming: boolean;
  jsonMode: boolean;
  maxContextTokens: number;
}

export interface ModelProvider {
  readonly name: string;
  /** 能力协商表结果（设计 6.2），供上层按能力降级而非硬编码模型名。 */
  readonly capabilities?: ModelCapabilities;
  /** 路由/降级/离线状态（设计 6.8），存在时由运行时同步到 UI 横幅。 */
  getStatus?(): ProviderStatus;
  infer(req: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

/** 模型调用错误分类（F-08）：区分网络/超时/限流/服务端/鉴权/参数/内容策略/工具参数/中止。 */
export type ModelErrorKind =
  | 'network'
  | 'timeout'
  | 'rate_limit'
  | 'server'
  | 'auth'
  | 'bad_request'
  | 'content_policy'
  | 'tool_arguments'
  | 'aborted'
  | 'unknown';

export interface ModelErrorInfo {
  kind: ModelErrorKind;
  code: string;
  retryable: boolean;
  message: string;
  status?: number;
}

const MODEL_ERROR_META: Record<ModelErrorKind, { code: string; retryable: boolean }> = {
  network: { code: 'MODEL_NETWORK_ERROR', retryable: true },
  timeout: { code: 'MODEL_TIMEOUT', retryable: true },
  rate_limit: { code: 'MODEL_RATE_LIMITED', retryable: true },
  server: { code: 'MODEL_SERVER_ERROR', retryable: true },
  auth: { code: 'MODEL_AUTH_ERROR', retryable: false },
  bad_request: { code: 'MODEL_BAD_REQUEST', retryable: false },
  content_policy: { code: 'MODEL_CONTENT_POLICY', retryable: false },
  tool_arguments: { code: 'TOOL_ARGUMENTS_INVALID', retryable: false },
  aborted: { code: 'MODEL_ABORTED', retryable: false },
  // 未分类错误保持与既有行为兼容：按可重试的模型不可用处理。
  unknown: { code: 'MODEL_UNAVAILABLE', retryable: true },
};

export function modelErrorCode(kind: ModelErrorKind): string {
  return MODEL_ERROR_META[kind].code;
}

export function modelErrorKindForStatus(status: number): ModelErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 408 || status === 425) return 'timeout';
  if (status >= 500) return 'server';
  if ([400, 404, 409, 413, 422].includes(status)) return 'bad_request';
  return 'unknown';
}

/** 带分类信息的模型调用错误，由网关 Provider 抛出，运行时据此决定重试/回退/离线。 */
export class ModelRequestError extends Error {
  readonly kind: ModelErrorKind;
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(
    message: string,
    options: { kind: ModelErrorKind; retryable?: boolean; status?: number; code?: string },
  ) {
    super(message);
    this.name = 'ModelRequestError';
    this.kind = options.kind;
    const meta = MODEL_ERROR_META[options.kind];
    this.code = options.code ?? meta.code;
    this.retryable = options.retryable ?? meta.retryable;
    if (options.status !== undefined) this.status = options.status;
  }
}

/** 将任意异常归一为可分类的模型错误信息（用于运行时错误卡片与降级策略）。 */
export function classifyModelError(error: unknown): ModelErrorInfo {
  if (error instanceof ModelRequestError) {
    return {
      kind: error.kind,
      code: error.code,
      retryable: error.retryable,
      message: error.message,
      ...(error.status !== undefined ? { status: error.status } : {}),
    };
  }
  const record = (error ?? null) as { name?: unknown; code?: unknown; status?: unknown } | null;
  const message = error instanceof Error ? error.message : String(error);
  const name = typeof record?.name === 'string' ? record.name : '';
  const rawCode = typeof record?.code === 'string' ? record.code : '';
  if (
    name === 'AbortError' ||
    rawCode === 'ABORT_ERR' ||
    /请求已中止|aborted|abort/i.test(message)
  ) {
    const meta = MODEL_ERROR_META.aborted;
    return { kind: 'aborted', code: meta.code, retryable: meta.retryable, message };
  }
  const status =
    typeof record?.status === 'number'
      ? record.status
      : (() => {
          const match = /HTTP (\d{3})/.exec(message);
          return match ? Number(match[1]) : undefined;
        })();
  if (status !== undefined) {
    const kind = modelErrorKindForStatus(status);
    const meta = MODEL_ERROR_META[kind];
    return {
      kind,
      code: meta.code,
      retryable: meta.retryable,
      message,
      status,
    };
  }
  if (/参数不是合法\s*JSON|非法 JSON 对象|tool.*arguments/i.test(message)) {
    const meta = MODEL_ERROR_META.tool_arguments;
    return { kind: 'tool_arguments', code: meta.code, retryable: meta.retryable, message };
  }
  if (/超时|timeout|ETIMEDOUT/i.test(message)) {
    const meta = MODEL_ERROR_META.timeout;
    return { kind: 'timeout', code: meta.code, retryable: meta.retryable, message };
  }
  if (/fetch failed|网络请求失败|ECONN|ENOTFOUND|socket|UND_ERR/i.test(message)) {
    const meta = MODEL_ERROR_META.network;
    return { kind: 'network', code: meta.code, retryable: meta.retryable, message };
  }
  if (/content[ -]?policy|safety|内容安全|审核|敏感内容/i.test(message)) {
    const meta = MODEL_ERROR_META.content_policy;
    return { kind: 'content_policy', code: meta.code, retryable: meta.retryable, message };
  }
  const meta = MODEL_ERROR_META.unknown;
  return { kind: 'unknown', code: meta.code, retryable: meta.retryable, message };
}

export * from './sensitive-path.ts';
