import type {
  ContextPolicyConfig,
  ModelMessage,
  ModelProvider,
  VerifyPolicyConfig,
} from '@loom/protocol';
import { isSensitivePath } from '@loom/protocol';
import { ContextEngine, type StructuredSummarizer } from '@loom/context';
import { PatchEngine, type UndoAllResult, type UndoResult } from '@loom/patch';
import {
  CodeIndex,
  type EmbeddingProvider,
  type SearchReranker,
  type VectorStore,
} from '@loom/indexer';
import { createSandbox, type CloudHypervisorConfig, type RemoteVmConfig, type Sandbox, type SandboxTier } from '@loom/sandbox';
import {
  createBuiltinRegistry,
  loadMcpServersFromEnv,
  type McpServerConfig,
  type ToolRegistry,
} from '@loom/tools';
import path from 'node:path';
import type { CheckpointStore } from '../domain/checkpoint.ts';
import type { PolicyMode } from '../domain/policy.ts';
import type { EventStore, RuntimeEventBus } from '../domain/ports.ts';
import type { QuotaLimits } from '../domain/quota.ts';
import type { WorkflowEventStore } from '../domain/harness/workflow/state.ts';
import type {
  ApprovalHandler,
  AskUserHandler,
  CriticInput,
  CriticResult,
} from '../application/contracts.ts';
import { AgentRuntimeCore, type AgentRuntimeDeps } from '../application/agent-runtime.ts';
import { ArtifactStore } from '../infrastructure/artifacts.ts';
import { JsonlAuditLog } from '../infrastructure/audit-log.ts';
import { FileCheckpointStore } from '../infrastructure/checkpoint-store.ts';
import { EventBus } from '../infrastructure/event-bus.ts';
import { JsonlEventStore } from '../infrastructure/event-store.ts';
import { createTraceRecorder } from '../infrastructure/trace.ts';
import { WorkflowStore } from '../infrastructure/workflow-store.ts';
import { loadGlobalSkillsFromRoots } from '../infrastructure/global-skills.ts';

const DENY_APPROVAL: ApprovalHandler = async () => false;

export interface AgentRuntimeOptions {
  workspaceRoot: string;
  provider: ModelProvider;
  registry?: ToolRegistry;
  context?: ContextEngine;
  bus?: RuntimeEventBus;
  eventStore?: EventStore;
  eventLogPath?: string;
  maxRetainedEvents?: number;
  artifactStore?: ArtifactStore;
  artifactThresholdBytes?: number;
  patch?: PatchEngine;
  checkpointStore?: CheckpointStore;
  checkpointDir?: string;
  sandbox?: Sandbox;
  sandboxTier?: SandboxTier;
  remoteVm?: RemoteVmConfig;
  cloudHypervisor?: CloudHypervisorConfig;
  summarizer?: StructuredSummarizer;
  compactAtRatio?: number;
  codeIndex?: CodeIndex;
  searchReranker?: SearchReranker;
  embeddingProvider?: EmbeddingProvider;
  vectorStore?: VectorStore;
  subagentProvider?: ModelProvider;
  auditLogPath?: string;
  traceLogPath?: string;
  auditUser?: string;
  /** 系统契约版本（Prompt 灰度）；默认 v1。 */
  promptVersion?: string;
  /** Critic 审阅执行器（由 Gateway 提供，按触发策略返回 null 跳过）。 */
  critic?: (input: CriticInput) => Promise<CriticResult | null>;
  quota?: QuotaLimits;
  /** 单轮工具调用总时长预算（毫秒）。 */
  toolRoundBudgetMs?: number;
  /** F-21 子代理最大并发数与单子代理最大步数预算。 */
  subagentMaxConcurrent?: number;
  subagentMaxSteps?: number;
  sessionId?: string;
  approval?: ApprovalHandler;
  askUser?: AskUserHandler;
  policyMode?: PolicyMode;
  platform?: NodeJS.Platform;
  maxSteps?: number;
  maxReplans?: number;
  /** MCP 服务器配置；未设置时读取 LOOM_MCP_SERVERS（JSON 字符串或文件路径）。 */
  mcpServers?: McpServerConfig[];
  /** S2 项目规则覆盖；未设置时自动读取工作区 .loom/rules 或 .loom/rules.md。 */
  projectRules?: string;
  /** 项目记忆覆盖；未设置时自动读取工作区 .loom/memory.md。 */
  projectMemory?: string;
  /** 是否在每轮推理前自动注入 S3 代码检索片段（默认开启）。 */
  retrieval?: boolean;
  /** S3 检索片段数量上限（默认 5）。 */
  retrievalLimit?: number;
  /** 恢复历史会话时注入的既有对话上下文（不含系统提示词）。 */
  initialHistory?: readonly ModelMessage[];
  /** 全局技能目录列表（如本地 Trae ~/.trae-cn/skills、builtin_skills、plugins）。 */
  globalSkillRoots?: string[];
  /** 访问权限模式读取回调；默认 manual（或环境变量 LOOM_ACCESS_MODE）。 */
  getAccessMode?: () => import('@loom/protocol').AccessMode;
  /** 自动审批（AI 审核）回调。 */
  reviewApproval?: import('../application/contracts.ts').ApprovalReviewer;
  /** 上下文策略（省略/外存/摘要，T0~T4）；缺省 summarize。 */
  contextPolicy?: ContextPolicyConfig;
  /** 验证门配置（todo / critic / diagnostics 三路合并与修复轮上限）。 */
  verifyPolicy?: VerifyPolicyConfig;
  /** 工作流事件溯源存储（缺省 .loom/runs）。 */
  workflowStore?: WorkflowEventStore;
}

