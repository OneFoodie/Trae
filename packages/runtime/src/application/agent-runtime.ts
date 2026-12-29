import type {
  AccessMode,
  BudgetSnapshot,
  ContextPolicyConfig,
  EventMap,
  EventType,
  FileEditSummary,
  ModelMessage,
  ModelProvider,
  SessionState,
  TodoItem,
  Usage,
  VerifyPolicyConfig,
} from '@loom/protocol';
import {
  ContextEngine,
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
  RunWorkflowInput,
  ToolContext,
  ToolRegistry,
  WorkflowControlInput,
  WorkflowToolResult,
} from '@loom/tools';
import { buildAuditRecord, type AuditLogPort } from '../domain/audit.ts';
import type {
  CheckpointStatus,
  CheckpointStore,
  PendingToolCall,
} from '../domain/checkpoint.ts';
import { evaluateCommand, type PolicyMode } from '../domain/policy.ts';
import type {
  ArtifactRepository,
  RuntimeEventBus,
  TraceRecorder,
} from '../domain/ports.ts';
import {
  consumeLedger,
  createQuotaAccount,
  refundGranted,
  type QuotaAccount,
  type QuotaLedger,
  type QuotaLimits,
} from '../domain/quota.ts';
import { resolveHarnessContextPolicy } from '../domain/harness/context-policy.ts';
import type { WorkflowEventStore } from '../domain/harness/workflow/state.ts';
import {
  resolveVerifyPolicy,
  type ResolvedVerifyPolicy,
} from '../domain/harness/verify-policy.ts';
import { isSensitiveSkillName, parseSkillDocument } from '../domain/skill.ts';
import { addUsage } from '../domain/task-loop.ts';
import type {
  ApprovalHandler,
  ApprovalReviewer,
  AskUserHandler,
  CriticInput,
  CriticResult,
  RunTaskOptions,
  RunTaskResult,
} from './contracts.ts';
import { createToolContext } from './harness/action-stage.ts';
import { ApprovalService } from './harness/approval-service.ts';
import { ContextStage } from './harness/context-stage.ts';
import { InferenceStage } from './harness/inference-stage.ts';
import type { TurnAuditInput, TurnHost, TurnToolContextInput } from './harness/turn-host.ts';
import { runTurn } from './harness/turn-runner.ts';
import { VerifyStage, type VerifyCommandResult } from './harness/verify-stage.ts';
import { SubagentPool } from './subagent-pool.ts';
import { ToolExecutionService } from './tool-executor.ts';
import { WorkflowRuntimeService } from './workflow/workflow-runtime-service.ts';
import type { WorkflowRunSummary } from './workflow/workflow-scheduler.ts';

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
  /** 上下文策略配置（省略/外存/摘要，T0~T4）；缺省沿用 summarize（既有行为）。 */
  contextPolicy?: ContextPolicyConfig;
  /** 验证门配置（todo / critic / diagnostics 三路合并与修复轮上限）。 */
  verifyPolicy?: VerifyPolicyConfig;
  /** 工作流事件溯源存储（缺省由组合根注入 .loom/runs）。 */
  workflowStore?: WorkflowEventStore;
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
  private readonly checkpointStore?: CheckpointStore;
  private readonly auditLog: AuditLogPort | undefined;
  private readonly traceRecorder: TraceRecorder | undefined;
  private readonly auditUser: string;
  private readonly auditEventsEnabled: boolean;
  private quota: QuotaLimits | undefined;
  private readonly globalSkills: readonly LoadedSkill[];
  private readonly getAccessMode: () => AccessMode;
  private readonly reviewApproval: ApprovalReviewer | undefined;
  private readonly toolExecutor: ToolExecutionService;
  private readonly approvalService: ApprovalService;
  private readonly contextStage: ContextStage;
  private readonly inferenceStage: InferenceStage;
  private readonly verifyStage: VerifyStage;
  private readonly subagentPool: SubagentPool;
  private readonly workflowService: WorkflowRuntimeService;
  private readonly contextPolicy: ContextPolicyConfig | undefined;
  private readonly verifyPolicy: ResolvedVerifyPolicy;
  private readonly quotaAccount: QuotaAccount;
  private forceApproval = false;
  private approvalAttemptSeq = 0;
  private verifyCommandSeq = 0;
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
    this.checkpointStore = deps.checkpointStore;
    this.auditLog = deps.auditLog;
    this.traceRecorder = deps.traceRecorder;
    this.auditUser = deps.auditUser;
    this.verifyPolicy = resolveVerifyPolicy(deps.verifyPolicy);
    this.auditEventsEnabled = Boolean(
      this.auditLog ||
        this.traceRecorder ||
        deps.critic ||
        this.verifyPolicy.diagnostics.length > 0,
    );
    this.quota = deps.quota;
    this.quotaAccount = createQuotaAccount(this.quota ?? {});
    this.globalSkills = deps.globalSkills ?? [];
    this.getAccessMode = deps.getAccessMode ?? (() => 'manual');
    this.reviewApproval = deps.reviewApproval;
    this.contextPolicy = deps.contextPolicy
      ? resolveHarnessContextPolicy(deps.contextPolicy)
      : undefined;
    this.lastBudget = { used: 0, limit: this.context.limitTokens, compacted: false };
    // 省略过期工具观察时把完整输出写入 artifact 存储，占位符可由 read_artifact 回取。
    this.context.setElisionSink(this.artifacts);

    this.approvalService = new ApprovalService({
      approval: deps.approval,
      getAccessMode: () => this.getEffectiveAccessMode(),
      ...(this.reviewApproval ? { reviewApproval: this.reviewApproval } : {}),
      setState: (state) => this.setState(state),
      emit: <T extends EventType>(type: T, data: EventMap[T]) => this.emit(type, data),
    });
    this.contextStage = new ContextStage({
      context: this.context,
      getProvider: () => this.provider,
      getCodeIndex: () => this.codeIndex,
      retrievalEnabled: this.retrievalEnabled,
      retrievalLimit: this.retrievalLimit,
      ...(this.contextPolicy ? { policy: this.contextPolicy } : {}),
    });
    this.inferenceStage = new InferenceStage({
      getProvider: () => this.provider,
      getState: () => this.state,
      setState: (state) => this.setState(state),
      emit: <T extends EventType>(type: T, data: EventMap[T]) => this.emit(type, data),
    });
    this.verifyStage = new VerifyStage({
      ...(deps.critic ? { critic: deps.critic } : {}),
      emit: <T extends EventType>(type: T, data: EventMap[T]) => this.emit(type, data),
    });
    this.toolExecutor = new ToolExecutionService({
      registry: this.registry,
      sandbox: this.sandbox,
      artifacts: this.artifacts,
      parallelTools: this.provider.capabilities?.parallelTools ?? true,
      policyMode: this.policyMode,
      platform: this.platform,
      approval: deps.approval,
      approvalRemember: this.approvalService.remember,
      getApprovalAttemptId: () => this.approvalService.currentAttemptId,
      getAccessMode: () => this.getEffectiveAccessMode(),
      ...(this.reviewApproval ? { reviewApproval: this.reviewApproval } : {}),
      artifactThresholdBytes: this.artifactThresholdBytes,
      ...(deps.toolRoundBudgetMs !== undefined ? { toolRoundBudgetMs: deps.toolRoundBudgetMs } : {}),
      emit: (type, data) => this.emit(type, data),
      setState: (state) => this.setState(state),
      pushHistory: (message) => this.history.push(message),
    });
    this.subagentPool = new SubagentPool(
      {
        registry: this.registry,
        sandbox: this.sandbox,
        artifacts: this.artifacts,
        getProvider: () => this.provider,
        getSubagentProvider: () => this.subagentProvider,
        patch: this.patch,
        search: this.codeIndex,
        getPolicyMode: () => this.policyMode,
        getPlatform: () => this.platform,
        approval: (request) => this.approvalService.approve(request),
        emit: <T extends EventType>(type: T, data: EventMap[T]) => this.emit(type, data),
      },
      {
        ...(deps.subagentMaxConcurrent !== undefined
          ? { maxConcurrent: deps.subagentMaxConcurrent }
          : {}),
        ...(deps.subagentMaxSteps !== undefined ? { maxSteps: deps.subagentMaxSteps } : {}),
      },
    );
    this.workflowService = new WorkflowRuntimeService({
      patch: this.patch,
      subagentPool: this.subagentPool,
      ...(deps.workflowStore ? { store: deps.workflowStore } : {}),
      getShadowSeq: () => this.patch.currentSnapshotSeq(),
      emit: (type, data) => this.emit(type, data),
      refundQuota: (tokens) => refundGranted(this.quotaAccount, { tokens }),
      approve: async (approval) =>
        this.approvalService.approve({
          callId: `workflow:${approval.runId}:${approval.action}:${Date.now().toString(36)}`,
          tool: 'workflow_control',
          input: {
            runId: approval.runId,
            action: approval.action,
            nodeIds: approval.nodeIds,
          },
          reason: approval.reason,
        }),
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

  /** 真实消耗台账（只增不减）：与可返还的授予额度分离，供审计/预算观测使用。 */
  get usageLedger(): Readonly<QuotaLedger> {
    return { ...this.quotaAccount.ledger };
  }

  /** 当前可用额度（回退重跑时可经 quota 退款语义返还）。 */
  get grantedQuota(): QuotaLimits {
    return { ...this.quotaAccount.granted };
  }

  /** 手动压缩上下文（/compact）：把历史按用户回合切分并摘要旧内容，保留最近一段。 */
  async compactHistory(): Promise<BudgetSnapshot> {
    if (this.history.length === 0) return this.lastBudget;
    const assembled = await this.context.assembleAsync({
      history: this.history,
      forceCompact: true,
      ...(this.contextPolicy ? { policy: this.contextPolicy } : {}),
    });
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
      ...(assembled.elision ? { elision: assembled.elision } : {}),
    });
    if (assembled.elision) this.emit('context.elided', assembled.elision);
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
    this.quotaAccount.granted = { ...(limits ?? {}) };
  }

  /** 热更新模型 Provider（设置变更后下一条消息生效，不打断当前任务）。 */
  setProvider(provider: ModelProvider): void {
    this.provider = provider;
    this.inferenceStage.resetProviderStatus();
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
    this.subagentPool.setLimits(limits);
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

  /** 公开工作流入口（CLI/桌面端直调）：启动并按定义执行到终态/暂停。 */
  async runWorkflow(
    input: RunWorkflowInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<WorkflowToolResult> {
    const skills = await this.loadProjectSkills();
    return this.workflowService.run(input, {
      skills,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  /** 公开工作流控制入口：pause/resume/cancel/skip/retry/rewind/restore/fork。 */
  controlWorkflow(input: WorkflowControlInput): Promise<WorkflowToolResult> {
    return this.workflowService.control(input);
  }

  /** 列出当前会话可见的工作流运行（含事件存储中已持久化的运行）。 */
  listWorkflows(): WorkflowRunSummary[] {
    return this.workflowService.listSummaries();
  }

  /** 查询单个工作流运行摘要；不存在返回 undefined。 */
  getWorkflowRun(runId: string): WorkflowRunSummary | undefined {
    return this.workflowService.getSummary(runId);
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

  /** 显式清空审批记忆（会话分叉等场景使用；正常每轮会自动开启新 attempt）。 */
  clearApprovalMemory(): void {
    this.approvalService.clear();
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
    return runTurn(this.createTurnHost(), userText, opts, resume);
  }

  /** 为单轮执行构造宿主适配器：把私有状态与协作者以最小接口暴露给 turn-runner 与各阶段。 */
  private createTurnHost(): TurnHost {
    return {
      sessionId: this.sessionId,
      bus: this.bus,
      auditEventsEnabled: this.auditEventsEnabled,
      maxSteps: this.maxSteps,
      maxReplans: this.maxReplans,
      contextStage: this.contextStage,
      inferenceStage: this.inferenceStage,
      verifyStage: this.verifyStage,
      subagentPool: this.subagentPool,
      approvalService: this.approvalService,
      toolExecutor: this.toolExecutor,
      getProvider: () => this.provider,
      getQuota: () => this.quota,
      getToolExecutor: () => this.toolExecutor,
      setForcedApproval: (enabled) => {
        this.forceApproval = enabled;
      },
      recordConsumption: (delta) => consumeLedger(this.quotaAccount, delta),
      beginApprovalAttempt: () => this.beginApprovalAttempt(),
      hasAskUser: () => this.askUserHandler !== undefined,
      getVerifyPolicy: () => this.verifyPolicy,
      runVerifyCommand: (command, signal) => this.runVerifyCommand(command, signal),
      getHistory: () => this.history,
      getTodo: () => this.todo,
      setTodo: (items) => {
        this.todo = items;
      },
      getState: () => this.state,
      setState: (state) => this.setState(state),
      setBudget: (budget) => {
        this.lastBudget = budget;
      },
      getSessionUsage: () => this.sessionUsage,
      setSessionUsage: (usage) => {
        this.sessionUsage = usage;
      },
      getSessionToolCalls: () => this.sessionToolCalls,
      setSessionToolCalls: (count) => {
        this.sessionToolCalls = count;
      },
      emit: <T extends EventType>(type: T, data: EventMap[T]) => this.emit(type, data),
      loadCheckpoint: () => this.checkpointStore?.load(this.sessionId),
      saveCheckpoint: (status, localUsage, openCalls) =>
        this.persistCheckpoint(status, localUsage, openCalls),
      removeCheckpoint: () => {
        this.checkpointStore?.remove(this.sessionId);
      },
      appendAudit: (input: TurnAuditInput) => this.appendAudit(input),
      recordTrace: (events) => this.recordTrace(events),
      resolveProjectRules: async () =>
        this.projectRules !== undefined ? this.projectRules : await this.loadProjectRules(),
      resolveProjectMemory: async () =>
        this.projectMemory !== undefined ? this.projectMemory : await this.loadProjectMemory(),
      loadProjectSkills: () => this.loadProjectSkills(),
      connectMcpIfNeeded: async () => {
        if (!this.mcpManager) return;
        try {
          await this.mcpManager.connect();
        } catch (err) {
          console.error('[loom] MCP 初始化失败:', err instanceof Error ? err.message : err);
        }
      },
      getToolSpecs: () => this.registry.specs(this.activatedTools),
      buildToolContext: (input: TurnToolContextInput): ToolContext =>
        createToolContext({
          workspace: this.sandbox.workspace,
          sandbox: this.sandbox,
          artifacts: this.artifacts,
          patch: this.patch,
          search: this.codeIndex,
          spawnAgent: input.spawnAgent,
          askUser: (request) => this.requestUserAnswer(request, input.signal),
          skills: input.skills,
          webSearchConfig: this.webSearchConfig,
          registry: this.registry,
          getMcpManager: () => this.mcpManager,
          activatedTools: this.activatedTools,
          signal: input.signal,
          setTodo: (items) => {
            this.todo = items;
            this.setState(this.state);
          },
          runWorkflow: (request) =>
            this.workflowService.run(request, {
              skills: input.skills,
              ...(input.signal ? { signal: input.signal } : {}),
            }),
          workflowControl: (request) => this.workflowService.control(request),
        }),
    };
  }

  /** 高风险任务（预算策略要求）强制使用人工审批，覆盖 full/auto 访问模式。 */
  private getEffectiveAccessMode(): AccessMode {
    return this.forceApproval ? 'manual' : this.getAccessMode();
  }

  /** 开启新的审批尝试作用域：旧记忆全部失效，保证恢复/分叉/回退后重新审批。 */
  private beginApprovalAttempt(): void {
    const attemptId = `${this.sessionId}:${Date.now().toString(36)}:${++this.approvalAttemptSeq}`;
    this.approvalService.beginAttempt(attemptId);
  }

  /** 执行一条验证诊断命令：先过命令策略与审批（含强制审批），再交给沙箱执行。 */
  private async runVerifyCommand(
    command: string,
    signal: AbortSignal,
  ): Promise<VerifyCommandResult> {
    const decision = evaluateCommand(command, {
      ...(this.platform ? { platform: this.platform } : {}),
      mode: this.policyMode,
    });
    if (decision.decision === 'deny') {
      return { ok: false, exitCode: null, output: `策略拒绝诊断命令：${decision.reason}` };
    }
    if (decision.decision === 'ask') {
      if (this.policyMode === 'ci') {
        return {
          ok: false,
          exitCode: null,
          output: `CI 模式无人值守，拒绝需审批的诊断命令：${decision.reason}`,
        };
      }
      const approved = await this.approvalService.approve({
        callId: `verify:${++this.verifyCommandSeq}`,
        tool: 'run_command',
        input: { command },
        reason: decision.reason,
      });
      if (!approved) {
        return { ok: false, exitCode: null, output: `诊断命令审批被拒绝：${decision.reason}` };
      }
    }
    try {
      const result = await this.sandbox.exec(command, {
        timeoutMs: this.verifyPolicy.diagnosticTimeoutMs,
        signal,
      });
      const output = [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n');
      return { ok: result.ok && result.exitCode === 0, exitCode: result.exitCode, output };
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        output: err instanceof Error ? err.message : String(err),
      };
    }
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

  private appendAudit(input: TurnAuditInput): void {
    if (!this.auditLog) return;
    this.auditLog.append(
      buildAuditRecord({
        sessionId: this.sessionId,
        runId: input.runId,
        user: this.auditUser,
        model: this.provider.name,
        events: input.events,
        startedAt: input.startedAt,
        durationMs: input.durationMs,
        outcome: input.outcome,
        usage: input.usage,
      }),
    );
  }

  private recordTrace(events: TurnAuditInput['events']): void {
    if (!this.traceRecorder) return;
    try {
      this.traceRecorder.record(events, {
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
