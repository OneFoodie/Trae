import {
  classifyModelError,
  type AccessMode,
  type AnyLoomEvent,
  type BudgetSnapshot,
  type EventMap,
  type EventType,
  type FileEditSummary,
  type ModelMessage,
  type ModelProvider,
  type ProviderStatus,
  type SessionState,
  type TodoItem,
  type ToolCall,
  type ToolResult,
  type Usage,
} from '@loom/protocol';
import {
  ContextEngine,
  type ContextReference,
  type ContextSkill,
  type ContextSnippet,
  type StructuredSummarizer,
} from '@loom/context';
import { PatchEngine, type UndoAllResult, type UndoResult } from '@loom/patch';
import { CodeIndex } from '@loom/indexer';
import type { Sandbox } from '@loom/sandbox';
import { McpManager } from '@loom/tools';
import type {
  LoadedSkill,
  McpServerConfig,
  McpServerStatus,
  SpawnAgentInput,
  ToolContext,
  ToolRegistry,
  ToolSearchEntry,
} from '@loom/tools';
import { buildAuditRecord, type AuditLogPort } from '../domain/audit.ts';
import type {
  CheckpointStatus,
  CheckpointStore,
  PendingToolCall,
} from '../domain/checkpoint.ts';
import type { PolicyMode } from '../domain/policy.ts';
import type {
  ArtifactRepository,
  RuntimeEventBus,
  TraceRecorder,
} from '../domain/ports.ts';
import { quotaExceeded, type QuotaLimits } from '../domain/quota.ts';
import { isSensitiveSkillName, parseSkillDocument } from '../domain/skill.ts';
import { resolveSubagentProfile } from '../domain/subagent-conclusion.ts';
import { addUsage, approvalKey, describeCall, stableStringify, TurnStallDetector } from '../domain/task-loop.ts';
import type {
  ApprovalHandler,
  ApprovalReviewer,
  AskUserHandler,
  CriticInput,
  CriticResult,
  ProcessedToolResult,
  RunOutcome,
  RunTaskOptions,
  RunTaskResult,
} from './contracts.ts';
import { runSubagent } from './subagent-runner.ts';
import { ToolExecutionService } from './tool-executor.ts';

/** 应用服务依赖：全部由组合根注入的端口/协作者，不直接创建基础设施适配器。 */
export interface AgentRuntimeDeps {
  sessionId: string;
  provider: ModelProvider;
  bus: RuntimeEventBus;
  sandbox: Sandbox;
  registry: ToolRegistry;
  context: ContextEngine;
  artifacts: ArtifactRepository;
  patch: PatchEngine;
  codeIndex: CodeIndex;
  artifactThresholdBytes: number;
  subagentProvider?: ModelProvider;
  approval: ApprovalHandler;
  askUser?: AskUserHandler;
  policyMode: PolicyMode;
  platform?: NodeJS.Platform;
  maxSteps: number;
  maxReplans: number;
  projectRules?: string;
  projectMemory?: string;
  retrievalEnabled: boolean;
  retrievalLimit: number;
  mcpManager?: McpManager;
  /** 初始 MCP 配置（未直接提供 mcpManager 时由运行时创建管理器，支持后续热更新）。 */
  mcpServers?: readonly McpServerConfig[];
  critic?: (input: CriticInput) => Promise<CriticResult | null>;
  checkpointStore?: CheckpointStore;
  auditLog?: AuditLogPort;
  traceRecorder?: TraceRecorder;
  auditUser: string;
  quota?: QuotaLimits;
  /** F-21 子代理最大并发数与单子代理最大步数预算。 */
  subagentMaxConcurrent?: number;
  subagentMaxSteps?: number;
  /** 单轮工具调用总时长预算（毫秒）。 */
  toolRoundBudgetMs?: number;
  initialHistory?: readonly ModelMessage[];
  /** 组合根注入的全局技能（如本地 Trae 用户/内置/插件技能）。 */
  globalSkills?: readonly LoadedSkill[];
  /** 访问权限模式读取回调（支持设置热更新）；默认 manual。 */
  getAccessMode?: () => AccessMode;
  /** 自动审批（AI 审核）回调；仅在 accessMode=auto 且提供时调用。 */
  reviewApproval?: ApprovalReviewer;
}

export class AgentRuntimeCore {
  readonly sessionId: string;
  readonly bus: RuntimeEventBus;
  readonly sandbox: Sandbox;
  readonly registry: ToolRegistry;
  readonly context: ContextEngine;
  provider: ModelProvider;
  readonly artifacts: ArtifactRepository;
  readonly patch: PatchEngine;
  codeIndex: CodeIndex;
  private readonly artifactThresholdBytes: number;
  private subagentProvider: ModelProvider | undefined;
  private readonly approval: ApprovalHandler;
  private readonly askUserHandler: AskUserHandler | undefined;
  private readonly policyMode: PolicyMode;
  private readonly platform: NodeJS.Platform | undefined;
  private readonly maxSteps: number;
  private readonly maxReplans: number;
  private readonly projectRules: string | undefined;
  private readonly projectMemory: string | undefined;
  private readonly retrievalEnabled: boolean;
  private readonly retrievalLimit: number;
  private readonly activatedTools = new Set<string>();
  private mcpManager: McpManager | undefined;
  private mcpConfigSignature: string | undefined;
  private mcpConfigs: McpServerConfig[] = [];
  private webSearchConfig: { endpoint?: string; allowlist?: string } = {};
  private readonly critic: ((input: CriticInput) => Promise<CriticResult | null>) | undefined;
  private providerStatusKey = '';
  private readonly checkpointStore?: CheckpointStore;
  private readonly approvalRemember = new Map<string, boolean>();
  private readonly auditLog: AuditLogPort | undefined;
  private readonly traceRecorder: TraceRecorder | undefined;
  private readonly auditUser: string;
  private quota: QuotaLimits | undefined;
  private subagentMaxConcurrent = 2;
  private subagentMaxSteps = 6;
  private readonly globalSkills: readonly LoadedSkill[];
  private readonly getAccessMode: () => AccessMode;
  private readonly reviewApproval: ApprovalReviewer | undefined;
  private readonly toolExecutor: ToolExecutionService;
  private sessionToolCalls = 0;
  private sessionUsage: Usage = { inputTokens: 0, outputTokens: 0 };
  private readonly history: ModelMessage[] = [];
  private todo: TodoItem[] = [];
  private state: SessionState = 'idle';
  private lastBudget: BudgetSnapshot;

