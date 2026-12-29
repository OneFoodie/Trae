import type { ModelImagePart, ToolResult, Usage } from '@loom/protocol';
import type { ContextReference } from '@loom/context';

export interface ProcessedToolResult {
  result: ToolResult;
  observation: string;
}

export interface ApprovalRequest {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
}

export interface ApprovalResult {
  approved: boolean;
  remember?: boolean;
}

export type ApprovalDecision = boolean | ApprovalResult;

export type ApprovalHandler = (req: ApprovalRequest) => Promise<ApprovalDecision>;

export type ApprovalReviewDecision = 'approve' | 'ask' | 'deny';

export interface ApprovalReviewRequest extends ApprovalRequest {
  command: string;
}

/** 自动审批（由 AI 审核）回调：返回 approve/ask/deny；缺省或异常时回退询问用户。 */
export type ApprovalReviewer = (req: ApprovalReviewRequest) => Promise<ApprovalReviewDecision>;

export interface QuestionRequest {
  callId: string;
  question: string;
  options: string[];
}

/** 返回用户回答文本；返回 null 表示取消或超时未回答。 */
export type AskUserHandler = (req: QuestionRequest) => Promise<string | null>;

export interface CriticInput {
  files: string[];
  diffSummary: string;
  outcome: string;
  finalText: string;
}

export interface CriticResult {
  ok: boolean;
  summary: string;
  issues: string[];
}

export interface RunTaskOptions {
  signal?: AbortSignal;
  maxSteps?: number;
  maxReplans?: number;
  /** 用户显式引用解析后的内容（@文件 / @目录 / #符号 / @git:staged）。 */
  references?: readonly ContextReference[];
  /** Classifier 判定是否启用 S3 自动检索（未设置时使用实例默认值）。 */
  retrieval?: boolean;
  /** 当前用户消息附带的多模态图片（仅当模型支持视觉时由上层传入）。 */
  images?: readonly ModelImagePart[];
}

export type RunOutcome =
  | 'completed'
  | 'max_steps'
  | 'aborted'
  | 'error'
  | 'stalled'
  | 'verification_failed';

export interface RunTaskResult {
  outcome: RunOutcome;
  text: string;
  usage: Usage;
}
