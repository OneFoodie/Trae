import type {
  AccessMode,
  EventMap,
  EventType,
  ModelMessage,
  PolicyDecision,
  SessionState,
  ToolCall,
  ToolResult,
} from '@loom/protocol';
import { wrapUntrusted } from '@loom/context';
import { hashNormalized, parseUnifiedDiff } from '@loom/patch';
import type { Sandbox } from '@loom/sandbox';
import type { ToolContext, ToolDef, ToolRegistry } from '@loom/tools';
import type { PendingToolCall } from '../domain/checkpoint.ts';
import { approvalKey, describeCall } from '../domain/task-loop.ts';
import { evaluateToolCall, type PolicyMode } from '../domain/policy.ts';
import type { ArtifactRepository } from '../domain/ports.ts';
import type {
  ApprovalReviewDecision,
  ApprovalReviewer,
  ProcessedToolResult,
} from './contracts.ts';

export interface ToolExecutionHost {
  registry: ToolRegistry;
  sandbox: Sandbox;
  artifacts: ArtifactRepository;
  parallelTools: boolean;
  policyMode: PolicyMode;
  platform?: NodeJS.Platform;
  approval: (request: {
    callId: string;
    tool: string;
    input: Record<string, unknown>;
    reason: string;
  }) => Promise<boolean | { approved: boolean; remember?: boolean }>;
  approvalRemember: Map<string, boolean>;
  /** 当前审批作用域标识（attempt/generation 维度），使旧审批不跨代复用。 */
  getApprovalAttemptId?: () => string;
  getAccessMode?: () => AccessMode;
  reviewApproval?: ApprovalReviewer;
  artifactThresholdBytes: number;
  /** 单轮工具调用总时长预算（毫秒）；超出后未执行的调用返回结构化预算错误。默认 5 分钟。 */
  toolRoundBudgetMs?: number;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
  setState: (state: SessionState) => void;
  pushHistory: (message: ModelMessage) => void;
}

/**
 * 工具执行应用服务：封装策略评估、审批门、并发调度、结果外置与编辑事件发布。
 * 与 AgentRuntime 的循环解耦，便于单独测试策略/审批/结果处理行为。
 */
export class ToolExecutionService {
  constructor(private readonly host: ToolExecutionHost) {}

  async buildPendingCalls(calls: ToolCall[]): Promise<PendingToolCall[]> {
    const pending: PendingToolCall[] = [];
    for (const call of calls) {
      const entry: PendingToolCall = { callId: call.callId, tool: call.tool, input: call.input };
      const beforeHashes = await this.snapshotTargetHashes(call);
      if (beforeHashes) entry.beforeHashes = beforeHashes;
      pending.push(entry);
    }
    return pending;
  }

  /** 未实际执行（配额/策略等）的工具调用也走统一结果外置与事件发布。 */
  processRejectedCall(
    call: ToolCall,
    summary: string,
    retryable = false,
    error?: { code: string; suggested_action?: string; context?: Record<string, unknown> },
  ): ProcessedToolResult {
    const processed = this.processResult(
      call,
      this.errorResult(summary, retryable, error?.code ?? 'TOOL_REJECTED', error?.suggested_action, error?.context),
    );
    this.emitToolResult(call, processed.result);
    return processed;
  }

  async reconcileOpenCalls(pendingCalls: PendingToolCall[], toolCtx: ToolContext): Promise<void> {
    const execCall = (call: ToolCall) =>
      this.host.registry.execute(call.tool, call.input, { ...toolCtx, toolCallId: call.callId });
    for (const pending of pendingCalls) {
      const call: ToolCall = { callId: pending.callId, tool: pending.tool, input: pending.input };
      const def = this.host.registry.get(pending.tool);
      let processed: ProcessedToolResult;
      if (def && def.sideEffect === 'read') {
        const result = await execCall(call);
        processed = this.processResult(call, result);
        this.emitToolResult(call, processed.result);
      } else if (
        pending.tool === 'edit_file' ||
        pending.tool === 'apply_patch' ||
        pending.tool === 'write_file' ||
        pending.tool === 'delete_file'
      ) {
        const changed = await this.changedTargets(pending.beforeHashes);
        if (pending.beforeHashes && changed.length === 0) {
          const result = await execCall(call);
          processed = this.processResult(call, result);
          this.emitToolResult(call, processed.result);
          this.emitChanges(call, processed.result);
        } else {
          const detail = changed.length > 0 ? `检测到文件变化：${changed.join(', ')}` : '缺少执行前快照';
          processed = this.processResult(
            call,
            this.errorResult(
              `上次 ${pending.tool} 调用在中断前状态未知（${detail}），未自动重试，请核验后再决定`,
              true,
            ),
          );
          this.emitToolResult(call, processed.result);
        }
      } else {
        processed = this.processResult(
          call,
          this.errorResult(
            `上次 ${pending.tool} 调用在中断前结果未知，未自动重试；请先核验工作区/进程/端口状态`,
            true,
          ),
        );
        this.emitToolResult(call, processed.result);
      }
      this.host.pushHistory({
        role: 'tool',
        toolCallId: call.callId,
        name: call.tool,
        content: processed.observation,
      });
    }
  }

