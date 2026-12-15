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

export interface ToolResult {
  ok: boolean;
  summary: string;
  content: ContentBlock[];
  artifacts?: ArtifactRef[];
  changes?: FileEditSummary[];
  retryable?: boolean;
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
    /** 用户消息内嵌的技能 / MCP 块，供消息列表还原块展示。 */
    blocks?: Array<{ kind: 'skill' | 'mcp'; value: string }>;
    /** 发送时选择的智能体标识与名称。 */
    agentId?: string;
    agentName?: string;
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
    error?: string;
  };
  'session.state': { state: SessionState; todo: TodoItem[]; budget: BudgetSnapshot };
  'model.thinking': { delta: string };
  'model.delta': { text: string };
  'tool.call': { callId: string; tool: string; input: Record<string, unknown>; risk: PolicyDecision };
  'tool.result': { callId: string; ok: boolean; summary: string; artifacts?: ArtifactRef[] };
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

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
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

export * from './sensitive-path.ts';
