import type { ModelMessage, TodoItem, Usage } from '@loom/protocol';

export type CheckpointStatus =
  | 'running'
  | 'completed'
  | 'aborted'
  | 'error'
  | 'max_steps'
  | 'stalled'
  | 'verification_failed';

export interface PendingToolCall {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  /** 编辑类工具执行前的目标文件哈希，用于恢复时判断副作用是否已生效。 */
  beforeHashes?: Record<string, string | null>;
}

export interface SessionCheckpoint {
  version: 1;
  sessionId: string;
  updatedAt: number;
  messages: ModelMessage[];
  todo: TodoItem[];
  openCalls: PendingToolCall[];
  usage: Usage;
  eventSeq: number;
  status: CheckpointStatus;
}

/** 领域端口：会话检查点持久化，由基础设施层提供文件/内存适配器。 */
export interface CheckpointStore {
  load(sessionId: string): SessionCheckpoint | undefined;
  save(checkpoint: SessionCheckpoint): void;
  remove(sessionId: string): void;
}

export function isValidCheckpoint(value: unknown, sessionId: string): value is SessionCheckpoint {
  if (value === null || typeof value !== 'object') return false;
  const cp = value as Partial<SessionCheckpoint>;
  return (
    cp.version === 1 &&
    cp.sessionId === sessionId &&
    Array.isArray(cp.messages) &&
    Array.isArray(cp.todo) &&
    Array.isArray(cp.openCalls) &&
    cp.usage !== null &&
    typeof cp.usage === 'object'
  );
}