/** 组合根：把应用层端口解析为默认基础设施适配器。 */
export function resolveRuntimeDeps(opts: AgentRuntimeOptions): AgentRuntimeDeps {
  const store = opts.eventStore ?? (opts.eventLogPath ? new JsonlEventStore(opts.eventLogPath) : undefined);
  const bus = opts.bus ?? new EventBus({ store, maxEvents: opts.maxRetainedEvents });
  const sandbox =
    opts.sandbox ??
    createSandbox(opts.workspaceRoot, {
      tier: opts.sandboxTier ?? 'A',
      ...(opts.remoteVm ? { remoteVm: opts.remoteVm } : {}),
      ...(opts.cloudHypervisor ? { cloudHypervisor: opts.cloudHypervisor } : {}),
    });
  const registry = opts.registry ?? createBuiltinRegistry();
  const context =
    opts.context ??
    new ContextEngine({
      summarizer: opts.summarizer,
      compactAtRatio: opts.compactAtRatio,
      ...(opts.promptVersion ? { promptVersion: opts.promptVersion } : {}),
    });
  const artifacts = opts.artifactStore ?? new ArtifactStore();
  const patch = opts.patch ?? new PatchEngine(sandbox.workspace, { denyPaths: isSensitivePath });
  const codeIndex =
    opts.codeIndex ??
    new CodeIndex(sandbox.workspace, {
      ...(opts.searchReranker ? { reranker: opts.searchReranker } : {}),
      ...(opts.embeddingProvider ? { embeddingProvider: opts.embeddingProvider } : {}),
      ...(opts.vectorStore ? { vectorStore: opts.vectorStore } : {}),
    });
  const mcpConfigs = opts.mcpServers ?? loadMcpServersFromEnv();
  const checkpointStore =
    opts.checkpointStore ?? (opts.checkpointDir ? new FileCheckpointStore(opts.checkpointDir) : undefined);
  const globalSkills =
    opts.globalSkillRoots && opts.globalSkillRoots.length > 0
      ? loadGlobalSkillsFromRoots(opts.globalSkillRoots)
      : [];
  return {
    sessionId: opts.sessionId ?? 'session-local',
    provider: opts.provider,
    bus,
    sandbox,
    registry,
    context,
    artifacts,
    patch,
    codeIndex,
    artifactThresholdBytes: opts.artifactThresholdBytes ?? 8 * 1024,
    ...(opts.subagentProvider ? { subagentProvider: opts.subagentProvider } : {}),
    approval: opts.approval ?? DENY_APPROVAL,
    ...(opts.askUser ? { askUser: opts.askUser } : {}),
    policyMode: opts.policyMode ?? 'interactive',
    ...(opts.platform ? { platform: opts.platform } : {}),
    maxSteps: opts.maxSteps ?? 500,
    maxReplans: opts.maxReplans ?? 1,
    ...(opts.projectRules !== undefined ? { projectRules: opts.projectRules } : {}),
    ...(opts.projectMemory !== undefined ? { projectMemory: opts.projectMemory } : {}),
    retrievalEnabled: opts.retrieval ?? true,
    retrievalLimit: Math.max(0, Math.min(20, opts.retrievalLimit ?? 5)),
    ...(mcpConfigs.length > 0 ? { mcpServers: mcpConfigs } : {}),
    ...(opts.critic ? { critic: opts.critic } : {}),
    ...(checkpointStore ? { checkpointStore } : {}),
    ...(opts.auditLogPath ? { auditLog: new JsonlAuditLog(opts.auditLogPath) } : {}),
    ...(opts.traceLogPath ? { traceRecorder: createTraceRecorder(opts.traceLogPath) } : {}),
    auditUser: opts.auditUser ?? process.env.USER ?? process.env.USERNAME ?? 'local',
    ...(opts.quota ? { quota: opts.quota } : {}),
    ...(opts.toolRoundBudgetMs !== undefined ? { toolRoundBudgetMs: opts.toolRoundBudgetMs } : {}),
    ...(opts.subagentMaxConcurrent !== undefined
      ? { subagentMaxConcurrent: opts.subagentMaxConcurrent }
      : {}),
    ...(opts.subagentMaxSteps !== undefined ? { subagentMaxSteps: opts.subagentMaxSteps } : {}),
    ...(opts.initialHistory ? { initialHistory: opts.initialHistory } : {}),
    ...(globalSkills.length > 0 ? { globalSkills } : {}),
    ...(opts.getAccessMode ? { getAccessMode: opts.getAccessMode } : {}),
    ...(opts.reviewApproval ? { reviewApproval: opts.reviewApproval } : {}),
    ...(opts.contextPolicy ? { contextPolicy: opts.contextPolicy } : {}),
    ...(opts.verifyPolicy ? { verifyPolicy: opts.verifyPolicy } : {}),
    workflowStore: opts.workflowStore ?? new WorkflowStore(path.join(opts.workspaceRoot, '.loom', 'runs')),
  };
}

/** 对外公开的 AgentRuntime 组合根入口，保持上层仅依赖包级门面。 */
export class AgentRuntime extends AgentRuntimeCore {
  constructor(opts: AgentRuntimeOptions) {
    super(resolveRuntimeDeps(opts));
  }
}

export type { UndoAllResult, UndoResult };