  constructor(deps: AgentRuntimeDeps) {
    this.sessionId = deps.sessionId;
    if (deps.initialHistory && deps.initialHistory.length > 0) {
      this.history.push(...deps.initialHistory.map((message) => ({ ...message })));
    }
    this.bus = deps.bus;
    this.sandbox = deps.sandbox;
    this.registry = deps.registry;
    this.context = deps.context;
    this.provider = deps.provider;
    this.artifacts = deps.artifacts;
    this.artifactThresholdBytes = deps.artifactThresholdBytes;
    this.patch = deps.patch;
    this.codeIndex = deps.codeIndex;
    this.subagentProvider = deps.subagentProvider;
    this.approval = deps.approval;
    this.askUserHandler = deps.askUser;
    this.policyMode = deps.policyMode;
    this.platform = deps.platform;
    this.maxSteps = deps.maxSteps;
    this.maxReplans = deps.maxReplans;
    this.projectRules = deps.projectRules;
    this.projectMemory = deps.projectMemory;
    this.retrievalEnabled = deps.retrievalEnabled;
    this.retrievalLimit = deps.retrievalLimit;
    this.mcpManager = deps.mcpManager;
    if (deps.mcpServers) {
      this.mcpConfigs = deps.mcpServers.map((config) => ({ ...config }));
    }
    if (!deps.mcpManager && deps.mcpServers && deps.mcpServers.length > 0) {
      this.mcpManager = new McpManager(deps.mcpServers.map((config) => ({ ...config })));
      this.mcpConfigSignature = JSON.stringify(deps.mcpServers);
    } else if (deps.mcpManager && deps.mcpServers) {
      this.mcpConfigSignature = JSON.stringify(deps.mcpServers);
    }
    this.critic = deps.critic;
    this.checkpointStore = deps.checkpointStore;
    this.auditLog = deps.auditLog;
    this.traceRecorder = deps.traceRecorder;
    this.auditUser = deps.auditUser;
    this.quota = deps.quota;
    if (deps.subagentMaxConcurrent !== undefined) {
      this.subagentMaxConcurrent = Math.max(1, Math.min(16, Math.floor(deps.subagentMaxConcurrent)));
    }
    if (deps.subagentMaxSteps !== undefined) {
      this.subagentMaxSteps = Math.max(1, Math.min(12, Math.floor(deps.subagentMaxSteps)));
    }
    this.globalSkills = deps.globalSkills ?? [];
    this.getAccessMode = deps.getAccessMode ?? (() => 'manual');
    this.reviewApproval = deps.reviewApproval;
    this.lastBudget = { used: 0, limit: this.context.limitTokens, compacted: false };
    this.toolExecutor = new ToolExecutionService({
      registry: this.registry,
      sandbox: this.sandbox,
      artifacts: this.artifacts,
      parallelTools: this.provider.capabilities?.parallelTools ?? true,
      policyMode: this.policyMode,
      platform: this.platform,
      approval: this.approval,
      approvalRemember: this.approvalRemember,
      getAccessMode: () => this.getAccessMode(),
      ...(this.reviewApproval ? { reviewApproval: this.reviewApproval } : {}),
      artifactThresholdBytes: this.artifactThresholdBytes,
      ...(deps.toolRoundBudgetMs !== undefined ? { toolRoundBudgetMs: deps.toolRoundBudgetMs } : {}),
      emit: (type, data) => this.emit(type, data),
      setState: (state) => this.setState(state),
      pushHistory: (message) => this.history.push(message),
    });
  }

  get events() {
    return this.bus.all();
  }

  get currentState(): SessionState {
    return this.state;
  }

  get todos(): readonly TodoItem[] {
    return this.todo;
  }

  get budget(): BudgetSnapshot {
    return this.lastBudget;
  }

  /** 手动压缩上下文（/compact）：把历史按用户回合切分并摘要旧内容，保留最近一段。 */
  async compactHistory(): Promise<BudgetSnapshot> {
    if (this.history.length === 0) return this.lastBudget;
    const assembled = await this.context.assembleAsync({ history: this.history, forceCompact: true });
    if (assembled.budget.compacted) {
      this.history.length = 0;
      this.history.push(...assembled.persistent);
    }
    this.lastBudget = assembled.budget;
    this.emit('budget.update', {
      used: assembled.budget.used,
      limit: assembled.budget.limit,
      compacted: assembled.budget.compacted,
      ...(assembled.budget.breakdown ? { breakdown: assembled.budget.breakdown } : {}),
    });
    return this.lastBudget;
  }

  async close(): Promise<void> {
    this.mcpManager?.close();
    try {
      await this.sandbox.close?.();
    } catch (err) {
      console.error('[loom] 关闭沙箱失败:', err instanceof Error ? err.message : err);
    }
    await this.bus.close();
  }

  /** 统一环境变量注入 API（F-05）：后续所有沙箱命令都会携带注入变量。 */
  setEnv(key: string, value: string): void {
    this.sandbox.setEnv(key, value);
  }

  /** 热更新 MCP 服务器配置：配置变化时重建并连接；下一条消息生效，不打断当前任务。 */
  async ensureMcpServers(configs: readonly McpServerConfig[], opts: { force?: boolean } = {}): Promise<void> {
    const signature = JSON.stringify(configs);
    this.mcpConfigs = configs.map((config) => ({ ...config }));
    if (signature !== this.mcpConfigSignature) {
      this.mcpManager?.close();
      this.mcpConfigSignature = signature;
      this.mcpManager =
        configs.length > 0 ? new McpManager(configs.map((config) => ({ ...config }))) : undefined;
      this.activatedTools.delete('mcp_call');
    }
    if (this.mcpManager) {
      try {
        if (opts.force) await this.mcpManager.reconnect();
        else await this.mcpManager.connect();
      } catch (err) {
        console.error('[loom] MCP 初始化失败:', err instanceof Error ? err.message : err);
      }
    }
  }

