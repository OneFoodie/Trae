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
  'budget.update': {
    used: number;
    limit: number;
    compacted: boolean;
    breakdown?: Record<string, number>;
  };
  'turn.finished': {
    usage: Usage;
    durationMs: number;
    outcome: 'completed' | 'max_steps' | 'aborted' | 'error' | 'stalled';
  };
  'context.notice': {
    items: Array<{ kind: 'truncated' | 'missing'; label: string; detail: string }>;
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
