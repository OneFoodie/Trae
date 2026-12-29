import type {
  ModelToolSpec,
  SideEffect,
  TodoItem,
  ToolResult,
} from '@loom/protocol';
import type { PatchEngine } from '@loom/patch';
import type { Sandbox, Workspace } from '@loom/sandbox';

export type ApprovalMode = 'never' | 'once' | 'always';

export interface ArtifactReader {
  get(id: string): string | undefined;
}

export interface CodeSearchHit {
  path: string;
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  score: number;
  reason: string;
  text: string;
}

export interface CodeSearcher {
  search(query: string, opts?: { limit?: number; path?: string }): Promise<CodeSearchHit[]>;
}

export type SubagentKind = 'explorer' | 'reviewer' | 'editor' | 'general';

export interface SpawnAgentInput {
  task: string;
  paths?: string[];
  maxSteps?: number;
  /** readonly：只读 Explorer；general：通用任务代理（可读写/执行，遵守策略与审批）。默认 general。 */
  mode?: 'readonly' | 'general';
  /** F-21 子代理类型：explorer/reviewer 只读，editor/general 可写。 */
  kind?: SubagentKind;
  /** 影子仓库归因标签（工作流节点执行时用于按节点回退文件）。 */
  patchTags?: string[];
}

export interface AskUserInput {
  question: string;
  options?: string[];
  callId?: string;
}

export interface ToolSearchEntry {
  name: string;
  title: string;
  description: string;
  inputSchema: unknown;
  kind: 'builtin' | 'mcp';
  server?: string;
  tool?: string;
}

export interface ToolContext {
  workspace: Workspace;
  sandbox: Sandbox;
  artifacts?: ArtifactReader;
  patch?: PatchEngine;
  search?: CodeSearcher;
  spawnAgent?: (input: SpawnAgentInput) => Promise<ToolResult>;
  askUser?: (input: AskUserInput) => Promise<string | null>;
  toolSearch?: (query: string) => Promise<ToolSearchEntry[]>;
  mcpCall?: (
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; text: string }>;
  listSkills?: () => readonly SkillCatalogItem[];
  loadSkill?: (name: string) => Promise<LoadedSkill | null>;
  /** 联网搜索/抓取的运行时配置（来自设置热更新，优先于环境变量）。 */
  webSearch?: { endpoint?: string; allowlist?: string };
  fetch?: typeof fetch;
  toolCallId?: string;
  signal?: AbortSignal;
  setTodo?: (items: TodoItem[]) => void;
  /** 影子仓库归因标签：工作流节点执行时注入，用于按节点精确回退文件。 */
  patchTags?: readonly string[];
  /** 工作流编排回调（由运行时注入）。 */
  runWorkflow?: (input: RunWorkflowInput) => Promise<WorkflowToolResult>;
  workflowControl?: (input: WorkflowControlInput) => Promise<WorkflowToolResult>;
}

export interface RunWorkflowInput {
  definition: unknown;
  inputs?: Record<string, unknown>;
  runId?: string;
}

export type WorkflowControlAction =
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'skip'
  | 'retry'
  | 'rewind'
  | 'restore'
  | 'fork';

export interface WorkflowControlInput {
  runId: string;
  action: WorkflowControlAction;
  nodeId?: string;
  toNode?: string;
  fromNode?: string;
  rerunTarget?: boolean;
  overrides?: Record<string, unknown>;
  autoResume?: boolean;
  files?: 'subtree' | 'snapshot' | 'none';
  snapshotSeq?: number;
  newRunId?: string;
  reason?: string;
  feedback?: string;
}

export interface WorkflowToolResult {
  ok: boolean;
  summary: string;
  runId?: string;
  newRunId?: string;
  status?: string;
  output?: string;
  error?: string;
  files?: string[];
  conflicts?: string[];
  nodeIds?: string[];
}

/** 技能目录条目（名称 + 触发描述），用于上下文渐进披露。 */
export interface SkillCatalogItem {
  name: string;
  description: string;
}

/** 按需加载的技能正文与参考文件列表。 */
export interface LoadedSkill extends SkillCatalogItem {
  content: string;
  references: string[];
  /** 可选的参考文件正文（全局技能无法通过工作区文件工具访问，随技能加载器一并提供）。 */
  referenceDocs?: Array<{ path: string; content: string }>;
  path?: string;
}

export interface JsonSchema {
  type: 'object';
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface JsonSchemaProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  default?: unknown;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  sideEffect: SideEffect;
  parallelSafe: boolean;
  approval: ApprovalMode;
  timeoutMs: number;
  maxOutputBytes: number;
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export function toModelSpec(def: ToolDef): ModelToolSpec {
  return { name: def.name, description: def.description, parameters: def.inputSchema as unknown as Record<string, unknown> };
}

export function resultMetric(startedAt: number, text: string, truncated = false): ToolResult['metrics'] {
  return {
    ms: Date.now() - startedAt,
    bytes: Buffer.byteLength(text, 'utf8'),
    truncated,
  };
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  // 回退到 UTF-8 码点起始字节，避免切出半个多字节字符。
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}