  async processToolCalls(
    calls: ToolCall[],
    toolCtx: ToolContext,
    signal: AbortSignal,
  ): Promise<Map<string, ProcessedToolResult>> {
    const { host } = this;
    const results = new Map<string, ProcessedToolResult>();
    const parallel: Array<{ call: ToolCall; def: ToolDef }> = [];
    const serial: Array<{ call: ToolCall; def: ToolDef }> = [];
    const execCall = (call: ToolCall) =>
      host.registry.execute(call.tool, call.input, { ...toolCtx, toolCallId: call.callId });
    const approvalKeyOf = (call: ToolCall): string => {
      const base = approvalKey(call);
      const attemptId = host.getApprovalAttemptId?.();
      return attemptId ? `${attemptId}:${base}` : base;
    };

    for (const call of calls) {
      const def = host.registry.get(call.tool);
      const policy = evaluateToolCall(def, call.input, {
        platform: host.platform,
        mode: host.policyMode,
      });
      const risk: PolicyDecision = policy.decision;
      host.emit('tool.call', { callId: call.callId, tool: call.tool, input: call.input, risk });

      if (!def) {
        const result = await execCall(call);
        this.recordToolResult(call, result, results);
        continue;
      }

      const validation = host.registry.validate(call.tool, call.input);
      if (!validation.ok) {
        const result = await execCall(call);
        this.recordToolResult(call, result, results);
        continue;
      }

      if (risk === 'deny') {
        const result = this.errorResult(
          `策略拒绝: ${policy.reason}`,
          false,
          'TOOL_POLICY_DENIED',
          '换用允许的工具或调整操作范围',
        );
        this.recordToolResult(call, result, results);
        continue;
      }

      if (risk === 'ask') {
        const mode: AccessMode = host.getAccessMode?.() ?? 'manual';
        const command = describeCall(call);
        let reviewed: ApprovalReviewDecision | undefined;
        if (mode === 'full') {
          reviewed = 'approve';
        } else if (mode === 'auto' && host.reviewApproval) {
          try {
            reviewed = await host.reviewApproval({
              callId: call.callId,
              tool: call.tool,
              input: call.input,
              reason: policy.reason,
              command,
            });
          } catch (err) {
            host.emit('approval.fallback', {
              callId: call.callId,
              reason: 'review_error',
              detail: `自动审批审核失败，已回退人工确认：${err instanceof Error ? err.message : String(err)}`,
            });
            reviewed = 'ask';
          }
        } else if (mode === 'auto') {
          host.emit('approval.fallback', {
            callId: call.callId,
            reason: 'reviewer_missing',
            detail: '未配置自动审批审核模型/Key，已回退人工确认',
          });
        }
        if (reviewed === 'deny') {
          const result = this.errorResult(
            `自动审批拒绝: ${policy.reason}`,
            false,
            'TOOL_APPROVAL_DENIED',
            '调整操作方式或征求用户明确同意',
          );
          this.recordToolResult(call, result, results);
          continue;
        }
        if (reviewed !== 'approve') {
          const key = approvalKeyOf(call);
          const remembered = host.approvalRemember.get(key);
          if (remembered === undefined) {
            host.setState('awaiting_approval');
            host.emit('approval.request', {
              callId: call.callId,
              command,
              reason: policy.reason,
            });
            let approved = false;
            try {
              const response = await host.approval({
                callId: call.callId,
                tool: call.tool,
                input: call.input,
                reason: policy.reason,
              });
              const decision = typeof response === 'boolean' ? { approved: response } : response;
              approved = decision.approved;
              if (decision.remember) host.approvalRemember.set(key, approved);
            } catch {
              approved = false;
            }
            if (!approved) {
              const result = this.errorResult(
                `审批被拒绝: ${policy.reason}`,
                false,
                'TOOL_APPROVAL_DENIED',
                '调整操作方式或征求用户明确同意',
              );
              this.recordToolResult(call, result, results);
              continue;
            }
            host.setState('tool_running');
          } else if (!remembered) {
            const result = this.errorResult(
              `审批被拒绝（本会话已记住）: ${policy.reason}`,
              false,
              'TOOL_APPROVAL_DENIED',
              '调整操作方式或征求用户明确同意',
            );
            this.recordToolResult(call, result, results);
            continue;
          }
        }
      }

      const allowParallel = host.parallelTools;
      if (allowParallel && (def.sideEffect === 'read' || def.sideEffect === 'network') && def.parallelSafe) {
        parallel.push({ call, def });
      } else {
        serial.push({ call, def });
      }
    }

    if (parallel.length > 0 || serial.length > 0) host.setState('tool_running');

    if (parallel.length > 0) {
      const settled = await Promise.all(
        parallel.map(async ({ call }) => ({
          call,
          result: await execCall(call),
        })),
      );
      for (const { call, result } of settled) {
        this.recordToolResult(call, result, results);
      }
    }

    const roundBudgetMs = host.toolRoundBudgetMs ?? 300_000;
    const roundStartedAt = Date.now();
    for (const { call } of serial) {
      if (signal.aborted) {
        const result = this.errorResult('任务已中断，命令未执行', false, 'TOOL_ABORTED', '任务被取消，未执行该调用');
        this.recordToolResult(call, result, results);
        continue;
      }
      if (Date.now() - roundStartedAt > roundBudgetMs) {
        const result = this.errorResult(
          `本轮工具调用时长预算已用尽（${roundBudgetMs}ms），未执行 ${call.tool}`,
          false,
          'TOOL_BUDGET_EXCEEDED',
          '拆分任务或下一轮再继续未完成的调用',
          { tool: call.tool, roundBudgetMs },
        );
        this.recordToolResult(call, result, results);
        continue;
      }
      const result = await execCall(call);
      this.recordToolResult(call, result, results);
    }

    return results;
  }

