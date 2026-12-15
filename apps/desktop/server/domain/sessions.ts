import type { AnyLoomEvent, ModelMessage } from '@loom/protocol';

export const DEFAULT_SESSION_TITLE = '新会话';
export const MAX_SESSION_TITLE_LENGTH = 80;

export type SessionTitleSource = 'default' | 'auto' | 'custom';

export interface SessionMeta {
  id: string;
  title: string;
  titleSource: SessionTitleSource;
  createdAt: number;
  updatedAt: number;
  workspaceRoot: string;
}

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

/** 将首条用户消息裁剪为单行会话标题。 */
export function deriveSessionTitle(text: string, maxLength = 48): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return DEFAULT_SESSION_TITLE;
  if (maxLength <= 1) return normalized.slice(0, maxLength);
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

export function validateSessionTitle(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('标题必须是字符串');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('标题包含非法控制字符');
  const title = raw.replace(/\s+/g, ' ').trim();
  if (title.length === 0) throw new Error('标题不能为空');
  if (title.length > MAX_SESSION_TITLE_LENGTH) throw new Error(`标题不能超过 ${MAX_SESSION_TITLE_LENGTH} 个字符`);
  return title;
}

/**
 * 从事件流重建对话上下文：按轮提取 user.message 与 model.delta 聚合文本，
 * 用于切换/重启会话后继续对话时保留历史语义（工具交互细节不重建）。
 */
export function reconstructHistory(events: readonly AnyLoomEvent[], maxMessages = 40): ModelMessage[] {
  const messages: ModelMessage[] = [];
  let assistantText = '';
  let inTurn = false;
  const flushAssistant = (): void => {
    const text = assistantText.trim();
    if (text.length > 0) messages.push({ role: 'assistant', content: text });
    assistantText = '';
  };
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    if (event.type === 'user.message') {
      if (inTurn) flushAssistant();
      messages.push({ role: 'user', content: String(data.text ?? '') });
      inTurn = true;
    } else if (event.type === 'model.delta') {
      assistantText += String(data.text ?? '');
    } else if (event.type === 'turn.finished') {
      flushAssistant();
      inTurn = false;
    }
  }
  const limit = Math.max(2, maxMessages);
  const trimmed = messages.slice(-limit);
  while (trimmed.length > 0 && trimmed[0]?.role === 'assistant') trimmed.shift();
  return trimmed;
}

/** 纯函数：校验并归一化会话元数据。 */
export function normalizeSessionMeta(raw: unknown, fallbackId: string): SessionMeta | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.id !== fallbackId || !isValidSessionId(fallbackId)) return null;
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0) return null;
  if (typeof obj.workspaceRoot !== 'string' || obj.workspaceRoot.length === 0) return null;
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  const titleSource: SessionTitleSource =
    obj.titleSource === 'auto' || obj.titleSource === 'custom' ? obj.titleSource : 'default';
  return {
    id: obj.id,
    title: obj.title,
    titleSource,
    createdAt,
    updatedAt,
    workspaceRoot: obj.workspaceRoot,
  };
}
