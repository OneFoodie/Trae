/**
 * 输入框结构化块协议（v1）：文本段 + 文件 / Skill / MCP / 图片块。
 * 前后端共享纯规则，不依赖 Node 或 DOM。
 */
export type UserBlockKind = 'file' | 'skill' | 'mcp' | 'image' | 'attachment';

export interface UserBlock {
  kind: UserBlockKind;
  value: string;
  label?: string;
}

export type InputSegment =
  | { type: 'text'; text: string }
  | { type: 'block'; kind: UserBlockKind; value: string; label?: string };

export interface ComposerPayload {
  version: 1;
  /** 兼容旧协议的文本序列化（@path / [skill:name] / [mcp:name] / [image:id]）。 */
  text: string;
  /** 去掉块标记后的纯文本，用于消息列表展示。 */
  displayText: string;
  blocks: UserBlock[];
  segments: InputSegment[];
}

export interface StructuredInput {
  displayText: string;
  blocks: UserBlock[];
  segments: InputSegment[];
}

export const INPUT_BLOCK_KINDS: readonly UserBlockKind[] = ['file', 'skill', 'mcp', 'image', 'attachment'];
const BLOCK_KIND_SET = new Set<string>(INPUT_BLOCK_KINDS);
const MAX_SEGMENTS = 300;
export const MAX_BLOCK_VALUE_LENGTH = 4096;
const MAX_TEXT_SEGMENT = 400_000;
const MAX_LABEL_LENGTH = 200;

/** 拼接文本段并归一化空白：去掉块位置的重复空格与行尾空白。 */
export function normalizeSegmentsText(segments: readonly InputSegment[]): string {
  const raw = segments
    .filter((segment): segment is { type: 'text'; text: string } => segment.type === 'text')
    .map((segment) => segment.text)
    .join('');
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .trim();
}

/** 结构化段 → 旧协议文本标记，保证历史回放与引用解析兼容。 */
export function serializeSegments(segments: readonly InputSegment[]): string {
  let out = '';
  for (const segment of segments) {
    if (segment.type === 'text') {
      out += segment.text;
      continue;
    }
    if (segment.kind === 'file') out += `@${segment.value}`;
    else if (segment.kind === 'skill') out += `[skill:${segment.value}]`;
    else if (segment.kind === 'mcp') out += `[mcp:${segment.value}]`;
    else if (segment.kind === 'image') out += `[image:${segment.value}]`;
    else if (segment.kind === 'attachment') out += `[attachment:${segment.value}]`;
  }
  return out.replace(/\u00a0/g, ' ');
}

/** 由结构段构造完整载荷（块列表按出现顺序去重）。 */
export function buildComposerPayload(segments: readonly InputSegment[]): ComposerPayload {
  const blocks: UserBlock[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    if (segment.type !== 'block') continue;
    const key = `${segment.kind}:${segment.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    blocks.push({
      kind: segment.kind,
      value: segment.value,
      ...(segment.label ? { label: segment.label } : {}),
    });
  }
  return {
    version: 1,
    text: serializeSegments(segments),
    displayText: normalizeSegmentsText(segments),
    blocks,
    segments: [...segments],
  };
}

/** 校验并规范化块值；非法返回 null。 */
export function sanitizeBlockValue(kind: UserBlockKind, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BLOCK_VALUE_LENGTH) return null;
  // 禁止控制字符（图片引用允许换行以外的文本值不需要换行）。
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return null;
  if (/[\r\n]/.test(trimmed)) return null;
  void kind;
  return trimmed;
}

function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed.slice(0, MAX_LABEL_LENGTH);
}

/**
 * 校验客户端提交的结构化输入。仅 segments 为权威来源（blocks 字段不参与解析），
 * 因此用户正文里粘贴的 [skill:...] / @path 不会被误识别为块。
 * 格式不合法时返回 null，调用方回退旧文本标记解析。
 */
export function parseStructuredInput(raw: { blocks?: unknown; segments?: unknown }): StructuredInput | null {
  if (!Array.isArray(raw.segments)) return null;
  if (raw.segments.length > MAX_SEGMENTS) return null;
  const segments: InputSegment[] = [];
  for (const item of raw.segments) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (row.type === 'text') {
      if (typeof row.text !== 'string') return null;
      const text = row.text.slice(0, MAX_TEXT_SEGMENT);
      if (text.length === 0) continue;
      const last = segments.at(-1);
      if (last?.type === 'text') last.text += text;
      else segments.push({ type: 'text', text });
      continue;
    }
    if (row.type === 'block') {
      const kind = row.kind;
      if (typeof kind !== 'string' || !BLOCK_KIND_SET.has(kind)) return null;
      const value = sanitizeBlockValue(kind as UserBlockKind, row.value);
      if (!value) return null;
      const label = sanitizeLabel(row.label);
      segments.push({
        type: 'block',
        kind: kind as UserBlockKind,
        value,
        ...(label ? { label } : {}),
      });
      continue;
    }
    return null;
  }
  const payload = buildComposerPayload(segments);
  return { displayText: payload.displayText, blocks: payload.blocks, segments };
}