  private async snapshotTargetHashes(
    call: ToolCall,
  ): Promise<Record<string, string | null> | undefined> {
    let paths: string[] = [];
    if (
      (call.tool === 'edit_file' || call.tool === 'write_file' || call.tool === 'delete_file') &&
      typeof call.input.path === 'string'
    ) {
      paths = [call.input.path];
    }
    if (call.tool === 'apply_patch' && typeof call.input.patch === 'string') {
      try {
        paths = parseUnifiedDiff(call.input.patch).map((entry) => entry.path);
      } catch {
        return undefined;
      }
    }
    if (paths.length === 0) return undefined;
    const hashes: Record<string, string | null> = {};
    for (const rawPath of paths) {
      try {
        const rel = this.host.sandbox.workspace.normalizeInput(rawPath);
        const file = await this.host.sandbox.workspace.readText(rel);
        hashes[rel] = hashNormalized(file.text);
      } catch {
        hashes[rawPath] = null;
      }
    }
    return hashes;
  }

  private async changedTargets(
    beforeHashes: Record<string, string | null> | undefined,
  ): Promise<string[]> {
    if (!beforeHashes) return [];
    const changed: string[] = [];
    for (const [rel, beforeHash] of Object.entries(beforeHashes)) {
      let currentHash: string | null = null;
      try {
        const file = await this.host.sandbox.workspace.readText(rel);
        currentHash = hashNormalized(file.text);
      } catch {
        currentHash = null;
      }
      if (currentHash !== beforeHash) changed.push(rel);
    }
    return changed;
  }

  private recordToolResult(
    call: ToolCall,
    raw: ToolResult,
    results: Map<string, ProcessedToolResult>,
  ): void {
    const processed = this.processResult(call, raw);
    this.emitToolResult(call, processed.result);
    this.emitChanges(call, processed.result);
    results.set(call.callId, processed);
  }

  private emitChanges(call: ToolCall, result: ToolResult): void {
    for (const change of result.changes ?? []) {
      if (change.hunks.length === 0) continue;
      this.host.emit('edit.proposed', {
        callId: call.callId,
        file: change.path,
        beforeHash: change.beforeHash,
        afterHash: change.afterHash,
        hunks: change.hunks,
      });
    }
  }

  private processResult(call: ToolCall, raw: ToolResult): ProcessedToolResult {
    const fullJson = JSON.stringify({
      ok: raw.ok,
      summary: raw.summary,
      content: raw.content,
      artifacts: raw.artifacts,
      ...(raw.error ? { error: raw.error } : {}),
    });
    // read_artifact 本身是回取入口，已被工具输出上限约束，不再二次外置避免循环引用。
    if (call.tool !== 'read_artifact' && Buffer.byteLength(fullJson, 'utf8') > this.host.artifactThresholdBytes) {
      const ref = this.host.artifacts.put(fullJson, call.tool);
      const artifactList = [...(raw.artifacts ?? []), ref];
      const compact = JSON.stringify({
        ok: raw.ok,
        summary: raw.summary,
        ...(raw.error ? { error: raw.error } : {}),
        truncatedToArtifact: true,
        artifacts: artifactList,
        hint: `输出过大，已外置为 ${ref.id}；可调用 read_artifact 回取完整内容`,
      });
      return {
        result: { ...raw, artifacts: artifactList },
        observation: wrapUntrusted(`tool:${call.tool}`, compact),
      };
    }
    return {
      result: raw,
      observation: wrapUntrusted(`tool:${call.tool}`, fullJson),
    };
  }

  private emitToolResult(call: ToolCall, result: ToolResult): void {
    this.host.emit('tool.result', {
      callId: call.callId,
      ok: result.ok,
      summary: result.summary,
      artifacts: result.artifacts,
      ...(result.error ? { error: result.error } : {}),
    });
  }

  private errorResult(
    summary: string,
    retryable = false,
    code = 'TOOL_FAILED',
    suggestedAction?: string,
    context?: Record<string, unknown>,
  ): ToolResult {
    return {
      ok: false,
      summary,
      content: [],
      retryable,
      error: {
        code,
        retryable,
        ...(suggestedAction ? { suggested_action: suggestedAction } : {}),
        ...(context ? { context } : {}),
      },
      metrics: { ms: 0, bytes: 0, truncated: false },
    };
  }
}
