/** 输入块（文件 / Skill / MCP / 图片）的领域类型与纯解析规则。 */
import type {
  InputSegment,
  StructuredInput,
  UserBlock,
  UserBlockKind,
} from '../../shared/input-blocks.ts';

export type { InputSegment, StructuredInput, UserBlock, UserBlockKind };
export {
  buildComposerPayload,
  normalizeSegmentsText,
  parseStructuredInput,
  serializeSegments,
} from '../../shared/input-blocks.ts';

export interface SkillInfo {
  name: string;
  description: string;
  file: string;
}

export interface McpServerInfo {
  name: string;
  transport: string;
  /** 运行时连接状态（热更新连接后填充）。 */
  connected?: boolean;
  tools?: number;
  /** 连接状态：idle 未连接 / connecting 连接中 / connected 已连接 / failed 失败。 */
  state?: string;
  error?: string;
}

export interface BlockMarkers {
  text: string;
  skills: string[];
  mcp: string[];
}

const SKILL_MARKER = /\[skill:([^\]\s]+)\]/g;
const MCP_MARKER = /\[mcp:([^\]\s]+)\]/g;

export function parseFrontMatter(raw: string): { meta: Record<string, string>; body: string } {
  const normalized = raw.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: normalized };
  const block = normalized.slice(3, end);
  const body = normalized.slice(end + 4).replace(/^\r?\n/, '');
  const meta: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (key.length > 0) meta[key] = value;
  }
  return { meta, body };
}

export function firstContentLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.replace(/^#+\s*/, '').trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/** 从提示词中提取 [skill:name] / [mcp:name] 标记，返回去掉标记后的文本。 */
export function extractBlockMarkers(prompt: string): BlockMarkers {
  const skills = new Set<string>();
  const mcp = new Set<string>();
  const text = prompt
    .replace(SKILL_MARKER, (_match, name: string) => {
      skills.add(name);
      return '';
    })
    .replace(MCP_MARKER, (_match, name: string) => {
      mcp.add(name);
      return '';
    })
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .trim();
  return { text, skills: [...skills], mcp: [...mcp] };
}

/** 把用户消息里的 skill / mcp 标记解析为结构化块，供消息列表展示且不丢失（旧协议兼容）。 */
export function parseUserBlocks(prompt: string): UserBlock[] {
  const { skills, mcp } = extractBlockMarkers(prompt);
  return [
    ...skills.map((value): UserBlock => ({ kind: 'skill', value })),
    ...mcp.map((value): UserBlock => ({ kind: 'mcp', value })),
  ];
}