  /** 手动/配置变更探活：重新连接全部已配置 MCP 服务器并返回最新状态。 */
  async probeMcpServers(): Promise<McpServerStatus[]> {
    await this.ensureMcpServers(this.mcpConfigs, { force: true });
    return this.getMcpStatuses();
  }

  getMcpStatuses(): McpServerStatus[] {
    return this.mcpManager?.getStatuses() ?? [];
  }

  /** 热更新会话配额（下一条消息生效）。 */
  setQuota(limits: QuotaLimits | undefined): void {
    this.quota = limits;
  }

  /** 热更新模型 Provider（设置变更后下一条消息生效，不打断当前任务）。 */
  setProvider(provider: ModelProvider): void {
    this.provider = provider;
    this.providerStatusKey = '';
  }

  /** 热更新摘要器（上下文压缩使用最新设置）。 */
  setSummarizer(summarizer: StructuredSummarizer | undefined): void {
    this.context.setSummarizer(summarizer);
  }

  /** 热更新代码索引/检索栈（embedding/rerank 设置变更后下一条消息生效）。 */
  setCodeIndex(codeIndex: CodeIndex): void {
    this.codeIndex = codeIndex;
  }

  /** 热更新子代理/探索角色模型（F-20 按角色模型路由）。 */
  setSubagentProvider(provider: ModelProvider | undefined): void {
    this.subagentProvider = provider;
  }

  /** 热更新子代理并发与步数预算（F-21 多代理编排，下一条消息生效）。 */
  setSubagentLimits(limits: { maxConcurrent?: number; maxSteps?: number }): void {
    if (limits.maxConcurrent !== undefined) {
      this.subagentMaxConcurrent = Math.max(1, Math.min(16, Math.floor(limits.maxConcurrent)));
    }
    if (limits.maxSteps !== undefined) {
      this.subagentMaxSteps = Math.max(1, Math.min(12, Math.floor(limits.maxSteps)));
    }
  }

