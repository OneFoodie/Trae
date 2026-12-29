import type {
  AnyLoomEvent,
  BudgetSnapshot,
  EventMap,
  EventType,
  ModelMessage,
  ModelProvider,
  ModelToolSpec,
  SessionState,
  TodoItem,
  ToolResult,
  Usage,
} from '@loom/protocol';
import type { LoadedSkill, SpawnAgentInput, ToolContext } from '@loom/tools';
import type {
  CheckpointStatus,
  PendingToolCall,
  SessionCheckpoint,
} from '../../domain/checkpoint.ts';
import type { RuntimeEventBus } from '../../domain/ports.ts';
import type { QuotaLedger, QuotaLimits } from '../../domain/quota.ts';
import type { ResolvedVerifyPolicy } from '../../domain/harness/verify-policy.ts';
import type { RunOutcome } from '../contracts.ts';
import type { SubagentPool } from '../subagent-pool.ts';
import type { ToolExecutionService } from '../tool-executor.ts';
import type { ApprovalService } from './approval-service.ts';
import type { ContextStage } from './context-stage.ts';
import type { InferenceStage } from './inference-stage.ts';
import type { VerifyCommandResult, VerifyStage } from './verify-stage.ts';

export interface TurnAuditInput {
  runId: string;
  events: readonly AnyLoomEvent[];
  startedAt: number;
  durationMs: number;
  outcome: RunOutcome;
  usage: Usage;
}

export interface TurnToolContextInput {
  signal: AbortSignal;
  skills: ReadonlyMap<string, LoadedSkill>;
  spawnAgent: (input: SpawnAgentInput) => Promise<ToolResult>;
}

/** 单轮执行期间需要在阶段之间共享的可变状态。 */
export interface TurnState {
  openCalls: PendingToolCall[];
}

/**
 * 单轮执行宿主：AgentRuntimeCore 通过适配器向 turn-runner 暴露状态与协作者。
 * 各阶段只依赖此接口，不直接触碰 AgentRuntimeCore 私有字段，便于独立测试与后续替换策略。
 */
export interface TurnHost {
  readonly sessionId: string;
  readonly bus: RuntimeEventBus;
  readonly auditEventsEnabled: boolean;
  readonly maxSteps: number;
  readonly maxReplans: number;
  readonly contextStage: ContextStage;
  readonly inferenceStage: InferenceStage;
  readonly verifyStage: VerifyStage;
  readonly subagentPool: SubagentPool;
  readonly approvalService: ApprovalService;
  readonly toolExecutor: ToolExecutionService;

  getProvider(): ModelProvider;
  getQuota(): QuotaLimits | undefined;
  getToolExecutor(): ToolExecutionService;
  /** 高风险任务开启强制人工审批（覆盖 full/auto 访问模式）；finally 中必须复位。 */
  setForcedApproval(enabled: boolean): void;
  /** 记录本轮真实消耗到只增不减的用量台账。 */
  recordConsumption(delta: Partial<QuotaLedger>): void;
  /** 开启新的审批尝试作用域：旧审批记忆失效（恢复/分叉/回退不跨代复用）。 */
  beginApprovalAttempt(): void;
  /** 是否配置了 ask_user 通道：停滞升级到 ask_user 级时才进入该分支。 */
  hasAskUser(): boolean;
  getVerifyPolicy(): ResolvedVerifyPolicy;
  /** 经命令策略/审批与沙箱执行一条诊断命令（仅验证门使用）。 */
  runVerifyCommand(command: string, signal: AbortSignal): Promise<VerifyCommandResult>;

  getHistory(): ModelMessage[];
  getTodo(): readonly TodoItem[];
  setTodo(items: TodoItem[]): void;
  getState(): SessionState;
  setState(state: SessionState): void;
  setBudget(budget: BudgetSnapshot): void;
  getSessionUsage(): Usage;
  setSessionUsage(usage: Usage): void;
  getSessionToolCalls(): number;
  setSessionToolCalls(count: number): void;

  emit<T extends EventType>(type: T, data: EventMap[T]): void;

  loadCheckpoint(): SessionCheckpoint | undefined;
  saveCheckpoint(status: CheckpointStatus, localUsage: Usage, openCalls: PendingToolCall[]): void;
  removeCheckpoint(): void;

  appendAudit(input: TurnAuditInput): void;
  recordTrace(events: readonly AnyLoomEvent[]): void;

  resolveProjectRules(): Promise<string | undefined>;
  resolveProjectMemory(): Promise<string | undefined>;
  loadProjectSkills(): Promise<Map<string, LoadedSkill>>;
  connectMcpIfNeeded(): Promise<void>;

  getToolSpecs(): ModelToolSpec[];
  buildToolContext(input: TurnToolContextInput): ToolContext;
}
