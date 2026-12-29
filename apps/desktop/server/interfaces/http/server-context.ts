import type { ServerResponse } from 'node:http';
import type {
  AnyLoomEvent,
  ModelCapabilities,
  ModelProvider,
  ProviderStatus,
  SessionState,
  TodoItem,
} from '@loom/protocol';
import type {
  AgentRuntime,
  ApprovalResult,
  RunTaskResult,
  RunWorkflowInput,
  WorkflowControlInput,
  WorkflowRunSummary,
  WorkflowToolResult,
} from '@loom/runtime';
import type { SandboxTier } from '@loom/sandbox';
import type { GovernanceReport } from '../../domain/governance.ts';
import type { GitDiffResult, GitStatusResult } from '../../domain/git.ts';
import type { SessionMeta, SessionTitleSource } from '../../domain/sessions.ts';
import type { SettingsService } from '../../application/settings-service.ts';
import type { AuthService } from '../../application/auth-service.ts';
import type { MemoryService } from '../../application/memory-service.ts';
import type { SessionRepository, TerminalPort } from '../../application/ports.ts';
import type { FsListing } from '../../domain/fs-browser.ts';
import type { RecentWorkspace } from '../../domain/workspace-history.ts';
import type { McpServerInfo, SkillInfo } from '../../domain/blocks.ts';
import type { AttachmentInfo } from '../../domain/attachments.ts';

export interface SessionSummaryDto {
  id: string;
  title: string;
  titleSource: SessionTitleSource;
  createdAt: number;
  updatedAt: number;
  workspaceRoot: string;
  /** 该会话是否有任务正在后台运行。 */
  busy: boolean;
}

export interface WorkspaceSymbolDto {
  name: string;
  path: string;
  kind: string;
  startLine: number;
}

export type TaskRunStatus =
  | 'running'
  | 'completed'
  | 'error'
  | 'aborted'
  | 'stalled'
  | 'max_steps'
  | 'verification_failed';

export interface TaskStatusDto {
  id: string;
  sessionId: string;
  status: TaskRunStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  outcome?: string;
  error?: string;
}

export interface LaunchedTask {
  taskId: string;
  sessionId: string;
  completion: Promise<RunTaskResult>;
}

export interface LaunchedWorkflow {
  runId: string;
  completion: Promise<WorkflowToolResult>;
}

export interface UiStateSnapshot {
  sessionId: string;
  sessionTitle: string;
  workspaceRoot: string | null;
  workspaceName: string;
  /** 尚未选择工程目录时为 true，前端显示工程目录选择页。 */
  needsWorkspace: boolean;
  provider: string;
  providerStatus: ProviderStatus;
  promptVersion: string;
  roles: unknown;
  sandbox: SandboxTier | '-';
  search: { vector: string; rerank: string | null; embedding: string };
  summaryModel: string | null;
  state: SessionState;
  todo: readonly TodoItem[];
  busy: boolean;
  canResume: boolean;
  /** 当前模型是否支持图片输入（vision 能力）。 */
  vision: boolean;
  events: readonly AnyLoomEvent[];
}

/**
 * HTTP 接口层上下文：由组合根实现，路由处理器只依赖应用服务与领域接口，
 * 不直接持有基础设施细节（文件/进程/SDK）。
 */
