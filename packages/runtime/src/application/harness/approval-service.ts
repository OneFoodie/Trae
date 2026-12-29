import type {
  AccessMode,
  EventMap,
  EventType,
  SessionState,
  ToolCall,
} from '@loom/protocol';
import { approvalKey, describeCall } from '../../domain/task-loop.ts';
import type { ApprovalHandler, ApprovalReviewer } from '../contracts.ts';

export interface ApprovalRequestInput {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
}

export interface ApprovalServiceDeps {
  approval: ApprovalHandler;
  getAccessMode: () => AccessMode;
  reviewApproval?: ApprovalReviewer;
  setState: (state: SessionState) => void;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
}

/**
 * 审批应用服务：负责访问模式判定（full / auto / manual）、AI 审核回退与授权记忆。
 * 授权记忆由本服务持有并共享给工具执行器，保证主会话与子代理使用同一份记忆。
 */
export class ApprovalService {
  readonly remember = new Map<string, boolean>();
  private attemptId = '';

  constructor(private readonly deps: ApprovalServiceDeps) {}

  /** 当前审批作用域标识（attempt/generation 维度）；记忆键以 `${attemptId}:` 为前缀。 */
  get currentAttemptId(): string {
    return this.attemptId;
  }

  /**
   * 开启新的执行尝试作用域：清理旧作用域的审批记忆。
   * 回退 / 恢复 / 分叉都会产生新 attempt，旧审批不会跨代复用（防绕过）。
   */
  beginAttempt(attemptId: string): void {
    this.attemptId = attemptId;
    const prefix = `${attemptId}:`;
    for (const key of [...this.remember.keys()]) {
      if (!key.startsWith(prefix)) this.remember.delete(key);
    }
  }

  /** 显式清空审批记忆（分叉会话等场景使用）。 */
  clear(): void {
    this.remember.clear();
  }

  /** 对单次工具/子代理调用执行审批门；返回是否放行。 */
  async approve(request: ApprovalRequestInput): Promise<boolean> {
    const call: ToolCall = { callId: request.callId, tool: request.tool, input: request.input };
    const accessMode = this.deps.getAccessMode();
    if (accessMode === 'full') return true;
    if (accessMode === 'auto' && this.deps.reviewApproval) {
      try {
        const reviewed = await this.deps.reviewApproval({
          callId: request.callId,
          tool: request.tool,
          input: request.input,
          reason: request.reason,
          command: describeCall(call),
        });
        if (reviewed === 'approve') return true;
        if (reviewed === 'deny') return false;
      } catch (err) {
        // AI 审核失败时回退人工审批，并明确提示。
        this.deps.emit('approval.fallback', {
          callId: request.callId,
          reason: 'review_error',
          detail: `自动审批审核失败，已回退人工确认：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else if (accessMode === 'auto') {
      this.deps.emit('approval.fallback', {
        callId: request.callId,
        reason: 'reviewer_missing',
        detail: '未配置自动审批审核模型/Key，已回退人工确认',
      });
    }
    const baseKey = approvalKey(call);
    const key = this.attemptId.length > 0 ? `${this.attemptId}:${baseKey}` : baseKey;
    const remembered = this.remember.get(key);
    if (remembered !== undefined) return remembered;
    this.deps.setState('awaiting_approval');
    this.deps.emit('approval.request', {
      callId: request.callId,
      command: describeCall(call),
      reason: request.reason,
    });
    let decision: { approved: boolean; remember?: boolean } = { approved: false };
    try {
      const response = await this.deps.approval(request);
      decision = typeof response === 'boolean' ? { approved: response } : response;
    } catch {
      decision = { approved: false };
    }
    if (decision.remember) this.remember.set(key, decision.approved);
    if (decision.approved) this.deps.setState('tool_running');
    return decision.approved;
  }
}