  /** 热更新联网工具配置：启用后 web_search 进入常驻工具表，关闭则彻底禁用。 */
  configureWebSearch(config: { enabled: boolean; endpoint?: string; allowlist?: string }): void {
    this.webSearchConfig = {
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.allowlist !== undefined ? { allowlist: config.allowlist } : {}),
    };
    this.registry.setDisabled('web_search', !config.enabled);
    if (config.enabled) this.registry.setDeferred('web_search', false);
  }

  undoLastEdit(): UndoResult {
    const result = this.patch.undoLast();
    this.emit('edit.undone', { restored: result.restored, skipped: result.skipped, mode: 'last' });
    return result;
  }

  undoAllEdits(): UndoAllResult {
    const result = this.patch.undoAll();
    this.emit('edit.undone', { restored: result.restored, skipped: result.skipped, mode: 'all' });
    return result;
  }

  /** 拒绝单个变更 hunk（设计 7.6 的 hunk 级审阅），返回回滚后的 diff 摘要。 */
  async rejectHunk(file: string, hunk: FileEditSummary['hunks'][number]): Promise<FileEditSummary> {
    const change = await this.patch.rejectHunk(file, hunk);
    this.emit('edit.rejected', {
      file: change.path,
      beforeHash: change.beforeHash,
      afterHash: change.afterHash,
    });
    return change;
  }

  hasResumableSession(): boolean {
    if (!this.checkpointStore) return false;
    const checkpoint = this.checkpointStore.load(this.sessionId);
    return checkpoint !== undefined && checkpoint.status !== 'completed';
  }

  discardCheckpoint(): void {
    this.checkpointStore?.remove(this.sessionId);
  }

  async runTask(userText: string, opts: RunTaskOptions = {}): Promise<RunTaskResult> {
    return this.runInternal(userText, opts, false);
  }

  async resumeTask(opts: RunTaskOptions = {}): Promise<RunTaskResult> {
    return this.runInternal(undefined, opts, true);
  }

  private async runInternal(
    userText: string | undefined,
    opts: RunTaskOptions,
    resume: boolean,
  ): Promise<RunTaskResult> {
    const startedAt = Date.now();
    const runId = `${this.sessionId}-${startedAt}`;
    const auditEvents: AnyLoomEvent[] = [];
    const unsubscribeAudit =
      this.auditLog || this.traceRecorder || this.critic
        ? this.bus.subscribe((event) => {
            if (event.seq > 0) auditEvents.push(event);
          })
        : undefined;
    const maxSteps = opts.maxSteps ?? this.maxSteps;
    const maxReplans = opts.maxReplans ?? this.maxReplans;
    let replanAttempts = 0;
    let toolArgRetries = 0;
    let todoReminders = 0;
    const stallDetector = new TurnStallDetector();
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (opts.signal?.aborted) controller.abort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let outcome: RunOutcome = 'max_steps';
    let finalText = '';
    let openCalls: PendingToolCall[] = [];

    if (resume) {
      const checkpoint = this.checkpointStore?.load(this.sessionId);
      if (!checkpoint || checkpoint.status === 'completed') {
        opts.signal?.removeEventListener('abort', onAbort);
        const message = `没有可恢复的会话检查点: ${this.sessionId}`;
        this.emit('error', { code: 'NO_CHECKPOINT', message, retryable: false });
        this.setState('idle');
        this.emit('turn.finished', { usage, durationMs: Date.now() - startedAt, outcome: 'error' });
        unsubscribeAudit?.();
        if (this.auditLog) {
          this.auditLog.append(
            buildAuditRecord({
              sessionId: this.sessionId,
              runId,
              user: this.auditUser,
              model: this.provider.name,
              events: auditEvents,
              startedAt,
              durationMs: Date.now() - startedAt,
              outcome: 'error',
              usage,
            }),
          );
        }
        return { outcome: 'error', text: message, usage };
      }
      this.history.length = 0;
      this.history.push(...checkpoint.messages);
      this.todo = [...checkpoint.todo];
      this.sessionUsage = { ...checkpoint.usage };
      this.sessionToolCalls = this.history.reduce(
        (sum, message) => sum + (message.toolCalls?.length ?? 0),
        0,
      );
      openCalls = checkpoint.openCalls;
    } else {
      this.history.push({
        role: 'user',
        content: userText ?? '',
        ...(opts.images && opts.images.length > 0
          ? { images: opts.images.map((image) => ({ ...image })) }
          : {}),
      });
    }

    const projectRules =
      this.projectRules !== undefined ? this.projectRules : await this.loadProjectRules();
    const projectMemory =
      this.projectMemory !== undefined ? this.projectMemory : await this.loadProjectMemory();
    const skills = await this.loadProjectSkills();
    const skillCatalog: ContextSkill[] = [...skills.values()].map((skill) => ({
      name: skill.name,
      description: skill.description,
    }));
    const taskReferences = opts.references ?? [];
    if (this.mcpManager) {
      try {
        await this.mcpManager.connect();
      } catch (err) {
        console.error('[loom] MCP 初始化失败:', err instanceof Error ? err.message : err);
      }
    }
    const subagentApproval = async (request: {
      callId: string;
      tool: string;
      input: Record<string, unknown>;
      reason: string;
    }): Promise<boolean | { approved: boolean; remember?: boolean }> => {
      const call: ToolCall = { callId: request.callId, tool: request.tool, input: request.input };
      const accessMode = this.getAccessMode();
      if (accessMode === 'full') return { approved: true };
      if (accessMode === 'auto' && this.reviewApproval) {
        try {
          const reviewed = await this.reviewApproval({
            callId: request.callId,
            tool: request.tool,
            input: request.input,
            reason: request.reason,
            command: describeCall(call),
          });
          if (reviewed === 'approve') return { approved: true };
          if (reviewed === 'deny') return { approved: false };
        } catch (err) {
          // AI 审核失败时回退人工审批，并明确提示。
          this.emit('approval.fallback', {
            callId: request.callId,
            reason: 'review_error',
            detail: `自动审批审核失败，已回退人工确认：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else if (accessMode === 'auto') {
        this.emit('approval.fallback', {
          callId: request.callId,
          reason: 'reviewer_missing',
          detail: '未配置自动审批审核模型/Key，已回退人工确认',
        });
      }
      const key = approvalKey(call);
      const remembered = this.approvalRemember.get(key);
      if (remembered !== undefined) return { approved: remembered };
      this.setState('awaiting_approval');
      this.emit('approval.request', {
        callId: request.callId,
        command: describeCall(call),
        reason: request.reason,
      });
      let decision: { approved: boolean; remember?: boolean } = { approved: false };
      try {
        const response = await this.approval(request);
        decision = typeof response === 'boolean' ? { approved: response } : response;
      } catch {
        decision = { approved: false };
      }
      if (decision.remember) this.approvalRemember.set(key, decision.approved);
      if (decision.approved) this.setState('tool_running');
      return decision;
    };

    // F-21 多代理编排：并发信号量、步数预算、子代理轨迹事件。
    let activeSubagents = 0;
    const subagentWaiters: Array<() => void> = [];
    const acquireSubagentSlot = async (): Promise<void> => {
      const limit = Math.max(1, this.subagentMaxConcurrent);
      if (activeSubagents < limit) {
        activeSubagents++;
        return;
      }
      await new Promise<void>((resolve) => subagentWaiters.push(resolve));
      activeSubagents++;
    };
    const releaseSubagentSlot = (): void => {
      activeSubagents = Math.max(0, activeSubagents - 1);
      const next = subagentWaiters.shift();
      if (next) next();
    };
    const spawnSubagent = async (input: SpawnAgentInput): Promise<ToolResult> => {
      const id = `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const profile = resolveSubagentProfile({
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
      });
      const budgetMax = Math.max(1, this.subagentMaxSteps);
      const requested = input.maxSteps !== undefined ? Math.floor(input.maxSteps) : undefined;
      const maxSteps =
        requested !== undefined
          ? Math.min(budgetMax, Math.max(1, requested))
          : profile.mode === 'readonly'
            ? Math.min(budgetMax, 4)
            : budgetMax;
      this.emit('subagent.start', {
        id,
        kind: profile.kind,
        task: input.task.slice(0, 200),
        maxSteps,
      });
      let steps = 0;
      await acquireSubagentSlot();
      try {
        const result = await runSubagent(
          {
            registry: this.registry,
            sandbox: this.sandbox,
            artifacts: this.artifacts,
            provider: this.provider,
            ...(this.subagentProvider ? { subagentProvider: this.subagentProvider } : {}),
            patch: this.patch,
            search: this.codeIndex,
            policyMode: this.policyMode,
            ...(this.platform ? { platform: this.platform } : {}),
            skills,
            approval: subagentApproval,
            onStep: (step) => {
              steps = Math.max(steps, step);
            },
            onThinking: (delta) => {
              if (delta.length > 0) {
                this.emit('subagent.thinking', { id, kind: profile.kind, delta });
              }
            },
            onToolStart: (info) => {
              this.emit('subagent.tool.start', {
                id,
                kind: profile.kind,
                callId: info.callId,
                tool: info.tool,
                input: info.input,
              });
            },
            onTool: (info) => {
              this.emit('subagent.tool', {
                id,
                kind: profile.kind,
                callId: info.callId,
                tool: info.tool,
                input: info.input,
                ok: info.ok,
                summary: info.summary.slice(0, 200),
              });
              for (const change of info.changes ?? []) {
                if (change.hunks.length === 0) continue;
                this.emit('edit.proposed', {
                  callId: info.callId || `subagent:${id}`,
                  file: change.path,
                  beforeHash: change.beforeHash,
                  afterHash: change.afterHash,
                  hunks: change.hunks,
                });
              }
            },
          },
          { ...input, mode: profile.mode, kind: profile.kind, maxSteps },
          controller.signal,
        );
        let parsed: {
          summary?: unknown;
          findings?: unknown;
          risks?: unknown;
        } = {};
        const textBlock = result.content.find((block) => block.type === 'text') as
          | { type: 'text'; text?: string }
          | undefined;
        try {
          parsed = JSON.parse(textBlock?.text ?? '{}') as typeof parsed;
        } catch {
          parsed = {};
        }
        const findings = Array.isArray(parsed.findings)
          ? parsed.findings
              .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
              .map((item) => ({
                file: String(item.file ?? ''),
                ...(typeof item.line === 'number' ? { line: item.line } : {}),
                note: String(item.note ?? ''),
              }))
          : [];
        const risks = Array.isArray(parsed.risks) ? parsed.risks.map((item) => String(item)) : [];
        const summary =
          typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
            ? parsed.summary.trim()
            : result.summary;
        this.emit('subagent.finished', {
          id,
          kind: profile.kind,
          ok: result.ok,
          summary,
          steps,
          findings,
          risks,
        });
        return result;
      } catch (err) {
        this.emit('subagent.finished', {
          id,
          kind: profile.kind,
          ok: false,
          summary: err instanceof Error ? err.message : String(err),
          steps,
          findings: [],
          risks: [],
        });
        throw err;
      } finally {
        releaseSubagentSlot();
      }
    };

    const toolCtx: ToolContext = {
      workspace: this.sandbox.workspace,
      sandbox: this.sandbox,
      artifacts: this.artifacts,
      patch: this.patch,
      search: this.codeIndex,
      spawnAgent: spawnSubagent,
      askUser: (input) => this.requestUserAnswer(input, controller.signal),
      listSkills: () => skillCatalog,
      loadSkill: async (name) => skills.get(name) ?? null,
      webSearch: this.webSearchConfig,
      toolSearch: async (query) => {
        const results: ToolSearchEntry[] = [];
        for (const def of this.registry.searchDeferred(query)) {
          this.activatedTools.add(def.name);
          results.push({
            name: def.name,
            title: def.title,
            description: def.description,
            inputSchema: def.inputSchema,
            kind: 'builtin',
          });
        }
        if (this.mcpManager) {
          const mcpTools = this.mcpManager.search(query);
          if (mcpTools.length > 0) this.activatedTools.add('mcp_call');
          for (const tool of mcpTools) {
            results.push({
              name: `mcp:${tool.server}/${tool.name}`,
              title: `MCP ${tool.server}/${tool.name}`,
              description: tool.description,
              inputSchema: tool.inputSchema,
              kind: 'mcp',
              server: tool.server,
              tool: tool.name,
            });
          }
        }
        return results;
      },
      mcpCall: async (server, tool, args) =>
        this.mcpManager
          ? this.mcpManager.callTool(server, tool, args)
          : { ok: false, text: '当前会话未配置 MCP 服务器' },
      signal: controller.signal,
      setTodo: (items) => {
        this.todo = items;
        this.setState(this.state);
      },
    };

    try {
      if (resume && openCalls.length > 0) {
        await this.toolExecutor.reconcileOpenCalls(openCalls, toolCtx);
        openCalls = [];
        this.persistCheckpoint('running', usage, openCalls);
      } else if (!resume) {
        this.persistCheckpoint('running', usage, openCalls);
      }

      for (let step = 0; step < maxSteps; step++) {
        if (controller.signal.aborted) {
          outcome = 'aborted';
          break;
        }
        if (
          this.quota?.maxDurationMs !== undefined &&
          Date.now() - startedAt > this.quota.maxDurationMs
        ) {
          const reason = `运行时长配额超限：${Date.now() - startedAt}ms > ${this.quota.maxDurationMs}ms`;
          this.emit('error', { code: 'QUOTA_EXCEEDED', message: reason, retryable: false });
          outcome = 'error';
          finalText = `配额超限：${reason}`;
          break;
        }

        const snippets = opts.retrieval === false ? [] : opts.retrieval === true ? await this.collectSnippets(true) : await this.collectSnippets();
        const capabilities = this.provider.capabilities;
        const effectiveLimit =
          capabilities && !capabilities.longContext
            ? Math.min(this.context.limitTokens, capabilities.maxContextTokens)
            : undefined;
        const assembled = await this.context.assembleAsync({
          history: this.history,
          ...(effectiveLimit !== undefined ? { limitTokens: effectiveLimit } : {}),
          ...(projectRules ? { projectRules } : {}),
          ...(projectMemory ? { projectMemory } : {}),
          ...(skillCatalog.length > 0 ? { skills: skillCatalog } : {}),
          ...(this.todo.length > 0 ? { todo: this.todo } : {}),
          ...(snippets.length > 0 ? { snippets } : {}),
          ...(taskReferences.length > 0 ? { references: taskReferences } : {}),
        });
        this.lastBudget = assembled.budget;
        if (assembled.budget.compacted) {
          this.history.length = 0;
          this.history.push(...assembled.persistent);
        }
        this.setState('thinking');
        this.emit('budget.update', {
          used: assembled.budget.used,
          limit: assembled.budget.limit,
          compacted: assembled.budget.compacted,
          ...(assembled.budget.breakdown ? { breakdown: assembled.budget.breakdown } : {}),
        });

        const calls: ToolCall[] = [];
        let assistantText = '';
        let assistantReasoning = '';
        let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn';
        let stepUsage: Usage = { inputTokens: 0, outputTokens: 0 };

        this.syncProviderStatus();
        let providerFailure: unknown;
        try {
          for await (const event of this.provider.infer({
            messages: assembled.messages,
            tools: this.registry.specs(this.activatedTools),
            signal: controller.signal,
          })) {
            if (controller.signal.aborted) break;
            if (event.type === 'thinking') {
              assistantReasoning += event.delta;
              this.emit('model.thinking', { delta: event.delta });
            } else if (event.type === 'text') {
              if (this.state !== 'streaming') this.setState('streaming');
              assistantText += event.delta;
              this.emit('model.delta', { text: event.delta });
            } else if (event.type === 'tool_use') {
              calls.push(event.call);
            } else if (event.type === 'done') {
              stopReason = event.stopReason;
              stepUsage = event.usage;
            }
          }
        } catch (err) {
          providerFailure = err;
        }
        if (providerFailure) {
          const info = classifyModelError(providerFailure);
          if (info.kind === 'aborted' || controller.signal.aborted) {
            outcome = 'aborted';
            break;
          }
          // 工具参数格式错误：不判为模型离线，把错误反馈给模型让其修正后重试。
          if (info.kind === 'tool_arguments' && toolArgRetries < 2) {
            toolArgRetries++;
            if (assistantText.length > 0 || assistantReasoning.length > 0) {
              this.history.push({
                role: 'assistant',
                content: assistantText,
                ...(assistantReasoning.length > 0 ? { reasoning: assistantReasoning } : {}),
              });
            }
            this.history.push({
              role: 'system',
              content: `[工具调用错误] ${info.message}。请修正工具调用参数，重新输出合法的工具调用（arguments 必须是 JSON 对象）。`,
            });
            this.emit('error', { code: info.code, message: info.message, retryable: true });
            this.persistCheckpoint('running', usage, openCalls);
            continue;
          }
          const offlineKinds = new Set(['network', 'timeout', 'rate_limit', 'server', 'unknown']);
          const offline = offlineKinds.has(info.kind);
          const status = this.provider.getStatus?.() ?? {
            provider: this.provider.name,
            degraded: true,
            offline,
            message: info.message,
          };
          this.emitProviderStatus({
            provider: status.provider || this.provider.name,
            degraded: true,
            offline,
            message: offline
              ? `模型服务不可用，已进入离线模式：${info.message}`
              : `模型调用失败（${info.kind}）：${info.message}`,
          });
          this.emit('error', {
            code: info.code,
            message: info.message,
            retryable: info.retryable,
          });
          outcome = 'error';
          finalText = offline
            ? `模型服务不可用，已进入离线模式：${info.message}`
            : `模型调用失败（${info.kind}）：${info.message}`;
          break;
        }
        this.syncProviderStatus();

        usage.inputTokens += stepUsage.inputTokens;
        usage.outputTokens += stepUsage.outputTokens;

        if (controller.signal.aborted) {
          outcome = 'aborted';
          break;
        }

        if (assistantText.length > 0 || calls.length > 0 || assistantReasoning.length > 0) {
          const assistantMsg: ModelMessage = {
            role: 'assistant',
            content: assistantText,
            ...(assistantReasoning.length > 0 ? { reasoning: assistantReasoning } : {}),
          };
          if (calls.length > 0) assistantMsg.toolCalls = calls;
          this.history.push(assistantMsg);
        }

        const tokenQuotaError = quotaExceeded(this.quota, {
          tokens:
            this.sessionUsage.inputTokens +
            this.sessionUsage.outputTokens +
            usage.inputTokens +
            usage.outputTokens,
          toolCalls: 0,
          durationMs: 0,
        });
        if (tokenQuotaError) {
          for (const call of calls) {
            const processed = this.toolExecutor.processRejectedCall(
              call,
              `配额超限，未执行: ${tokenQuotaError}`,
            );
            this.history.push({
              role: 'tool',
              toolCallId: call.callId,
              name: call.tool,
              content: processed.observation,
            });
          }
          this.emit('error', { code: 'QUOTA_EXCEEDED', message: tokenQuotaError, retryable: false });
          outcome = 'error';
          finalText = `配额超限：${tokenQuotaError}`;
          break;
        }

        if (calls.length === 0 || stopReason !== 'tool_use') {
          const pendingTodo = this.todo.some((item) => item.status !== 'done');
          if (pendingTodo && todoReminders < 1) {
            todoReminders++;
            this.history.push({
              role: 'system',
              content:
                '[任务验收] 计划中仍有未完成项。请确认是否已完成：若已完成请更新 todo；若未完成请继续执行；若需要用户决策请提问。',
            });
            this.emit('task.replan', { reason: 'pending_todo', detail: '结束回合时仍有未完成 todo' });
            this.persistCheckpoint('running', usage, openCalls);
            continue;
          }
          finalText = assistantText;
          outcome = 'completed';
          break;
        }

        if (
          this.quota?.maxToolCalls !== undefined &&
          this.sessionToolCalls + calls.length > this.quota.maxToolCalls
        ) {
          const reason = `工具调用配额超限：${this.sessionToolCalls + calls.length} > ${this.quota.maxToolCalls}`;
          for (const call of calls) {
            const processed = this.toolExecutor.processRejectedCall(
              call,
              `配额超限，未执行: ${reason}`,
            );
            this.history.push({
              role: 'tool',
              toolCallId: call.callId,
              name: call.tool,
              content: processed.observation,
            });
          }
          this.emit('error', { code: 'QUOTA_EXCEEDED', message: reason, retryable: false });
          outcome = 'error';
          finalText = `配额超限：${reason}`;
          break;
        }
        this.sessionToolCalls += calls.length;

        openCalls = await this.toolExecutor.buildPendingCalls(calls);
        this.persistCheckpoint('running', usage, openCalls);
        const results = await this.toolExecutor.processToolCalls(calls, toolCtx, controller.signal);
        for (const call of calls) {
          const processed = results.get(call.callId);
          if (!processed) continue;
          this.history.push({
            role: 'tool',
            toolCallId: call.callId,
            name: call.tool,
            content: processed.observation,
          });
        }
        openCalls = [];
        this.persistCheckpoint('running', usage, openCalls);

        // F-21 多子代理结果汇总与冲突检测（同一文件出现不同结论时标记冲突）。
        const subagentCalls = calls.filter((call) => call.tool === 'spawn_agent');
        if (subagentCalls.length >= 2) {
          const perAgent: Array<{ summary: string; files: Map<string, Set<string>> }> = [];
          for (const call of subagentCalls) {
            const processed = results.get(call.callId);
            if (!processed || !processed.result.ok) continue;
            const textBlock = processed.result.content.find((block) => block.type === 'text') as
              | { type: 'text'; text?: string }
              | undefined;
            let parsed: { summary?: unknown; findings?: unknown } = {};
            try {
              parsed = JSON.parse(textBlock?.text ?? '{}') as typeof parsed;
            } catch {
              parsed = {};
            }
            const files = new Map<string, Set<string>>();
            if (Array.isArray(parsed.findings)) {
              for (const item of parsed.findings) {
                if (item === null || typeof item !== 'object') continue;
                const file = String((item as { file?: unknown }).file ?? '');
                const note = String((item as { note?: unknown }).note ?? '');
                if (file.length === 0) continue;
                const notes = files.get(file) ?? new Set<string>();
                notes.add(note);
                files.set(file, notes);
              }
            }
            perAgent.push({
              summary:
                typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
                  ? parsed.summary.trim()
                  : processed.result.summary,
              files,
            });
          }
          if (perAgent.length > 0) {
            const allFiles = new Set<string>();
            for (const item of perAgent) for (const file of item.files.keys()) allFiles.add(file);
            const conflicts: string[] = [];
            for (const file of allFiles) {
              const involved = perAgent.filter((item) => item.files.has(file));
              if (involved.length < 2) continue;
              const notes = new Set<string>();
              for (const item of involved) {
                for (const note of item.files.get(file) ?? []) notes.add(note);
              }
              if (notes.size > 1) conflicts.push(`${file}: ${involved.length} 个子代理结论不一致`);
            }
            this.emit('subagent.aggregate', {
              count: perAgent.length,
              summary: perAgent.map((item) => item.summary).join('；').slice(0, 500),
              conflicts,
              resolution: conflicts.length > 0 ? 'manual_review' : 'consistent',
            });
            if (conflicts.length > 0) {
              this.history.push({
                role: 'system',
                content: `[多代理冲突] 以下文件存在不同判断：${conflicts.join('；')}。请先核对相关文件与证据，再决定采纳哪一结论或继续修改，不要盲目依赖单一子代理结果。`,
              });
            }
          }
        }

        let resultJoined = '';
        let errorSignature = '';
        for (const call of calls) {
          const result = results.get(call.callId)?.result;
          if (!result) continue;
          const contentText = result.content.map((block) => block.text).join('');
          resultJoined += `${result.ok}:${result.summary}:${contentText.length}:${contentText.slice(0, 120)}|`;
          if (!result.ok) errorSignature += `${result.summary.slice(0, 80)}|`;
        }
        const toolSignature = calls
          .map((call) => `${call.tool}:${stableStringify(call.input)}`)
          .sort()
          .join('|');
        const roundSignature = `${toolSignature}=>${resultJoined}`;
        const stall = stallDetector.recordRound(roundSignature, errorSignature);
        if (stall.stalled) {
          if (replanAttempts < maxReplans) {
            replanAttempts++;
            stallDetector.resetAfterReplan();
            this.history.push({
              role: 'system',
              content: `[任务重规划] 检测到${stall.reason}。请停止重复相同调用，换一种方案或向用户提问；若继续重复将终止任务。`,
            });
            this.emit('task.replan', { reason: stall.code, detail: stall.reason });
            this.persistCheckpoint('running', usage, openCalls);
            continue;
          }
          outcome = 'stalled';
          finalText = `任务陷入停滞：${stall.reason}`;
          this.emit('error', { code: 'TASK_STALLED', message: stall.reason, retryable: false });
          break;
        }
      }
      if (outcome === 'completed') {
        await this.runCritic(auditEvents, outcome, finalText);
      }
    } catch (err) {
      outcome = 'error';
      const message = err instanceof Error ? err.message : String(err);
      finalText = finalText || message;
      this.emit('error', { code: 'RUNTIME_ERROR', message, retryable: false });
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      this.sessionUsage = addUsage(this.sessionUsage, usage);
      if (outcome === 'completed') {
        this.checkpointStore?.remove(this.sessionId);
      } else {
        this.persistCheckpoint(outcome, { inputTokens: 0, outputTokens: 0 }, openCalls);
      }
      this.setState('idle');
      this.emit('turn.finished', {
        usage,
        durationMs: Date.now() - startedAt,
        outcome,
      });
      unsubscribeAudit?.();
      if (this.auditLog) {
        this.auditLog.append(
          buildAuditRecord({
            sessionId: this.sessionId,
            runId,
            user: this.auditUser,
            model: this.provider.name,
            events: auditEvents,
            startedAt,
            durationMs: Date.now() - startedAt,
            outcome,
            usage,
          }),
        );
      }
      if (this.traceRecorder) {
        try {
          this.traceRecorder.record(auditEvents, {
            sessionId: this.sessionId,
            model: this.provider.name,
            platform: this.platform ?? process.platform,
            sandboxTier: this.sandbox.tier,
            mode: this.policyMode,
          });
        } catch (err) {
          console.error('[loom] trace 写入失败:', err instanceof Error ? err.message : err);
        }
      }
    }

    return { outcome, text: finalText, usage };
  }

  private async requestUserAnswer(
    input: { question: string; options?: string[]; callId?: string },
    signal: AbortSignal,
  ): Promise<string | null> {
    if (!this.askUserHandler) return null;
    const callId = input.callId ?? `ask-${Date.now()}`;
    const options = input.options ?? [];
    this.setState('awaiting_user');
    this.emit('question.request', { callId, question: input.question, options });
    try {
      if (signal.aborted) return null;
      const answer = await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (value: string | null): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = (): void => finish(null);
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          Promise.resolve(
            this.askUserHandler!({ callId, question: input.question, options }),
          )
            .then(finish)
            .catch(() => finish(null));
        } catch {
          finish(null);
        }
      });
      return answer === null ? null : answer.trim();
    } finally {
      if (!signal.aborted) this.setState('tool_running');
    }
  }

  private emitProviderStatus(status: ProviderStatus): void {
    const key = JSON.stringify(status);
    if (key === this.providerStatusKey) return;
    this.providerStatusKey = key;
    this.emit('provider.status', status);
  }

  private syncProviderStatus(): void {
    const status = this.provider.getStatus?.();
    if (!status) return;
    if (!status.degraded && !status.offline && this.providerStatusKey === '') {
      this.providerStatusKey = JSON.stringify(status);
      return;
    }
    this.emitProviderStatus(status);
  }

  private async runCritic(events: readonly AnyLoomEvent[], outcome: RunOutcome, finalText: string): Promise<void> {
    if (!this.critic || outcome !== 'completed') return;
    const files = new Set<string>();
    const parts: string[] = [];
    for (const event of events) {
      if (event.type !== 'edit.proposed') continue;
      const data = event.data as {
        file?: string;
        hunks?: Array<{ lines?: Array<{ kind: string; text: string }> }>;
      };
      if (typeof data.file !== 'string' || data.file.length === 0) continue;
      files.add(data.file);
      const lines = (data.hunks ?? [])
        .flatMap((hunk) => hunk.lines ?? [])
        .map((line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`);
      if (lines.length > 0) parts.push(`### ${data.file}\n${lines.slice(0, 160).join('\n')}`);
    }
    if (files.size === 0) return;
    try {
      const review = await this.critic({
        files: [...files],
        diffSummary: parts.join('\n\n').slice(0, 6000),
        outcome,
        finalText,
      });
      if (!review) return;
      this.emit('critic.review', {
        ok: review.ok,
        summary: review.summary,
        issues: review.issues,
        files: [...files],
      });
    } catch (err) {
      console.error('[loom] Critic 审阅失败:', err instanceof Error ? err.message : err);
    }
  }

  private async loadProjectMemory(): Promise<string | undefined> {
    try {
      const file = await this.sandbox.workspace.readText('.loom/memory.md');
      const trimmed = file.text.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    } catch {
      return undefined;
    }
  }

  private async loadProjectRules(): Promise<string | undefined> {
    for (const candidate of ['.loom/rules', '.loom/rules.md']) {
      try {
        const file = await this.sandbox.workspace.readText(candidate);
        const trimmed = file.text.trim();
        if (trimmed.length > 0) return trimmed;
      } catch {
        // 文件不存在或不可读时尝试下一个候选。
      }
    }
    return undefined;
  }

  /** 发现项目技能（.trae/skills 与 .loom/skills）：目录注入上下文，正文由 skill 工具按需加载。 */
  private async loadProjectSkills(): Promise<Map<string, LoadedSkill>> {
    const result = new Map<string, LoadedSkill>();
    for (const skill of this.globalSkills) {
      if (!skill.name || result.has(skill.name)) continue;
      result.set(skill.name, skill);
    }
    for (const rootDir of ['.trae/skills', '.loom/skills']) {
      const entries = await this.sandbox.workspace.listDir(rootDir).catch(() => null);
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.kind !== 'dir') continue;
        const skillFile = `${rootDir}/${entry.name}/SKILL.md`;
        try {
          const file = await this.sandbox.workspace.readText(skillFile);
          const parsed = parseSkillDocument(file.text, entry.name);
          if (isSensitiveSkillName(parsed.name) || result.has(parsed.name)) continue;
          const references: string[] = [];
          const referenceDocs: Array<{ path: string; content: string }> = [];
          try {
            const refEntries = await this.sandbox.workspace.listDir(`${rootDir}/${entry.name}/references`);
            for (const ref of refEntries) {
              if (ref.kind === 'file' && /\.(md|txt)$/i.test(ref.name)) {
                const refPath = `references/${ref.name}`;
                references.push(refPath);
                try {
                  const refFile = await this.sandbox.workspace.readText(
                    `${rootDir}/${entry.name}/references/${ref.name}`,
                  );
                  referenceDocs.push({ path: refPath, content: refFile.text.slice(0, 40_000) });
                } catch {
                  // 参考文件不可读时只保留文件名。
                }
              }
            }
          } catch {
            // 没有 references 目录时忽略。
          }
          result.set(parsed.name, {
            name: parsed.name,
            description: parsed.description,
            content: file.text,
            references,
            referenceDocs,
            path: skillFile,
          });
        } catch {
          // SKILL.md 不存在或不可读时跳过该技能目录。
        }
      }
    }
    return result;
  }

  private async collectSnippets(enabled: boolean = this.retrievalEnabled): Promise<ContextSnippet[]> {
    if (!enabled || this.retrievalLimit <= 0) return [];
    let query = '';
    for (let i = this.history.length - 1; i >= 0; i--) {
      const message = this.history[i]!;
      if (message.role === 'user') {
        query = message.content.trim();
        break;
      }
    }
    if (query.length === 0) return [];
    try {
      const results = await this.codeIndex.search(query.slice(0, 800), { limit: this.retrievalLimit });
      return results.map((item) => ({
        path: item.path,
        startLine: item.startLine,
        endLine: item.endLine,
        symbol: item.symbol,
        text: item.text,
      }));
    } catch (err) {
      console.error('[loom] 自动检索片段失败，跳过 S3 注入:', err instanceof Error ? err.message : err);
      return [];
    }
  }

  private persistCheckpoint(
    status: CheckpointStatus,
    localUsage: Usage,
    openCalls: PendingToolCall[],
  ): void {
    if (!this.checkpointStore) return;
    this.checkpointStore.save({
      version: 1,
      sessionId: this.sessionId,
      updatedAt: Date.now(),
      messages: [...this.history],
      todo: [...this.todo],
      openCalls,
      usage: addUsage(this.sessionUsage, localUsage),
      eventSeq: this.bus.lastSeq,
      status,
    });
  }

  private emit<T extends EventType>(type: T, data: EventMap[T]): void {
    this.bus.append(this.sessionId, type, data);
  }

  private setState(state: SessionState): void {
    this.state = state;
    this.emit('session.state', {
      state,
      todo: this.todo,
      budget: this.lastBudget,
    });
  }
}