export interface UiHttpContext {
  /** 当前工作区根目录（切换工作区后会变化，实现为 getter）。 */
  readonly workspaceRoot: string;
  /** 是否已经选择了工程目录。 */
  hasWorkspace(): boolean;
  staticDir: string;
  sessionsDir: string;
  auditDir: string;
  settingsService: SettingsService;
  authService: AuthService;
  readonly memoryService: MemoryService;
  sessions: SessionRepository;
  readonly terminals: TerminalPort;
  checkpoints: { remove(sessionId: string): void };
  sseClients: Set<ServerResponse>;
  terminalClients: Set<ServerResponse>;
  pendingApprovals: Map<string, (value: ApprovalResult) => void>;
  pendingQuestions: Map<string, (value: string | null) => void>;
  getProvider(): ModelProvider;
  getProviderStatus(): ProviderStatus;
  setProviderStatus(status: ProviderStatus): void;
  refreshProviderStatus(): ProviderStatus;
  getRuntime(): AgentRuntime;
  getSessionId(): string;
  getActiveMeta(): SessionMeta;
  /** 目录浏览：仅允许配置根目录内部。 */
  listDirectories(requested?: string): Promise<FsListing>;
  /** 切换工作区并重建作用域，返回新状态快照。 */
  switchWorkspace(target: string): Promise<UiStateSnapshot>;
  /** 最近选择过的工程目录（按最近使用排序）。 */
  listRecentWorkspaces(): Promise<RecentWorkspace[]>;
  listSkills(): Promise<SkillInfo[]>;
  readSkill(name: string): Promise<{ info: SkillInfo; content: string }>;
  listMcpServers(): McpServerInfo[];
  /** 主动重连并探活全部 MCP 服务器，返回最新状态。 */
  probeMcpServers(): Promise<McpServerInfo[]>;
  /** F-20 模型能力探测：返回上下文/视觉/推理/并行工具等能力与降级建议。 */
  getModelCapabilities(requestedModel?: string): {
    model: string;
    protocol: 'openai' | 'anthropic';
    capabilities: ModelCapabilities;
    degradations: string[];
  };
  /** 工作区文件全量列表（用于文件块 `@` / `/` 补全）。 */
  listWorkspaceFiles(limit?: number): Promise<string[]>;
  /** 工作区符号列表（用于 `#符号` 补全）。 */
  listWorkspaceSymbols(limit?: number): Promise<WorkspaceSymbolDto[]>;
  /** 保存图片附件（base64/dataUrl），返回附件元数据；失败抛错。 */
  saveAttachment(input: unknown): Promise<AttachmentInfo>;
  /** 读取图片附件内容（用于 GET /api/attachments/:id）。 */
  readAttachment(id: string): Promise<{ info: AttachmentInfo; data: Buffer }>;
  /** 工作区文件操作（仅允许工作区内路径）。 */
  createEntry(input: string, kind: 'file' | 'dir'): Promise<{ path: string; kind: 'file' | 'dir' }>;
  renameEntry(input: string, newName: string): Promise<{ from: string; to: string }>;
  deleteEntry(input: string): Promise<{ path: string }>;
  revealEntry(input: string): Promise<{ path: string }>;
  revealWorkspaceRoot(): Promise<{ path: string }>;
  isBusy(): boolean;
  isSessionBusy(sessionId: string): boolean;
  hasRunningTasks(): boolean;
  disposeSessionRuntime(sessionId: string): Promise<void>;
  isSwitchingSession(): boolean;
  setSwitchingSession(value: boolean): void;
  snapshot(): UiStateSnapshot;
  sessionSummary(meta: SessionMeta): SessionSummaryDto;
  queueMetaSave(meta: SessionMeta): void;
  flushMetaSaves(): Promise<void>;
  broadcastEvent(event: unknown): void;
  activateSession(meta: SessionMeta): Promise<void>;
  auditLogPathFor(sessionId: string): string;
  startTask(
    prompt: string,
    agentId?: string,
    structured?: { blocks?: unknown; segments?: unknown },
  ): LaunchedTask;
  resumeTask(): LaunchedTask;
  /** F-15 会话级操作：编辑并重发指定用户消息（截断其后事件后重新执行）。 */
  editAndResend(input: { seq: number; text: string; agentId?: string }): Promise<LaunchedTask>;
  /** 重新生成最后一条用户消息对应的回复。 */
  regenerateLast(): Promise<LaunchedTask>;
  /** 重试最近失败的回合。 */
  retryFailedTurn(): Promise<LaunchedTask>;
  /** 从当前会话分支（可指定截止事件 seq）。 */
  forkSession(input: { fromSeq?: number; title?: string }): Promise<{
    session: SessionSummaryDto;
    state: UiStateSnapshot;
  }>;
  stopTask(sessionId?: string): void;
  listTasks(): TaskStatusDto[];
  /** 启动工作流（runId 缺省自动生成；completion 在终态/暂停时结束）。 */
  startWorkflow(input: RunWorkflowInput): LaunchedWorkflow;
  /** 控制工作流：pause/resume/cancel/skip/retry/rewind/restore/fork。 */
  controlWorkflow(input: WorkflowControlInput): Promise<WorkflowToolResult>;
  /** 列出当前工作区的工作流运行摘要（含事件存储中持久化运行）。 */
  listWorkflows(): WorkflowRunSummary[];
  getWorkflowRun(runId: string): WorkflowRunSummary | undefined;
  compactContext(): Promise<{ compacted: boolean; budget: import('@loom/protocol').BudgetSnapshot }>;
  getGovernanceReport(): Promise<GovernanceReport>;
  readGitStatus(): Promise<GitStatusResult>;
  readGitDiff(path: string, staged: boolean): Promise<GitDiffResult>;
}
