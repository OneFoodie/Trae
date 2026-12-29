import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { api, getSavedUsername, isTauri, notifyUnauthorized, setAuthToken } from './api';
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type McpOption,
  type SkillOption,
  type SymbolOption,
} from './ComposerEditor';
import type { ComposerPayload } from '../shared/input-blocks';
import { ContextMenu, type ContextMenuItem, type ContextMenuRequest } from './ContextMenu';
import { AppDialogHost, confirmDialog, promptDialog } from './dialogs';
import { LoginScreen } from './LoginScreen';
import { OnboardingFrame } from './OnboardingFrame';
import { WorkspacePicker } from './WorkspacePicker';
import {
  beginAppWindowDragTracking,
  closeAppWindow,
  isAppWindowMaximized,
  minimizeAppWindow,
  subscribeWindowResize,
  toggleMaximizeAppWindow,
  toggleTitlebarDoubleClickWindow,
} from './window-controls';
import { createTranslator } from './i18n.ts';
import { DirectoryPicker } from './DirectoryPicker';
import { GovernancePanel } from './GovernancePanel';
import { Icon, type IconName } from './icons';
import { DEFAULT_AGENTS, DEFAULT_AGENT_ID, type AgentProfile } from '../shared/agent-profiles';
import { applyTheme } from './themes';
import { MarkdownContent } from './MarkdownContent';
import { SettingsPanel } from './SettingsPanel';
import { highlightCodeLines, languageForPath } from './syntax';
import {
  buildDraftChangeRecords,
  collectAgentChangeRecords,
  hunkStateKey,
  type FileChangeRecord,
} from './change-records';
import { loadUiPrefs, saveUiPrefs, type UiPrefs } from './ui-prefs';
import type {
  DiffHunk,
  GitChangeStatus,
  GitDiffResponse,
  GitFileChange,
  GitStatusResponse,
  LoomEvent,
  SearchResult,
  SessionSummary,
  SessionsResponse,
  StateResponse,
  TodoItem,
  TreeNode,
} from './types';

// 终端面板按需加载，避免 xterm 体积拖慢首屏。
const TerminalPanel = lazy(() =>
  import('./TerminalPanel').then((module) => ({ default: module.TerminalPanel })),
);

type AccessMode = 'manual' | 'auto' | 'full';

const ACCESS_MODE_OPTIONS: Array<{ mode: AccessMode; label: string; description: string }> = [
  { mode: 'manual', label: '手动审批', description: '重要操作由你确认' },
  { mode: 'auto', label: '自动审批', description: '由 AI 审核，必要时再询问你' },
  { mode: 'full', label: '完全访问', description: '不经审批，直接在本机运行' },
];

function accessModeLabel(mode: AccessMode): string {
  return ACCESS_MODE_OPTIONS.find((item) => item.mode === mode)?.label ?? '手动审批';
}

function normalizeAccessMode(value: unknown): AccessMode {
  return value === 'auto' || value === 'full' ? value : 'manual';
}

type CardKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool'
  | 'skill'
  | 'mcp'
  | 'edit'
  | 'approval'
  | 'question'
  | 'replan'
  | 'undo'
  | 'critic'
  | 'error'
  | 'summary'
  | 'plan'
  | 'notice'
  | 'subagent'
  | 'workflow';

interface UiCard {
  key: string;
  kind: CardKind;
  text?: string;
  title?: string;
  tool?: string;
  callId?: string;
  risk?: string;
  ok?: boolean;
  file?: string;
  blocks?: Array<{ kind: string; value: string; label?: string }>;
  hunks?: DiffHunk[];
  options?: string[];
  issues?: string[];
  input?: unknown;
  outcome?: string;
  todo?: TodoItem[];
  mode?: string;
  retryable?: boolean;
  seq?: number;
  items?: Array<{ kind: string; label: string; detail: string }>;
  subagentKind?: string;
  subagentSteps?: number;
  subagentTools?: Array<{ tool: string; ok: boolean; summary: string }>;
  findings?: Array<{ file: string; line?: number; note: string }>;
  risks?: string[];
  conflicts?: string[];
  turnReport?: {
    outcome: string;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    toolCalls: number;
    edits: number;
    files: number;
    errorCode?: string;
    errorMessage?: string;
    emptyReply: boolean;
  };
  workflowRunId?: string;
  workflowId?: string;
  workflowStatus?: string;
  workflowNodes?: Array<{
    id: string;
    status: string;
    generation?: number;
    attempts?: number;
    output?: string;
    error?: string;
  }>;
  workflowNotes?: string[];
}

type SidebarTab = 'explorer' | 'search' | 'git' | 'sessions';
type BottomTab = 'terminal' | 'output' | 'problems';

interface ChangeFileRow {
  file: string;
  line: number;
  added: number;
  deleted: number;
  hasDraft: boolean;
}

/** 消息列表仅展示思考、工具调用与代码实现，隐藏子代理提示词等系统卡片。 */
const HIDDEN_CHAT_CARD_KINDS = new Set<CardKind>([
  'skill',
  'mcp',
  'subagent',
  'critic',
  'replan',
  'notice',
  'undo',
  'plan',
]);

function isVisibleChatCard(card: UiCard): boolean {
  if (HIDDEN_CHAT_CARD_KINDS.has(card.kind)) return false;
  // 成功的文件编辑已由「已编辑 1 个文件」卡片展示，避免重复的工具行。
  if (
    card.kind === 'tool' &&
    card.ok === true &&
    (card.tool === 'edit_file' ||
      card.tool === 'write_file' ||
      card.tool === 'apply_patch' ||
      card.tool === 'delete_file')
  ) {
    return false;
  }
  return true;
}

function maxEventSeq(list: readonly LoomEvent[]): number {
  let max = 0;
  for (const item of list) {
    if (typeof item.seq === 'number' && item.seq > max) max = item.seq;
  }
  return max;
}

function hasOlderEvents(list: readonly LoomEvent[]): boolean {
  const first = list.find((item) => typeof item.seq === 'number');
  return typeof first?.seq === 'number' && first.seq > 1;
}

/** 以事件流末尾的 turn.finished 为准修正快照 busy，避免服务端收尾窗口内返回 busy=true 导致按钮卡在运行中。 */
function resolveSnapshotBusy(state: StateResponse): boolean {
  if (state.busy !== true) return false;
  const list = state.events ?? [];
  const last = list[list.length - 1];
  return last?.type !== 'turn.finished';
}

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) return Math.min(max, Math.max(min, Math.round(parsed)));
  } catch {
    // 忽略本地存储不可用的情况
  }
  return fallback;
}

const PANEL_ACTIVITY_WIDTH = 44;
const PANEL_RESIZER_WIDTH = 5;
const PANEL_MAIN_MIN_WIDTH = 300;
const SIDEBAR_MIN_WIDTH = 190;
const SIDEBAR_MAX_WIDTH = 560;
const SIDEBAR_DEFAULT_WIDTH = 252;
const AGENT_MIN_WIDTH = 440;
const AGENT_MAX_WIDTH = 760;
const AGENT_DEFAULT_WIDTH = 460;

/** 根据窗口宽度约束两侧面板，确保主编辑区保留最小宽度、面板之间不重叠冲突。 */
function fitPanelWidths(
  viewportWidth: number,
  sidebarOpen: boolean,
  agentOpen: boolean,
  sidebarWidth: number,
  agentWidth: number,
): { sidebarWidth: number; agentWidth: number } {
  const resizers =
    (sidebarOpen ? PANEL_RESIZER_WIDTH : 0) + (agentOpen ? PANEL_RESIZER_WIDTH : 0);
  const available = Math.max(
    280,
    viewportWidth - PANEL_ACTIVITY_WIDTH - resizers - PANEL_MAIN_MIN_WIDTH,
  );
  let sw = sidebarOpen
    ? Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, sidebarWidth))
    : 0;
  let aw = agentOpen ? Math.min(AGENT_MAX_WIDTH, Math.max(AGENT_MIN_WIDTH, agentWidth)) : 0;
  if (sidebarOpen && agentOpen) {
    if (sw + aw > available) {
      const minSw = Math.min(SIDEBAR_MIN_WIDTH, Math.max(120, available - AGENT_MIN_WIDTH));
      const minAw = Math.min(AGENT_MIN_WIDTH, Math.max(280, available - SIDEBAR_MIN_WIDTH));
      let overflow = sw + aw - available;
      const cutSide = Math.min(overflow, Math.max(0, sw - minSw));
      sw -= cutSide;
      overflow -= cutSide;
      if (overflow > 0) {
        const cutAgent = Math.min(overflow, Math.max(0, aw - minAw));
        aw -= cutAgent;
        overflow -= cutAgent;
      }
      if (overflow > 0) {
        const total = sw + aw;
        if (total > 0) {
          const scale = available / total;
          sw = Math.max(0, Math.floor(sw * scale));
          aw = Math.max(0, Math.floor(aw * scale));
        }
      }
    }
  } else if (sidebarOpen && sw > available) {
    sw = Math.max(Math.min(SIDEBAR_MIN_WIDTH, available), available);
  } else if (agentOpen && aw > available) {
    aw = Math.max(Math.min(AGENT_MIN_WIDTH, available), available);
  }
  return { sidebarWidth: sw, agentWidth: aw };
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

function dirOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index > 0 ? path.slice(0, index) : '';
}

function extOf(path: string): string {
  const name = baseName(path);
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function fileGlyph(path: string): string {
  const ext = extOf(path);
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'TS';
    case 'js':
    case 'jsx':
    case 'mjs':
      return 'JS';
    case 'json':
      return '{}';
    case 'md':
      return 'MD';
    case 'css':
      return '#';
    case 'html':
      return '<>';
    case 'py':
      return 'PY';
    case 'rs':
      return 'RS';
    case 'go':
      return 'GO';
    case 'sh':
      return '$';
    default:
      return ext.length > 0 ? ext.slice(0, 2).toUpperCase() : '·';
  }
}

function fileClass(path: string): string {
  const ext = extOf(path);
  if (ext === 'ts' || ext === 'tsx') return 'ext-ts';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs') return 'ext-js';
  if (ext === 'json') return 'ext-json';
  if (ext === 'md') return 'ext-md';
  if (ext === 'css') return 'ext-css';
  if (ext === 'py') return 'ext-py';
  return 'ext-other';
}

function fileLanguage(path: string): string {
  const ext = extOf(path);
  const map: Record<string, string> = {
    ts: 'TypeScript', tsx: 'TypeScript React', js: 'JavaScript', jsx: 'JavaScript React',
    json: 'JSON', md: 'Markdown', css: 'CSS', html: 'HTML', py: 'Python', rs: 'Rust',
    go: 'Go', c: 'C', h: 'C Header', cs: 'C#', java: 'Java', sh: 'Shell', yml: 'YAML', yaml: 'YAML',
  };
  return map[ext] ?? (ext ? ext.toUpperCase() : 'Plain Text');
}

function shortVector(label?: string | null): string {
  if (!label) return '-';
  return label.startsWith('sqlite') ? 'sqlite' : label;
}

function stateLabel(state?: string): string {
  switch (state) {
    case 'running':
      return '运行中';
    case 'idle':
      return '空闲';
    case 'thinking':
      return '思考中';
    case 'streaming':
      return '输出中';
    case 'tool_running':
      return '执行工具';
    case 'awaiting_approval':
      return '等待审批';
    case 'awaiting_user':
      return '等待回答';
    case 'review':
      return '待审阅';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已完成';
    case 'error':
      return '出错';
    default:
      return state ?? '连接中';
  }
}

/** 将工具事件转换为参考图风格的活动行：图标 + 简短描述（已读取/找到/正在运行…）。 */
function toolActivity(card: UiCard): { icon: IconName; label: string } {
  const tool = card.tool ?? 'tool';
  const running = card.ok === undefined;
  const failed = card.ok === false;
  const input =
    card.input && typeof card.input === 'object' && !Array.isArray(card.input)
      ? (card.input as Record<string, unknown>)
      : {};
  const path = typeof input.path === 'string' ? input.path : '';
  const pattern =
    typeof input.pattern === 'string'
      ? input.pattern
      : typeof input.query === 'string'
        ? input.query
        : '';
  const command = typeof input.command === 'string' ? input.command : '';
  const summary = card.text ?? '';
  if (tool.startsWith('mcp:')) {
    const body = tool.slice(4);
    const slash = body.indexOf('/');
    const server = slash >= 0 ? body.slice(0, slash) : body;
    const mcpTool = slash >= 0 ? body.slice(slash + 1) : '';
    return {
      icon: 'blocks',
      label: `${running ? '正在调用 MCP' : failed ? 'MCP 调用失败' : '已调用 MCP'} · ${server}${mcpTool ? `/${mcpTool}` : ''}`,
    };
  }
  switch (tool) {
    case 'read_file':
      return {
        icon: 'reader',
        label: `${running ? '正在读取' : failed ? '读取失败' : '已读取'} ${
          path ? baseName(path) : card.title || ''
        }`.trim(),
      };
    case 'grep': {
      if (running) return { icon: 'search', label: `正在搜索 ${pattern}`.trim() };
      if (failed) return { icon: 'search', label: `搜索失败 ${pattern}`.trim() };
      const count = /^(\d+)\s*处命中/.exec(summary)?.[1];
      return {
        icon: 'search',
        label: count ? `找到 ${count} 行` : summary || `搜索 ${pattern}`.trim(),
      };
    }
    case 'search_code':
      if (running) return { icon: 'search', label: `正在检索 ${pattern}`.trim() };
      if (failed) return { icon: 'search', label: `检索失败 ${pattern}`.trim() };
      return { icon: 'search', label: `${summary || '检索代码'}${pattern ? ` · ${pattern}` : ''}` };
    case 'glob':
      if (running) return { icon: 'search', label: `正在匹配 ${pattern}`.trim() };
      return { icon: 'search', label: `${failed ? '匹配失败' : summary || '匹配文件'}${pattern ? ` · ${pattern}` : ''}` };
    case 'list_dir':
      return {
        icon: 'folder',
        label: `${running ? '正在查看' : failed ? '查看失败' : '已查看'} ${path || '.'}`.trim(),
      };
    case 'run_command':
      return {
        icon: 'terminal',
        label: `${running ? '正在执行命令' : failed ? '命令执行失败' : '命令已执行'} ${command || card.title || ''}`.trim(),
      };
    case 'edit_file':
    case 'apply_patch':
    case 'write_file':
      return {
        icon: 'edit',
        label: `${running ? '正在修改' : failed ? '修改失败' : '已修改'} ${path || summary}`.trim(),
      };
    case 'fetch_url':
      return {
        icon: 'search',
        label: `${running ? '正在抓取' : failed ? '抓取失败' : '已抓取'} ${typeof input.url === 'string' ? input.url : ''}`.trim(),
      };
    case 'skill':
      return {
        icon: 'reader',
        label: `${running ? '正在加载技能' : failed ? '技能加载失败' : '已加载技能'} ${typeof input.name === 'string' ? input.name : ''}`.trim(),
      };
    case 'delete_file':
      return {
        icon: 'edit',
        label: `${running ? '正在删除' : failed ? '删除失败' : '已删除'} ${path || card.title || ''}`.trim(),
      };
    case 'web_search':
      return {
        icon: 'search',
        label: `${running ? '正在搜索' : failed ? '搜索失败' : '已搜索'} ${typeof input.query === 'string' ? input.query : ''}`.trim(),
      };
    case 'spawn_agent': {
      const kind =
        typeof input.kind === 'string'
          ? input.kind
          : typeof input.type === 'string'
            ? input.type
            : '';
      if (running) {
        return { icon: 'blocks', label: `子代理执行中${kind ? ` · ${kind}` : ''}` };
      }
      if (failed) {
        return { icon: 'blocks', label: `子代理执行失败${summary ? ` · ${summary}` : ''}` };
      }
      return { icon: 'blocks', label: `子代理已完成${kind ? ` · ${kind}` : ''}` };
    }
    default:
      return {
        icon: 'file',
        label: `${running ? '正在运行' : failed ? '失败' : '已完成'} ${tool}${summary && !running ? ` · ${summary}` : ''}`,
      };
  }
}

const TOOL_INPUT_LABELS: Array<[string, string]> = [
  ['path', '路径'],
  ['file', '文件'],
  ['command', '命令'],
  ['pattern', '模式'],
  ['query', '查询'],
  ['url', '地址'],
  ['name', '名称'],
  ['prompt', '提示'],
  ['task', '任务'],
];

function truncateInline(text: string, max = 140): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** 将工具入参压缩为少量重点字段，避免展开卡片时展示整段 JSON。 */
function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const record = input as Record<string, unknown>;
  const lines: string[] = [];
  const used = new Set<string>();
  for (const [key, label] of TOOL_INPUT_LABELS) {
    if (!(key in record)) continue;
    used.add(key);
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      lines.push(`- **${label}**：\`${truncateInline(value.replace(/`/g, "'"))}\``);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      lines.push(`- **${label}**：${String(value)}`);
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (used.has(key)) continue;
    if (typeof value === 'string' && value.trim().length > 0 && value.length <= 120) {
      lines.push(`- **${key}**：${truncateInline(value)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      lines.push(`- **${key}**：${String(value)}`);
    }
  }
  return lines.join('\n');
}

function markdownCodeFence(text: string, language = ''): string {
  let maxRun = 0;
  for (const match of text.match(/`+/g) ?? []) maxRun = Math.max(maxRun, match.length);
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}${language}\n${text}\n${fence}`;
}

/** 输出面板只保留重点事件摘要，并使用 Markdown 渲染。 */
function buildOutputDigest(cards: readonly UiCard[]): string {
  const blocks: string[] = [];
  for (const card of cards.slice(-80)) {
    if (card.kind === 'user') {
      const text = (card.text ?? '').trim();
      if (text) blocks.push(`**用户**\n\n${text}`);
    } else if (card.kind === 'assistant') {
      const text = (card.text ?? '').trim();
      if (text) blocks.push(text);
    } else if (card.kind === 'tool') {
      const { label } = toolActivity(card);
      if (label) blocks.push(`- ${label}`);
    } else if (card.kind === 'edit') {
      let adds = 0;
      let dels = 0;
      for (const hunk of card.hunks ?? []) {
        for (const line of hunk.lines) {
          if (line.kind === 'add') adds++;
          else if (line.kind === 'del') dels++;
        }
      }
      blocks.push(`- **修改文件** \`${card.file ?? ''}\`（+${adds} −${dels}）`);
    } else if (card.kind === 'error') {
      blocks.push(`- **错误** ${card.title ?? ''}：${card.text ?? ''}`);
    } else if (card.kind === 'approval') {
      blocks.push(`- **待确认** \`${truncateInline(card.title ?? '', 100)}\``);
    } else if (card.kind === 'question') {
      blocks.push(`- **待回答** ${truncateInline(card.title ?? '', 120)}`);
    }
  }
  const merged: string[] = [];
  let bullets: string[] = [];
  const flush = (): void => {
    if (bullets.length === 0) return;
    merged.push(bullets.join('\n'));
    bullets = [];
  };
  for (const block of blocks) {
    if (block.startsWith('- ')) bullets.push(block);
    else {
      flush();
      merged.push(block);
    }
  }
  flush();
  return merged.join('\n\n');
}

function outcomeLabel(outcome?: string): string {
  switch (outcome) {
    case 'completed':
      return '完成';
    case 'interrupted':
    case 'aborted':
      return '已中断';
    case 'cancelled':
      return '已取消';
    case 'max_turns':
      return '达到轮次上限';
    case 'stalled':
      return '任务停滞';
    case 'verification_failed':
      return '验证未通过';
    case 'error':
      return '失败';
    default:
      return outcome ?? '结束';
  }
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function turnReportTitle(outcome: string, emptyReply: boolean): string {
  switch (outcome) {
    case 'completed':
      return emptyReply ? '本轮已完成（无文字回复）' : '本轮已完成';
    case 'aborted':
    case 'interrupted':
    case 'cancelled':
      return '本轮已中断';
    case 'max_steps':
    case 'max_turns':
      return '达到步数上限，任务未完成';
    case 'stalled':
      return '任务停滞，已终止';
    case 'error':
      return '本轮执行失败';
    default:
      return `回合${outcomeLabel(outcome)}`;
  }
}

/** 每轮结束必须给用户的回合报告（结果、异常原因、执行统计与下一步建议）。 */
function turnReportMarkdown(card: UiCard): string {
  const report = card.turnReport;
  const outcome = report?.outcome ?? card.outcome ?? '';
  const tools = report?.toolCalls ?? 0;
  const edits = report?.edits ?? 0;
  const files = report?.files ?? 0;
  const bits: string[] = [];
  if (tools > 0) bits.push(`工具调用 ${tools} 次`);
  if (files > 0) bits.push(`修改文件 ${files} 个`);
  else if (edits > 0) bits.push(`代码修改 ${edits} 处`);
  const stats = bits.length > 0 ? bits.join('，') : '未执行工具调用';
  if (outcome === 'error') {
    const code = report?.errorCode ? `（${report.errorCode}）` : '';
    const message = report?.errorMessage ? `：${report.errorMessage}` : '：模型或运行时异常';
    return `**本轮执行失败**${code}${message}\n\n${stats}。可点击错误卡片重试，或重新发送消息。`;
  }
  if (outcome === 'aborted' || outcome === 'interrupted' || outcome === 'cancelled') {
    return `**本轮任务已中断**：${stats}。\n\n可重新发送消息或继续未完成的任务。`;
  }
  if (outcome === 'max_steps' || outcome === 'max_turns') {
    return `**达到最大步数限制，本轮尚未完成**：${stats}。\n\n可发送“继续”或重试该任务。`;
  }
  if (outcome === 'stalled') {
    const detail = report?.errorMessage ? `：${report.errorMessage}` : '';
    return `**检测到重复操作，任务已停止**${detail}。\n\n${stats}。请调整指令后重试。`;
  }
  if (report?.emptyReply) {
    return `**本轮未产生文字回复**：${stats}。\n\n可点击“重新生成”或直接继续提问。`;
  }
  return `**本轮已完成**：${stats}。`;
}

function formatSessionTime(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const date = new Date(ts);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function formatCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '¥0.00';
  return `¥${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

/** 草稿 token 粗估：CJK 按 ~1 字/token，其余按 4 字符/token。 */
function estimateDraftTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

function recentFilesKey(workspaceRoot: string | null | undefined): string {
  return `loom.recentFiles:${workspaceRoot ?? ''}`;
}

function loadRecentFiles(workspaceRoot: string | null | undefined): string[] {
  try {
    const raw = window.localStorage.getItem(recentFilesKey(workspaceRoot));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 20) : [];
  } catch {
    return [];
  }
}

function saveRecentFiles(workspaceRoot: string | null | undefined, files: string[]): void {
  try {
    window.localStorage.setItem(recentFilesKey(workspaceRoot), JSON.stringify(files.slice(0, 20)));
  } catch {
    // 本地存储不可用时忽略
  }
}

function gitStatusMeta(status: GitChangeStatus): { letter: string; label: string } {
  switch (status) {
    case 'added':
      return { letter: 'A', label: '新增' };
    case 'deleted':
      return { letter: 'D', label: '已删除' };
    case 'renamed':
      return { letter: 'R', label: '重命名' };
    case 'untracked':
      return { letter: 'U', label: '未跟踪' };
    case 'conflict':
      return { letter: '!', label: '冲突' };
    default:
      return { letter: 'M', label: '已修改' };
  }
}

interface DiffRow {
  kind: 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
  oldNo: string;
  newNo: string;
  text: string;
}

function parseDiffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.length === 0) continue;
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      inHunk = true;
      rows.push({ kind: 'hunk', oldNo: '', newNo: '', text: line });
    } else if (!inHunk) {
      rows.push({ kind: 'meta', oldNo: '', newNo: '', text: line });
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', oldNo: '', newNo: String(newNo++), text: line.slice(1) });
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldNo: String(oldNo++), newNo: '', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      rows.push({ kind: 'ctx', oldNo: String(oldNo++), newNo: String(newNo++), text: line.slice(1) });
    } else {
      rows.push({ kind: 'meta', oldNo: '', newNo: '', text: line });
    }
  }
  return rows;
}

interface CardProjector {
  cards: UiCard[];
  eventIndex: number;
  toolIndex: Map<string, number>;
  planIndex: number;
  openTextIndex: number | null;
  openThinkIndex: number | null;
  subagentThinkIndex: Map<string, number>;
  subagentToolIndex: Map<string, number>;
  turnToolCalls: number;
  turnEdits: number;
  turnFiles: Set<string>;
  turnErrors: Array<{ code: string; message: string }>;
  turnHasText: boolean;
}

function createCardProjector(): CardProjector {
  return {
    cards: [],
    eventIndex: 0,
    toolIndex: new Map(),
    planIndex: -1,
    openTextIndex: null,
    openThinkIndex: null,
    subagentThinkIndex: new Map(),
    subagentToolIndex: new Map(),
    turnToolCalls: 0,
    turnEdits: 0,
    turnFiles: new Set(),
    turnErrors: [],
    turnHasText: false,
  };
}

function resetTurnStats(state: CardProjector): void {
  state.turnToolCalls = 0;
  state.turnEdits = 0;
  state.turnFiles = new Set();
  state.turnErrors = [];
  state.turnHasText = false;
}

function closeStreams(state: CardProjector): void {
  state.openTextIndex = null;
  state.openThinkIndex = null;
}

function projectEvent(state: CardProjector, ev: LoomEvent): void {
  const i = state.eventIndex++;
  const d = ev.data ?? {};
  const cards = state.cards;
  const push = (card: UiCard): number => {
    cards.push(card);
    return cards.length - 1;
  };
  switch (ev.type) {
    case 'user.message': {
      closeStreams(state);
      resetTurnStats(state);
      const rawBlocks = Array.isArray(d.blocks) ? (d.blocks as unknown[]) : [];
      const blocks = rawBlocks.filter(
        (block): block is { kind: string; value: string; label?: string } =>
          block !== null &&
          typeof block === 'object' &&
          typeof (block as { kind?: unknown }).kind === 'string' &&
          typeof (block as { value?: unknown }).value === 'string',
      );
      const text = typeof d.displayText === 'string' ? d.displayText : String(d.text ?? '');
      push({
        key: `u-${i}`,
        kind: 'user',
        text,
        ...(typeof ev.seq === 'number' ? { seq: ev.seq } : {}),
        ...(blocks.length > 0 ? { blocks } : {}),
        ...(typeof d.agentName === 'string' && d.agentName.length > 0 && d.agentId !== DEFAULT_AGENT_ID
          ? { mode: d.agentName }
          : {}),
      });
      break;
    }
    case 'skill.loaded':
      closeStreams(state);
      push({
        key: `sk-${i}`,
        kind: 'skill',
        ok: d.ok === true,
        title: `Skill · ${String(d.name ?? '')}`,
        text:
          d.ok === true
            ? `已加载技能正文${typeof d.chars === 'number' ? `（${d.chars} 字符）` : ''}${
                typeof d.description === 'string' && d.description ? ` · ${d.description}` : ''
              }`
            : `加载失败：${String(d.error ?? '')}`,
      });
      break;
    case 'mcp.selected':
      closeStreams(state);
      push({
        key: `mc-${i}`,
        kind: 'mcp',
        ok: d.ok === true,
        title: `MCP · ${String(d.name ?? '')}`,
        text:
          d.ok === true
            ? `已选择 MCP 服务器（${String(d.transport ?? 'stdio')}${
                typeof d.tools === 'number' ? ` · ${d.tools} 个工具` : ''
              }），运行时按需调用其工具`
            : `不可用：${String(d.error ?? '')}`,
      });
      break;
    case 'model.thinking': {
      const delta = String(d.delta ?? '');
      if (!delta) break;
      state.openTextIndex = null;
      if (state.openThinkIndex === null) {
        state.openThinkIndex = push({ key: `think-${cards.length}`, kind: 'thinking', text: delta });
      } else {
        const idx = state.openThinkIndex;
        const current = cards[idx]!;
        cards[idx] = { ...current, text: `${current.text ?? ''}${delta}` };
      }
      break;
    }
    case 'model.delta': {
      const delta = String(d.text ?? '');
      if (!delta) break;
      state.turnHasText = true;
      state.openThinkIndex = null;
      if (state.openTextIndex === null) {
        state.openTextIndex = push({ key: `txt-${cards.length}`, kind: 'assistant', text: delta });
      } else {
        const idx = state.openTextIndex;
        const current = cards[idx]!;
        cards[idx] = { ...current, text: `${current.text ?? ''}${delta}` };
      }
      break;
    }
    case 'tool.call': {
      closeStreams(state);
      state.turnToolCalls += 1;
      const idx = push({
        key: `tc-${i}`,
        kind: 'tool',
        callId: String(d.callId ?? ''),
        tool: String(d.tool ?? ''),
        risk: String(d.risk ?? ''),
        input: d.input,
        title: JSON.stringify(d.input ?? {}).slice(0, 120),
        text: '运行中…',
      });
      state.toolIndex.set(String(d.callId ?? ''), idx);
      break;
    }
    case 'tool.result': {
      const idx = state.toolIndex.get(String(d.callId ?? ''));
      if (idx !== undefined) {
        cards[idx] = {
          ...cards[idx]!,
          ok: d.ok === true,
          text: String(d.summary ?? ''),
        };
      } else {
        push({
          key: `tr-${i}`,
          kind: 'tool',
          ok: d.ok === true,
          text: String(d.summary ?? ''),
        });
      }
      break;
    }
    case 'edit.proposed':
      closeStreams(state);
      state.turnEdits += 1;
      if (typeof d.file === 'string' && d.file.length > 0) state.turnFiles.add(d.file);
      push({
        key: `ed-${i}`,
        kind: 'edit',
        callId: String(d.callId ?? ''),
        file: String(d.file ?? ''),
        title: `${String(d.beforeHash ?? '').slice(0, 7)} → ${String(d.afterHash ?? '').slice(0, 7)}`,
        hunks: (d.hunks as DiffHunk[]) ?? [],
      });
      break;
    case 'edit.rejected':
      closeStreams(state);
      push({
        key: `rej-${i}`,
        kind: 'undo',
        text: `已拒绝 ${String(d.file ?? '')} 的一个变更片段并回滚`,
      });
      break;
    case 'critic.review':
      closeStreams(state);
      push({
        key: `critic-${i}`,
        kind: 'critic',
        ok: d.ok === true,
        title: 'Critic 审阅',
        text: String(d.summary ?? ''),
        issues: Array.isArray(d.issues) ? (d.issues as unknown[]).map(String) : [],
      });
      break;
    case 'subagent.start': {
      // 不展示子代理提示词；内部思考与工具调用由后续事件按常规消息卡片展示。
      const id = String(d.id ?? '');
      state.subagentThinkIndex.delete(id);
      break;
    }
    case 'subagent.thinking': {
      const id = String(d.id ?? '');
      const delta = String(d.delta ?? '');
      if (!delta) break;
      const existing = state.subagentThinkIndex.get(id);
      if (existing !== undefined && cards[existing]) {
        const current = cards[existing]!;
        cards[existing] = { ...current, text: `${current.text ?? ''}${delta}` };
      } else {
        const idx = push({ key: `subthink-${i}`, kind: 'thinking', text: delta });
        state.subagentThinkIndex.set(id, idx);
      }
      break;
    }
    case 'subagent.tool.start': {
      const id = String(d.id ?? '');
      state.subagentThinkIndex.delete(id);
      const callId = String(d.callId ?? '');
      const idx = push({
        key: `subtool-${i}`,
        kind: 'tool',
        callId,
        tool: String(d.tool ?? ''),
        input: d.input,
        text: '运行中…',
      });
      if (callId) state.subagentToolIndex.set(`${id}:${callId}`, idx);
      break;
    }
    case 'subagent.tool': {
      const id = String(d.id ?? '');
      state.subagentThinkIndex.delete(id);
      const callId = String(d.callId ?? '');
      const idx = callId ? state.subagentToolIndex.get(`${id}:${callId}`) : undefined;
      if (idx !== undefined && cards[idx]) {
        cards[idx] = {
          ...cards[idx]!,
          ok: d.ok === true,
          text: String(d.summary ?? ''),
          ...(d.input !== undefined ? { input: d.input } : {}),
        };
      } else {
        push({
          key: `subtool-${i}`,
          kind: 'tool',
          callId,
          tool: String(d.tool ?? ''),
          ...(d.input !== undefined ? { input: d.input } : {}),
          ok: d.ok === true,
          text: String(d.summary ?? ''),
        });
      }
      break;
    }
    case 'subagent.finished': {
      const id = String(d.id ?? '');
      state.subagentThinkIndex.delete(id);
      const summary = String(d.summary ?? '').trim();
      if (d.ok !== false && summary.length > 0) {
        push({ key: `subfin-${i}`, kind: 'assistant', text: summary });
      }
      break;
    }
    case 'subagent.aggregate':
      push({
        key: `subagg-${i}`,
        kind: 'subagent',
        title: `子代理结果汇总（${String(d.count ?? 0)}）${
          d.resolution === 'manual_review' ? ' · 需核对冲突' : ''
        }`,
        text: String(d.summary ?? ''),
        conflicts: Array.isArray(d.conflicts) ? (d.conflicts as unknown[]).map(String) : [],
      });
      break;
    case 'workflow.started': {
      closeStreams(state);
      const runId = String(d.runId ?? '');
      const workflowId = String(d.workflowId ?? '');
      const card: UiCard = {
        key: `wf-${runId}-${i}`,
        kind: 'workflow',
        workflowRunId: runId,
        workflowId,
        title: `工作流 · ${workflowId || runId}`,
        text: `${String(d.nodeCount ?? 0)} 个节点`,
        workflowNodes: [],
        workflowNotes: [],
      };
      const existing = cards.findIndex(
        (item) => item.kind === 'workflow' && item.workflowRunId === runId,
      );
      if (existing >= 0) cards[existing] = card;
      else push(card);
      break;
    }
    case 'workflow.node': {
      const runId = String(d.runId ?? '');
      let idx = cards.findIndex(
        (item) => item.kind === 'workflow' && item.workflowRunId === runId,
      );
      if (idx < 0) {
        idx = push({
          key: `wf-${runId}-${i}`,
          kind: 'workflow',
          workflowRunId: runId,
          workflowId: '',
          title: `工作流 · ${runId}`,
          text: '',
          workflowNodes: [],
          workflowNotes: [],
        });
      }
      const card = cards[idx]!;
      const nodeId = String(d.nodeId ?? '');
      const node = {
        id: nodeId,
        status: String(d.status ?? ''),
        ...(typeof d.generation === 'number' ? { generation: d.generation } : {}),
        ...(typeof d.attempts === 'number' ? { attempts: d.attempts } : {}),
        ...(d.output !== undefined ? { output: String(d.output) } : {}),
        ...(d.error !== undefined ? { error: String(d.error) } : {}),
      };
      const existingNodes = card.workflowNodes ?? [];
      const nodeIdx = existingNodes.findIndex((item) => item.id === nodeId);
      const nextNodes =
        nodeIdx >= 0
          ? existingNodes.map((item, index) => (index === nodeIdx ? { ...item, ...node } : item))
          : [...existingNodes, node];
      cards[idx] = { ...card, workflowNodes: nextNodes };
      break;
    }
    case 'workflow.rollback': {
      const runId = String(d.runId ?? '');
      let idx = cards.findIndex(
        (item) => item.kind === 'workflow' && item.workflowRunId === runId,
      );
      if (idx < 0) {
        idx = push({
          key: `wf-${runId}-${i}`,
          kind: 'workflow',
          workflowRunId: runId,
          workflowId: '',
          title: `工作流 · ${runId}`,
          text: '',
          workflowNodes: [],
          workflowNotes: [],
        });
      }
      const card = cards[idx]!;
      const note = `自动回滚：${String(d.failedNode ?? '')} → ${String(d.toNode ?? '')}（第 ${String(d.rollbacks ?? 0)} 次）`;
      cards[idx] = { ...card, workflowNotes: [...(card.workflowNotes ?? []), note] };
      break;
    }
    case 'workflow.control': {
      const runId = String(d.runId ?? '');
      let idx = cards.findIndex(
        (item) => item.kind === 'workflow' && item.workflowRunId === runId,
      );
      if (idx < 0) {
        idx = push({
          key: `wf-${runId}-${i}`,
          kind: 'workflow',
          workflowRunId: runId,
          workflowId: '',
          title: `工作流 · ${runId}`,
          text: '',
          workflowNodes: [],
          workflowNotes: [],
        });
      }
      const card = cards[idx]!;
      const files = Array.isArray(d.files) ? (d.files as unknown[]).map(String) : [];
      const note =
        `控制 ${String(d.action ?? '')} ${d.ok === true ? '成功' : '失败'}` +
        (typeof d.newRunId === 'string' && d.newRunId ? ` · 新运行 ${d.newRunId}` : '') +
        (files.length > 0 ? ` · 文件 ${files.join(', ')}` : '') +
        (typeof d.error === 'string' && d.error ? ` · ${d.error}` : '');
      cards[idx] = { ...card, workflowNotes: [...(card.workflowNotes ?? []), note] };
      break;
    }
    case 'workflow.finished': {
      const runId = String(d.runId ?? '');
      let idx = cards.findIndex(
        (item) => item.kind === 'workflow' && item.workflowRunId === runId,
      );
      if (idx < 0) {
        idx = push({
          key: `wf-${runId}-${i}`,
          kind: 'workflow',
          workflowRunId: runId,
          workflowId: '',
          title: `工作流 · ${runId}`,
          text: '',
          workflowNodes: [],
          workflowNotes: [],
        });
      }
      const card = cards[idx]!;
      const status = String(d.status ?? '');
      const output = typeof d.output === 'string' ? d.output : '';
      const error = typeof d.error === 'string' ? d.error : '';
      cards[idx] = {
        ...card,
        ok: status === 'succeeded',
        workflowStatus: status,
        text: output || error || card.text || '',
      };
      break;
    }
    case 'approval.fallback':
      closeStreams(state);
      push({
        key: `af-${i}`,
        kind: 'replan',
        title: '自动审批已回退人工确认',
        text: String(d.detail ?? d.reason ?? ''),
      });
      break;
    case 'approval.request':
      closeStreams(state);
      push({
        key: `ap-${i}`,
        kind: 'approval',
        callId: String(d.callId ?? ''),
        title: String(d.command ?? ''),
        text: String(d.reason ?? ''),
      });
      break;
    case 'question.request':
      closeStreams(state);
      push({
        key: `q-${i}`,
        kind: 'question',
        callId: String(d.callId ?? ''),
        title: String(d.question ?? ''),
        options: Array.isArray(d.options) ? (d.options as unknown[]).map(String) : [],
      });
      break;
    case 'task.replan':
      closeStreams(state);
      push({
        key: `rp-${i}`,
        kind: 'replan',
        title: `重规划 · ${String(d.reason ?? '')}`,
        text: String(d.detail ?? ''),
      });
      break;
    case 'edit.undone': {
      const restored = Array.isArray(d.restored) ? (d.restored as string[]) : [];
      const skipped = Array.isArray(d.skipped) ? (d.skipped as string[]) : [];
      push({
        key: `un-${i}`,
        kind: 'undo',
        text: `已撤销 · 恢复: ${restored.join(', ') || '无'}${
          skipped.length > 0 ? ` · 跳过冲突: ${skipped.join(', ')}` : ''
        }`,
      });
      break;
    }
    case 'context.notice': {
      closeStreams(state);
      const rawItems = Array.isArray(d.items) ? (d.items as unknown[]) : [];
      const items = rawItems
        .filter(
          (item): item is { kind: string; label: string; detail: string } =>
            item !== null &&
            typeof item === 'object' &&
            typeof (item as { kind?: unknown }).kind === 'string' &&
            typeof (item as { label?: unknown }).label === 'string' &&
            typeof (item as { detail?: unknown }).detail === 'string',
        )
        .map((item) => ({ kind: item.kind, label: item.label, detail: item.detail }));
      if (items.length > 0) {
        push({
          key: `ctx-${i}`,
          kind: 'notice',
          title: '上下文提示',
          items,
        });
      }
      break;
    }
    case 'error':
      closeStreams(state);
      state.turnErrors.push({
        code: String(d.code ?? 'ERROR'),
        message: String(d.message ?? ''),
      });
      push({
        key: `er-${i}`,
        kind: 'error',
        title: String(d.code ?? 'ERROR'),
        text: String(d.message ?? ''),
        ...(d.retryable === true ? { retryable: true } : {}),
      });
      break;
    case 'turn.finished': {
      closeStreams(state);
      const outcome = String(d.outcome ?? '');
      const lastError = state.turnErrors.at(-1);
      const inputTokens = Number(d.usage?.inputTokens ?? 0);
      const outputTokens = Number(d.usage?.outputTokens ?? 0);
      const durationMs = Number(d.durationMs ?? 0);
      push({
        key: `tf-${i}`,
        kind: 'summary',
        outcome,
        text: `${inputTokens} in / ${outputTokens} out · ${durationMs}ms`,
        turnReport: {
          outcome,
          durationMs,
          inputTokens,
          outputTokens,
          toolCalls: state.turnToolCalls,
          edits: state.turnEdits,
          files: state.turnFiles.size,
          ...(lastError ? { errorCode: lastError.code, errorMessage: lastError.message } : {}),
          emptyReply: !state.turnHasText,
        },
      });
      resetTurnStats(state);
      break;
    }
    case 'session.state': {
      const todo = Array.isArray(d.todo) ? (d.todo as TodoItem[]) : [];
      if (todo.length > 0) {
        const planCard: UiCard = { key: `plan-${i}`, kind: 'plan', todo };
        if (state.planIndex >= 0) cards[state.planIndex] = planCard;
        else state.planIndex = push(planCard);
      }
      break;
    }
    default:
      break;
  }
}

function deriveCards(events: LoomEvent[]): UiCard[] {
  const state = createCardProjector();
  for (const ev of events) projectEvent(state, ev);
  return state.cards;
}

type ChatRenderEntry =
  | { type: 'card'; card: UiCard; index: number }
  | {
      type: 'turn';
      key: string;
      user: { card: UiCard; index: number };
      activity: Array<{ card: UiCard; index: number }>;
      final: { card: UiCard; index: number } | null;
      summary: { card: UiCard; index: number };
    };

/** 按用户回合分组消息卡片：已结束的回合折叠执行过程，仅保留「任务耗时」+ 最终回复。 */
function buildChatEntries(cards: readonly UiCard[]): ChatRenderEntry[] {
  const entries: ChatRenderEntry[] = [];
  let i = 0;
  while (i < cards.length) {
    const card = cards[i]!;
    if (card.kind !== 'user') {
      entries.push({ type: 'card', card, index: i });
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < cards.length && cards[end]!.kind !== 'user') end += 1;
    let summaryRel = -1;
    for (let k = end - 1; k > i; k -= 1) {
      if (cards[k]!.kind === 'summary') {
        summaryRel = k;
        break;
      }
    }
    if (summaryRel < 0) {
      for (let k = i; k < end; k += 1) entries.push({ type: 'card', card: cards[k]!, index: k });
      i = end;
      continue;
    }
    let finalRel = -1;
    for (let k = summaryRel - 1; k > i; k -= 1) {
      const candidate = cards[k]!;
      if (candidate.kind === 'assistant' && !candidate.key.startsWith('subfin-')) {
        finalRel = k;
        break;
      }
    }
    const activity: Array<{ card: UiCard; index: number }> = [];
    for (let k = i + 1; k < summaryRel; k += 1) {
      if (k === finalRel) continue;
      activity.push({ card: cards[k]!, index: k });
    }
    entries.push({
      type: 'turn',
      key: `turn-${cards[summaryRel]!.key}`,
      user: { card, index: i },
      activity,
      final: finalRel >= 0 ? { card: cards[finalRel]!, index: finalRel } : null,
      summary: { card: cards[summaryRel]!, index: summaryRel },
    });
    for (let k = summaryRel + 1; k < end; k += 1) {
      entries.push({ type: 'card', card: cards[k]!, index: k });
    }
    i = end;
  }
  return entries;
}

function expandTopDirs(nodes: TreeNode[]): Record<string, boolean> {
  const expanded: Record<string, boolean> = {};
  for (const node of nodes) if (node.kind === 'dir') expanded[node.path] = true;
  return expanded;
}

function FileTreeView({
  nodes,
  expanded,
  onToggle,
  onOpen,
  activeFile,
  changedFiles,
  selectedPath,
  onSelect,
  onNodeContextMenu,
}: {
  nodes: TreeNode[];
  expanded: Record<string, boolean>;
  onToggle: (path: string) => void;
  onOpen: (path: string) => void;
  activeFile: string | null;
  changedFiles: Record<string, boolean>;
  selectedPath?: string | null;
  onSelect?: (path: string) => void;
  onNodeContextMenu?: (event: ReactMouseEvent, node: TreeNode) => void;
}) {
  const renderNodes = (list: TreeNode[], depth: number): ReactNode =>
    list.map((node) => {
      const isDir = node.kind === 'dir';
      const isExpanded = expanded[node.path] === true;
      const pad: CSSProperties = { paddingLeft: 10 + depth * 13 };
      return (
        <div key={node.path}>
          <button
            type="button"
            className={`tree-row ${activeFile === node.path ? 'active' : ''} ${
              selectedPath === node.path ? 'selected' : ''
            }`}
            style={pad}
            onClick={() => {
              onSelect?.(node.path);
              if (isDir) onToggle(node.path);
              else onOpen(node.path);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onNodeContextMenu?.(event, node);
            }}
            title={node.path}
          >
            {isDir ? (
              <Icon name={isExpanded ? 'chevronDown' : 'chevronRight'} size={11} className="tree-chevron" />
            ) : (
              <span className="tree-chevron-space" />
            )}
            {isDir ? (
              <Icon
                name={isExpanded ? 'folderOpen' : 'folder'}
                size={14}
                className={`folder-icon ${isExpanded ? 'open' : ''}`}
              />
            ) : (
              <span className={`file-glyph small ${fileClass(node.name)}`}>{fileGlyph(node.name)}</span>
            )}
            <span className="tree-name">{node.name}</span>
            {!isDir && changedFiles[node.path] && <span className="tree-change-dot" title="Agent 已修改" />}
          </button>
          {isDir && isExpanded && node.children && node.children.length > 0 && (
            <div>{renderNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });
  return <div className="file-tree">{renderNodes(nodes, 0)}</div>;
}

function CodeViewer({
  path,
  text,
  activeLine,
}: {
  path: string;
  text: string;
  activeLine: number | null;
}) {
  const language = languageForPath(path);
  const highlighted = useMemo(() => highlightCodeLines(text, language), [text, language]);
  const maxLines = 1500;
  const totalLines = highlighted.length;
  const visible = highlighted.slice(0, maxLines);
  useEffect(() => {
    if (activeLine === null) return;
    const el = document.querySelector('.code-line.active');
    el?.scrollIntoView({ block: 'center' });
  }, [path, activeLine, text]);
  return (
    <div className="code-view">
      {visible.map((line, i) => (
        <div key={i} className={`code-line ${activeLine === i + 1 ? 'active' : ''}`}>
          <span className="line-no">{i + 1}</span>
          <span
            className="line-text"
            dangerouslySetInnerHTML={{ __html: line.length > 0 ? line : '\u00a0' }}
          />
        </div>
      ))}
      {totalLines > maxLines && (
        <div className="code-truncated">文件较长，仅显示前 {maxLines} 行（共 {totalLines} 行）</div>
      )}
    </div>
  );
}

function TokenRing({
  used,
  limit,
  onClick,
}: {
  used: number;
  limit: number;
  onClick?: () => void;
}) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const r = 7;
  const c = 2 * Math.PI * r;
  const dash = c * (pct / 100);
  return (
    <button
      type="button"
      className={`token-ring ${pct >= 85 ? 'warn' : ''}`}
      onClick={onClick}
      title={limit > 0 ? `上下文预算 ${used}/${limit} tokens (${pct}%)，点击查看构成` : '上下文预算'}
    >
      <svg width="18" height="18" viewBox="0 0 20 20">
        <circle cx="10" cy="10" r={r} className="ring-bg" />
        <circle
          cx="10"
          cy="10"
          r={r}
          className="ring-fg"
          strokeDasharray={`${dash} ${c - dash}`}
          transform="rotate(-90 10 10)"
        />
      </svg>
      <span>{pct}%</span>
    </button>
  );
}

function budgetSectionLabel(key: string): string {
  const labels: Record<string, string> = {
    contract: 'S0 系统契约',
    rules: 'S2 项目规则',
    memory: '项目记忆',
    skills: 'S1 可用技能',
    summary: 'S4 历史摘要',
    history: 'S4 会话历史',
    snippets: 'S3 检索片段',
    references: 'S6 引用内容',
    todo: 'S6 当前计划',
    tools: 'S5 工具观察',
  };
  return labels[key] ?? key;
}

function InlineDiffView({
  callId,
  file,
  hunks,
  hunkStates,
  onKeep,
  onReject,
}: {
  callId: string;
  file: string;
  hunks: DiffHunk[];
  hunkStates: Record<string, 'accepted' | 'rejected'>;
  onKeep: (callId: string, file: string, index: number) => void;
  onReject: (callId: string, file: string, index: number, hunk: DiffHunk) => void;
}) {
  return (
    <div className="inline-diff-view">
      {hunks.map((hunk, hi) => {
        const state = hunkStates[hunkStateKey(callId, file, hi)];
        return (
          <div key={hi} className={`inline-hunk ${state ?? ''}`}>
            <div className="diff-line context hunk-head">
              <span>
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </span>
              <span className="hunk-actions">
                {state === 'rejected' ? (
                  <span className="accepted-tag rejected-tag">已拒绝</span>
                ) : state === 'accepted' ? (
                  <span className="accepted-tag">已保留</span>
                ) : (
                  <>
                    <button type="button" className="ghost-sm" onClick={() => onKeep(callId, file, hi)}>
                      保留
                    </button>
                    <button
                      type="button"
                      className="ghost-sm danger-text"
                      onClick={() => onReject(callId, file, hi, hunk)}
                    >
                      拒绝
                    </button>
                  </>
                )}
              </span>
            </div>
            {hunk.lines.map((line, li) => (
              <div key={li} className={`diff-line ${line.kind}`}>
                <span className="diff-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</span>
                <span>{line.text || '\u00a0'}</span>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function QuestionCardView({
  card,
  answer,
  onAnswer,
}: {
  card: UiCard;
  answer?: string;
  onAnswer: (callId: string, answer: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const answered = answer !== undefined;
  const submit = (): void => {
    const value = draft.trim();
    if (value.length === 0 || answered || !card.callId) return;
    onAnswer(card.callId, value);
    setDraft('');
  };
  return (
    <div className={`approval-card question-card ${answered ? 'done' : ''}`}>
      <div className="approval-head">
        <span className="approval-icon">
          <Icon name="alert" size={13} />
        </span>
        <span className="approval-title">需要你的选择</span>
        {answered && <span className="done-chip">已回答</span>}
      </div>
      <div className="question-text">{card.title}</div>
      {(card.options ?? []).length > 0 && (
        <div className="question-options">
          {(card.options ?? []).map((option) => (
            <button
              key={option}
              type="button"
              className="btn-ghost sm"
              disabled={answered || !card.callId}
              onClick={() => {
                if (!answered && card.callId) onAnswer(card.callId, option);
              }}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      {answered ? (
        <div className="question-answer">
          <Icon name="check" size={11} />
          已回答：{answer}
        </div>
      ) : (
        <div className="question-input-row">
          <input
            className="question-input"
            value={draft}
            placeholder="或输入自定义回答…"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submit();
              }
            }}
          />
          <button
            type="button"
            className="btn-primary sm"
            disabled={draft.trim().length === 0 || !card.callId}
            onClick={submit}
          >
            提交回答
          </button>
        </div>
      )}
    </div>
  );
}

function PlanCardView({ items }: { items: TodoItem[] }) {
  const done = items.filter((item) => item.status === 'done').length;
  return (
    <div className="plan-card">
      <div className="plan-head">
        <span className="plan-title">
          <Icon name="list" size={13} />
          任务计划
        </span>
        <span className="plan-progress">
          {done}/{items.length}
        </span>
      </div>
      <div className="plan-bar">
        <div style={{ width: `${items.length > 0 ? (done / items.length) * 100 : 0}%` }} />
      </div>
      <div className="plan-items">
        {items.map((item) => (
          <div key={item.id} className={`plan-item ${item.status}`}>
            <span className="plan-check">
              {item.status === 'done' ? (
                <Icon name="check" size={10} />
              ) : item.status === 'in_progress' ? (
                <span className="pulse-dot" />
              ) : null}
            </span>
            <span>{item.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 思考节点：发送后立即弹出，流式时按动画帧合并最新全文（无人工延迟），结束后强制显示全文。 */
function ThinkingNode({ text, live }: { text: string; live: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [frameText, setFrameText] = useState(text);
  const latestTextRef = useRef(text);
  const frameRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 与参考图一致：思考进行中自动展开，结束后自动收起为“思考 >”；用户手动操作后保持其选择。
  const open = userOpen ?? live;

  // 不人为延迟：每帧合并一次最新全文，避免逐字滞后；思考结束时同步刷新为完整文本。
  useEffect(() => {
    latestTextRef.current = text;
    if (!live) {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
      setFrameText(text);
      return;
    }
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      setFrameText(latestTextRef.current);
    });
  }, [text, live]);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, frameText]);

  return (
    <div className={`thinking-node ${live ? 'is-live' : ''} ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        className="thinking-node-summary"
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
      >
        <span className="thinking-node-icon">
          {live ? <span className="thinking-spinner" aria-hidden="true" /> : <span className="thinking-dot" aria-hidden="true" />}
        </span>
        <span className="thinking-node-title">{live ? '正在思考' : '思考'}</span>
        <Icon name="chevronRight" size={12} className="thinking-node-chevron" />
      </button>
      {open && (
        <div className="thinking-node-card">
          <div className="thinking-node-body" ref={bodyRef}>
            {frameText.length > 0 ? (
              <MarkdownContent text={frameText} className="md-thinking" />
            ) : (
              live && <span className="thinking-pending">正在思考…</span>
            )}
            {live && <span className="thinking-cursor" aria-hidden="true" />}
          </div>
          <button
            type="button"
            className="thinking-node-collapse"
            onClick={() => setUserOpen(false)}
            title="收起思考"
            aria-label="收起思考"
          >
            <Icon name="chevronDown" size={13} />
          </button>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [info, setInfo] = useState<StateResponse | null>(null);
  const [events, setEvents] = useState<LoomEvent[]>([]);
  const [ready, setReady] = useState(false);
  const [authStatus, setAuthStatus] = useState<{
    hasAccount: boolean;
    authenticated: boolean;
    username: string | null;
  } | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState<Record<string, boolean>>({});
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [acceptedEdits, setAcceptedEdits] = useState<Record<string, boolean>>({});
  const [hunkStates, setHunkStates] = useState<Record<string, 'accepted' | 'rejected'>>({});
  const [pendingReviewFiles, setPendingReviewFiles] = useState<Record<string, boolean>>({});
  const [showInlineDiff, setShowInlineDiff] = useState(false);
  const [changeMenuOpen, setChangeMenuOpen] = useState(true);
  const [showBudgetDetails, setShowBudgetDetails] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accessMode, setAccessMode] = useState<AccessMode>('manual');
  const [accessMenuOpen, setAccessMenuOpen] = useState(false);
  const [governanceOpen, setGovernanceOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuRequest | null>(null);
  const [selectedTreePath, setSelectedTreePath] = useState<string | null>(null);
  const [helpDialog, setHelpDialog] = useState<'shortcuts' | 'about' | null>(null);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [appMenu, setAppMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [skills, setSkills] = useState<SkillOption[]>([]);
  const [mcpServers, setMcpServers] = useState<McpOption[]>([]);
  const [pricing, setPricing] = useState<{ inputPerMillion: number; outputPerMillion: number }>({
    inputPerMillion: 0,
    outputPerMillion: 0,
  });
  const [quota, setQuota] = useState<{ maxTokens: number; maxToolCalls: number; maxDurationMs: number }>({
    maxTokens: 0,
    maxToolCalls: 0,
    maxDurationMs: 0,
  });
  const [composerBlocks, setComposerBlocks] = useState<Array<{ kind: string; value: string; label?: string }>>([]);
  const [queue, setQueue] = useState<
    Array<{ id: string; sessionId: string; text: string; payload: ComposerPayload | null; agentId: string }>
  >([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [workspaceSymbols, setWorkspaceSymbols] = useState<SymbolOption[]>([]);
  const [recentFiles, setRecentFiles] = useState<string[]>([]);
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(() => loadUiPrefs());
  const tr = useMemo(() => createTranslator(uiPrefs.locale), [uiPrefs.locale]);

  useEffect(() => {
    applyTheme(uiPrefs.theme, uiPrefs.accentColor);
  }, [uiPrefs.theme, uiPrefs.accentColor]);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('explorer');
  const [agentOpen, setAgentOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredWidth('loom.sidebarWidth', SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH),
  );
  const [agentWidth, setAgentWidth] = useState(() =>
    readStoredWidth('loom.agentWidth', AGENT_DEFAULT_WIDTH, AGENT_MIN_WIDTH, AGENT_MAX_WIDTH),
  );
  const [resizingPanel, setResizingPanel] = useState<'sidebar' | 'agent' | null>(null);
  const resizeStateRef = useRef<{ side: 'sidebar' | 'agent'; startX: number; startWidth: number } | null>(null);
  const [bottomOpen, setBottomOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState<BottomTab>('terminal');
  const [agents, setAgents] = useState<AgentProfile[]>(() => DEFAULT_AGENTS.map((agent) => ({ ...agent })));
  const [selectedAgentId, setSelectedAgentId] = useState<string>(DEFAULT_AGENT_ID);
  const [visibleCardLimit, setVisibleCardLimit] = useState<number>(80);
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyLoadingRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem('loom.sidebarWidth', String(sidebarWidth));
    } catch {
      // 忽略本地存储不可用的情况
    }
  }, [sidebarWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem('loom.agentWidth', String(agentWidth));
    } catch {
      // 忽略本地存储不可用的情况
    }
  }, [agentWidth]);

  // 窗口缩放或面板显隐变化时重新约束宽度，避免两侧面板挤压主区域或互相重叠。
  useEffect(() => {
    const sync = (): void => {
      const next = fitPanelWidths(window.innerWidth, sidebarOpen, agentOpen, sidebarWidth, agentWidth);
      setSidebarWidth((prev) => (prev === next.sidebarWidth ? prev : next.sidebarWidth));
      setAgentWidth((prev) => (prev === next.agentWidth ? prev : next.agentWidth));
    };
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [sidebarOpen, agentOpen, sidebarWidth, agentWidth]);

  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [changedFiles, setChangedFiles] = useState<Record<string, boolean>>({});
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [files, setFiles] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [activeLine, setActiveLine] = useState<number | null>(null);

  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);

  const [gitStatus, setGitStatus] = useState<GitStatusResponse | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitDiff, setGitDiff] = useState<{
    path: string;
    staged: boolean;
    loading: boolean;
    error?: string;
    data?: GitDiffResponse;
  } | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [searching, setSearching] = useState(false);

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const draftMetaRef = useRef<{ key: string } | null>(null);
  const seenEventSeqsRef = useRef<Set<number>>(new Set());
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<ComposerEditorHandle | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const queueFlushingRef = useRef(false);
  const cardCacheRef = useRef<{
    events: LoomEvent[];
    projector: CardProjector;
  } | null>(null);
  const eventsRef = useRef<LoomEvent[]>([]);
  const maxEventSeqRef = useRef(0);
  const filesRef = useRef<Record<string, string>>({});
  const draftsRef = useRef<Record<string, string>>({});
  const editHistoryRef = useRef<Record<string, { stack: string[]; index: number; lastPushAt: number }>>({});
  const agentSelectionTouchedRef = useRef(false);
  const activeFileRef = useRef<string | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const editHighlightRef = useRef<HTMLDivElement | null>(null);
  const gitStatusReqRef = useRef(0);
  const gitDiffReqRef = useRef(0);
  const sessionsReqRef = useRef(0);
  eventsRef.current = events;
  filesRef.current = files;
  draftsRef.current = drafts;
  activeFileRef.current = activeFile;

  const fetchFileText = useCallback(async (rel: string): Promise<string | null> => {
    try {
      const res = await fetch(api(`/api/file?path=${encodeURIComponent(rel)}`));
      const data = (await res.json()) as { path?: string; text?: string; error?: string };
      if (!res.ok) {
        setNotice(data.error ?? '读取文件失败');
        return null;
      }
      return typeof data.text === 'string' ? data.text : null;
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, []);

  /** 外部（Agent 编辑 / 拒绝 / 撤销）改写磁盘后同步编辑器：无未保存手改时一并刷新草稿，避免显示旧内容或保存时回写覆盖。 */
  const syncFileFromDisk = useCallback((file: string, text: string) => {
    const previousSaved = filesRef.current[file];
    filesRef.current = { ...filesRef.current, [file]: text };
    setFiles((prev) => ({ ...prev, [file]: text }));
    const currentDraft = draftsRef.current[file];
    const clean = currentDraft === undefined || currentDraft === previousSaved;
    if (clean) {
      const nextDrafts = { ...draftsRef.current, [file]: text };
      draftsRef.current = nextDrafts;
      setDrafts(nextDrafts);
      editHistoryRef.current[file] = { stack: [text], index: 0, lastPushAt: 0 };
    }
  }, []);

  const refreshTree = useCallback(async () => {
    setTreeLoading(true);
    try {
      const res = await fetch(api('/api/tree'));
      const data = (await res.json()) as { nodes?: TreeNode[]; error?: string };
      if (!res.ok) {
        setNotice(data.error ?? '读取工作区失败');
        return;
      }
      const nodes = data.nodes ?? [];
      setTree(nodes);
      setExpandedDirs((prev) => (Object.keys(prev).length > 0 ? prev : expandTopDirs(nodes)));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setTreeLoading(false);
    }
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const res = await fetch(api('/api/state'));
      if (res.status === 401) {
        notifyUnauthorized();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json()) as StateResponse;
      // 事件流已经收到更新的事件（如 turn.finished）时，忽略较早抓取的状态快照，避免把 busy 重新置回 true。
      const serverSeq = maxEventSeq(data.events ?? []);
      if (serverSeq < maxEventSeqRef.current) return;
      if (serverSeq > maxEventSeqRef.current) maxEventSeqRef.current = serverSeq;
      setInfo(data);
      setBusy(resolveSnapshotBusy(data));
    } catch {
      // 忽略刷新失败，由 notice 与连接点提示。
    }
  }, []);

  const resetSessionEvents = useCallback((nextEvents: LoomEvent[]) => {
    const seen = new Set<number>();
    for (const item of nextEvents) {
      if (typeof item.seq === 'number') seen.add(item.seq);
    }
    seenEventSeqsRef.current = seen;
    maxEventSeqRef.current = maxEventSeq(nextEvents);
    setHistoryHasMore(hasOlderEvents(nextEvents));
    setEvents(nextEvents);
  }, []);

  const loadOlderHistory = useCallback(async () => {
    const sid = info?.sessionId;
    if (!sid || historyLoadingRef.current) return;
    const earliest = eventsRef.current.find((item) => typeof item.seq === 'number')?.seq;
    if (typeof earliest !== 'number' || earliest <= 1) {
      setHistoryHasMore(false);
      return;
    }
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    try {
      const res = await fetch(
        api(`/api/sessions/events?id=${encodeURIComponent(sid)}&beforeSeq=${earliest}&limit=2000`),
      );
      const data = (await res.json().catch(() => ({}))) as {
        events?: LoomEvent[];
        hasMore?: boolean;
        error?: string;
      };
      if (!res.ok) {
        setNotice(data.error ?? '加载历史消息失败');
        return;
      }
      const older = Array.isArray(data.events) ? data.events : [];
      if (older.length > 0) {
        for (const item of older) {
          if (typeof item.seq === 'number') seenEventSeqsRef.current.add(item.seq);
        }
        cardCacheRef.current = null;
        setEvents((prev) => {
          const existing = new Set(prev.map((item) => item.seq).filter((seq) => typeof seq === 'number'));
          const merged = older.filter((item) => typeof item.seq !== 'number' || !existing.has(item.seq));
          return [...merged, ...prev];
        });
        setVisibleCardLimit((prev) => prev + 80);
      }
      setHistoryHasMore(data.hasMore === true);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      historyLoadingRef.current = false;
      setHistoryLoading(false);
    }
  }, [info?.sessionId]);

  /** 会话级操作（编辑重发/重新生成/重试/分支）后以服务端事件流为准重置前端状态。 */
  const reloadSessionState = useCallback(async (): Promise<StateResponse | null> => {
    try {
      const res = await fetch(api('/api/state'));
      if (!res.ok) return null;
      const data = (await res.json()) as StateResponse;
      setInfo(data);
      setBusy(resolveSnapshotBusy(data));
      resetSessionEvents(data.events ?? []);
      return data;
    } catch {
      return null;
    }
  }, [resetSessionEvents]);

  const refreshGit = useCallback(async () => {
    const reqId = ++gitStatusReqRef.current;
    setGitLoading(true);
    try {
      const res = await fetch(api('/api/git/status'));
      const data = (await res.json().catch(() => ({}))) as Partial<GitStatusResponse> & { error?: string };
      if (reqId !== gitStatusReqRef.current) return;
      if (!res.ok) {
        setGitStatus({
          available: false,
          branch: null,
          files: [],
          error: data.error ?? '读取 Git 状态失败',
        });
        return;
      }
      setGitStatus({
        available: data.available === true,
        branch: typeof data.branch === 'string' ? data.branch : null,
        files: Array.isArray(data.files) ? data.files : [],
        ...(data.error ? { error: data.error } : {}),
      });
    } catch (err) {
      if (reqId !== gitStatusReqRef.current) return;
      setGitStatus({
        available: false,
        branch: null,
        files: [],
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (reqId === gitStatusReqRef.current) setGitLoading(false);
    }
  }, []);

  const openGitDiff = useCallback(async (file: GitFileChange, forceStaged?: boolean) => {
    const useStaged = forceStaged === true || (file.staged && !file.unstaged);
    const reqId = ++gitDiffReqRef.current;
    setGitDiff({ path: file.path, staged: useStaged, loading: true });
    try {
      const res = await fetch(
        api(`/api/git/diff?path=${encodeURIComponent(file.path)}${useStaged ? '&staged=1' : ''}`),
      );
      const data = (await res.json().catch(() => ({}))) as Partial<GitDiffResponse> & { error?: string };
      if (reqId !== gitDiffReqRef.current) return;
      if (!res.ok) {
        setGitDiff({ path: file.path, staged: useStaged, loading: false, error: data.error ?? '读取差异失败' });
        return;
      }
      setGitDiff({
        path: file.path,
        staged: useStaged,
        loading: false,
        data: {
          path: typeof data.path === 'string' ? data.path : file.path,
          diff: typeof data.diff === 'string' ? data.diff : '',
          binary: data.binary === true,
          truncated: data.truncated === true,
        },
      });
    } catch (err) {
      if (reqId !== gitDiffReqRef.current) return;
      setGitDiff({
        path: file.path,
        staged: useStaged,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);

  useEffect(() => {
    if (!ready || !info?.workspaceRoot || !sidebarOpen || sidebarTab !== 'git') return;
    void refreshGit();
  }, [ready, info?.workspaceRoot, sidebarOpen, sidebarTab, refreshGit]);

  const refreshSessions = useCallback(async () => {
    const reqId = ++sessionsReqRef.current;
    setSessionsLoading(true);
    try {
      const res = await fetch(api('/api/sessions'));
      const data = (await res.json().catch(() => ({}))) as Partial<SessionsResponse> & { error?: string };
      if (reqId !== sessionsReqRef.current) return;
      if (!res.ok) {
        setNotice(data.error ?? '读取会话历史失败');
        return;
      }
      setSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      if (reqId !== sessionsReqRef.current) return;
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === sessionsReqRef.current) setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!ready || !info?.workspaceRoot || !sidebarOpen || sidebarTab !== 'sessions') return;
    void refreshSessions();
  }, [ready, info?.workspaceRoot, sidebarOpen, sidebarTab, refreshSessions]);

  const applySessionState = useCallback((state: StateResponse) => {
    maxEventSeqRef.current = maxEventSeq(state.events ?? []);
    setInfo(state);
    setEvents(state.events ?? []);
    setHistoryHasMore(hasOlderEvents(state.events ?? []));
    setBusy(resolveSnapshotBusy(state));
    setAnswered({});
    setQuestionAnswers({});
    setAcceptedEdits({});
    setHunkStates({});
    setPendingReviewFiles({});
    setShowInlineDiff(false);
    setChangedFiles({});
    setGitDiff(null);
    setNotice(null);
    autoScrollRef.current = true;
    setPrompt('');
    setComposerBlocks([]);
    cardCacheRef.current = null;
    composerRef.current?.clear();
  }, []);

  useEffect(() => {
    setRecentFiles(loadRecentFiles(info?.workspaceRoot));
  }, [info?.workspaceRoot]);

  const draftKey =
    ready && info?.workspaceRoot && info.sessionId
      ? `${info.workspaceRoot}::${info.sessionId}`
      : null;

  useEffect(() => {
    if (!draftKey) return;
    if (draftMetaRef.current?.key !== draftKey) {
      draftMetaRef.current = { key: draftKey };
      try {
        const saved = window.localStorage.getItem(`loom.draft:${draftKey}`);
        if (saved && saved.trim().length > 0) {
          setPrompt(saved);
          requestAnimationFrame(() => composerRef.current?.setText(saved));
        }
      } catch {
        // localStorage 不可用时忽略草稿恢复
      }
      return;
    }
    try {
      if (prompt.trim().length > 0) window.localStorage.setItem(`loom.draft:${draftKey}`, prompt);
      else window.localStorage.removeItem(`loom.draft:${draftKey}`);
    } catch {
      // 忽略本地存储异常
    }
  }, [draftKey, prompt]);

  const loadBlockSources = useCallback(async () => {
    try {
      const res = await fetch(api('/api/blocks/skills'));
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { skills?: SkillOption[] };
        setSkills(Array.isArray(data.skills) ? data.skills : []);
      }
    } catch {
      // 忽略 Skill 列表读取失败，输入框仍可插入文件块。
    }
    try {
      const res = await fetch(api('/api/blocks/mcp'));
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { servers?: McpOption[] };
        setMcpServers(Array.isArray(data.servers) ? data.servers : []);
      }
    } catch {
      // 忽略 MCP 列表读取失败。
    }
    try {
      const res = await fetch(api('/api/blocks/files?limit=2000'));
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { files?: unknown };
        setWorkspaceFiles(
          Array.isArray(data.files) ? data.files.filter((item): item is string => typeof item === 'string') : [],
        );
      }
    } catch {
      // 忽略文件候选读取失败，回退到文件树候选。
    }
    try {
      const res = await fetch(api('/api/blocks/symbols?limit=500'));
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { symbols?: unknown };
        const list: SymbolOption[] = [];
        if (Array.isArray(data.symbols)) {
          for (const item of data.symbols) {
            if (item === null || typeof item !== 'object') continue;
            const row = item as Record<string, unknown>;
            if (typeof row.name !== 'string' || row.name.length === 0) continue;
            list.push({
              name: row.name,
              ...(typeof row.path === 'string' ? { path: row.path } : {}),
              ...(typeof row.kind === 'string' ? { kind: row.kind } : {}),
              ...(typeof row.startLine === 'number' ? { startLine: row.startLine } : {}),
            });
          }
        }
        setWorkspaceSymbols(list);
      }
    } catch {
      // 忽略符号候选读取失败。
    }
  }, []);

  const loadAgentSettings = useCallback(async () => {
    try {
      const res = await fetch(api('/api/settings'));
      if (!res.ok) return;
      const data = (await res.json()) as {
        agents?: unknown;
        defaultAgent?: unknown;
        accessMode?: unknown;
        modelInputPricePerMillion?: unknown;
        modelOutputPricePerMillion?: unknown;
        quotaMaxTokens?: unknown;
        quotaMaxToolCalls?: unknown;
        quotaMaxDurationMs?: unknown;
      };
      const numeric = (value: unknown): number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
      setPricing({
        inputPerMillion: numeric(data.modelInputPricePerMillion),
        outputPerMillion: numeric(data.modelOutputPricePerMillion),
      });
      setQuota({
        maxTokens: numeric(data.quotaMaxTokens),
        maxToolCalls: numeric(data.quotaMaxToolCalls),
        maxDurationMs: numeric(data.quotaMaxDurationMs),
      });
      setAccessMode(normalizeAccessMode(data.accessMode));
      const rawAgents = Array.isArray(data.agents) ? data.agents : [];
      const list: AgentProfile[] = [];
      for (const item of rawAgents) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
        const row = item as Record<string, unknown>;
        if (typeof row.id !== 'string' || typeof row.name !== 'string') continue;
        list.push({
          id: row.id,
          name: row.name,
          description: typeof row.description === 'string' ? row.description : '',
          instruction: typeof row.instruction === 'string' ? row.instruction : '',
        });
      }
      const nextAgents = list.length > 0 ? list : DEFAULT_AGENTS.map((agent) => ({ ...agent }));
      setAgents(nextAgents);
      const preferred =
        typeof data.defaultAgent === 'string' && nextAgents.some((agent) => agent.id === data.defaultAgent)
          ? data.defaultAgent
          : nextAgents[0]!.id;
      setSelectedAgentId((prev) => {
        if (agentSelectionTouchedRef.current && nextAgents.some((agent) => agent.id === prev)) return prev;
        agentSelectionTouchedRef.current = false;
        return preferred;
      });
    } catch {
      // 读取智能体配置失败时保留当前列表
    }
  }, []);

  useEffect(() => {
    if (!ready || !info?.workspaceRoot) return;
    void loadAgentSettings();
  }, [ready, info?.workspaceRoot, loadAgentSettings]);

  // F-14 长会话窗口化：切换会话时回到默认最近 80 张卡片。
  useEffect(() => {
    setVisibleCardLimit(80);
  }, [info?.sessionId]);

  const changeAccessMode = useCallback(
    async (mode: AccessMode) => {
      setAccessMenuOpen(false);
      const previous = accessMode;
      if (mode === 'full' && previous !== 'full') {
        const confirmed = await confirmDialog({
          title: '开启完全访问（高风险）',
          message:
            '完全访问模式下，Agent 将跳过所有审批门直接执行写文件、运行命令等操作。请确认你已了解风险并信任当前任务，可随时切换回人工/自动审批模式。',
          confirmText: '确认开启',
          cancelText: '取消',
          danger: true,
        });
        if (!confirmed) return;
      }
      setAccessMode(mode);
      setNotice(null);
      try {
        const res = await fetch(api('/api/access-mode'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          accessMode?: unknown;
          error?: string;
        };
        if (!res.ok) {
          setAccessMode(previous);
          setNotice(data.error ?? '保存访问权限失败');
          return;
        }
        setAccessMode(normalizeAccessMode(data.accessMode ?? mode));
      } catch (err) {
        setAccessMode(previous);
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [accessMode],
  );

  // 工作区变化时刷新可插入的 Skill / MCP 块数据源。
  useEffect(() => {
    if (!ready || !info?.workspaceRoot) return;
    void loadBlockSources();
  }, [ready, info?.workspaceRoot, loadBlockSources]);

  const switchWorkspace = useCallback(
    async (target: string) => {
      setSwitchingSession(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/workspace/switch'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: target }),
        });
        const data = (await res.json().catch(() => ({}))) as Partial<StateResponse> & { error?: string };
        if (!res.ok || !data.workspaceRoot) {
          throw new Error(data.error ?? '切换工作区失败');
        }
        setOpenTabs([]);
        setActiveFile(null);
        setFiles({});
        setDrafts({});
        setTree([]);
        setExpandedDirs({});
        setChangedFiles({});
        setGitStatus(null);
        setGitDiff(null);
        setSearchResults([]);
        applySessionState(data as StateResponse);
        await refreshTree();
        void refreshGit();
        void refreshSessions();
      } finally {
        setSwitchingSession(false);
      }
    },
    [applySessionState, refreshTree, refreshGit, refreshSessions],
  );

  const resetWorkspaceState = useCallback(() => {
    setReady(false);
    setInfo(null);
    setEvents([]);
    setHistoryHasMore(false);
    setHistoryLoading(false);
    historyLoadingRef.current = false;
    maxEventSeqRef.current = 0;
    setBusy(false);
    setSessions([]);
    setTree([]);
    setExpandedDirs({});
    setChangedFiles({});
    setOpenTabs([]);
    setActiveFile(null);
    setFiles({});
    setDrafts({});
    setGitStatus(null);
    setGitDiff(null);
    setSearchQuery('');
    setSearchResults([]);
    setSkills([]);
    setMcpServers([]);
    setComposerBlocks([]);
    setQueue([]);
    setWorkspaceFiles([]);
    setWorkspaceSymbols([]);
    setRecentFiles([]);
    cardCacheRef.current = null;
    setSettingsOpen(false);
    setGovernanceOpen(false);
    setPickerOpen(false);
    setAppMenu(null);
    setCtxMenu(null);
    setHelpDialog(null);
  }, []);

  const handleAuthenticated = useCallback(
    async (payload: { username: string; token: string }) => {
      setAuthStatus({ hasAccount: true, authenticated: true, username: payload.username });
      setBootError(null);
      setNotice(null);
      try {
        const res = await fetch(api('/api/state'));
        if (res.status === 401) {
          notifyUnauthorized();
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as StateResponse;
        maxEventSeqRef.current = maxEventSeq(data.events ?? []);
        setInfo(data);
        setEvents(data.events ?? []);
        setHistoryHasMore(hasOlderEvents(data.events ?? []));
        setBusy(resolveSnapshotBusy(data));
        setReady(true);
        if (data.workspaceRoot) {
          await refreshTree();
          void refreshGit();
          void refreshSessions();
        }
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshTree, refreshGit, refreshSessions],
  );

  const handleLogout = useCallback(async () => {
    try {
      await fetch(api('/api/auth/logout'), { method: 'POST' });
    } catch {
      // 即使登出请求失败也清理本地登录态
    }
    setAuthToken(null);
    setAuthStatus((prev) => ({
      hasAccount: prev?.hasAccount ?? true,
      authenticated: false,
      username: null,
    }));
    resetWorkspaceState();
    setNotice(null);
  }, [resetWorkspaceState]);

  useEffect(() => {
    const onUnauthorized = (): void => {
      setAuthToken(null);
      setAuthStatus((prev) => ({
        hasAccount: prev?.hasAccount ?? true,
        authenticated: false,
        username: null,
      }));
      resetWorkspaceState();
      setNotice('登录已过期，请重新登录');
    };
    window.addEventListener('loom:unauthorized', onUnauthorized);
    return () => window.removeEventListener('loom:unauthorized', onUnauthorized);
  }, [resetWorkspaceState]);

  const createSession = useCallback(async () => {
    if (switchingSession) return;
    setSwitchingSession(true);
    setNotice(null);
    try {
      const res = await fetch(api('/api/sessions'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        state?: StateResponse;
        error?: string;
      };
      if (!res.ok || !data.state) {
        setNotice(data.error ?? '新建会话失败');
        return;
      }
      applySessionState(data.state);
      await refreshSessions();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingSession(false);
    }
  }, [switchingSession, applySessionState, refreshSessions]);

  const switchSession = useCallback(
    async (id: string) => {
      if (id.length === 0 || switchingSession) return;
      setSwitchingSession(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/sessions/switch'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          state?: StateResponse;
          error?: string;
        };
        if (!res.ok || !data.state) {
          setNotice(data.error ?? '切换会话失败');
          return;
        }
        applySessionState(data.state);
        await refreshSessions();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingSession(false);
      }
    },
    [switchingSession, applySessionState, refreshSessions],
  );

  const renameSession = useCallback(
    async (session: SessionSummary) => {
      if (switchingSession) return;
      const next = await promptDialog({
        title: '重命名会话',
        label: '会话标题',
        defaultValue: session.title,
        confirmText: '重命名',
        validate: (value) => (value.trim().length === 0 ? '会话标题不能为空' : null),
      });
      if (next === null) return;
      const title = next.trim();
      if (title.length === 0) {
        setNotice('会话标题不能为空');
        return;
      }
      try {
        const res = await fetch(api('/api/sessions/rename'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: session.id, title }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          session?: SessionSummary;
          error?: string;
        };
        if (!res.ok || !data.session) {
          setNotice(data.error ?? '重命名会话失败');
          return;
        }
        const updated = data.session;
        setSessions((prev) =>
          prev
            .map((item) => (item.id === session.id ? { ...item, ...updated } : item))
            .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
        );
        setInfo((prev) => (prev && prev.sessionId === session.id ? { ...prev, sessionTitle: updated.title } : prev));
        setNotice(null);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [switchingSession],
  );

  const deleteSession = useCallback(
    async (session: SessionSummary) => {
      if (switchingSession) return;
      if (
        !(await confirmDialog({
          title: '删除会话',
          message: `删除会话「${session.title}」及其历史记录？`,
          confirmText: '删除',
          danger: true,
        }))
      ) {
        return;
      }
      setSwitchingSession(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/sessions/delete'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: session.id }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          sessions?: SessionSummary[];
          error?: string;
        };
        if (!res.ok) {
          setNotice(data.error ?? '删除会话失败');
          return;
        }
        if (Array.isArray(data.sessions)) setSessions(data.sessions);
        else await refreshSessions();
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingSession(false);
      }
    },
    [switchingSession, refreshSessions],
  );

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const maxAttempts = isTauri ? 40 : 3;
    const connect = async (attempt: number): Promise<void> => {
      try {
        const statusRes = await fetch(api('/api/auth/status'));
        if (!statusRes.ok) throw new Error(`HTTP ${statusRes.status}`);
        const status = (await statusRes.json()) as {
          hasAccount: boolean;
          authenticated: boolean;
          username: string | null;
        };
        if (cancelled) return;
        setBootError(null);
        if (!status.authenticated) {
          setAuthStatus(status);
          setReady(false);
          return;
        }
        const res = await fetch(api('/api/state'));
        if (res.status === 401) {
          notifyUnauthorized();
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as StateResponse;
        if (cancelled) return;
        setAuthStatus(status);
        maxEventSeqRef.current = maxEventSeq(data.events ?? []);
        setInfo(data);
        setEvents(data.events ?? []);
        setHistoryHasMore(hasOlderEvents(data.events ?? []));
        setBusy(resolveSnapshotBusy(data));
        setReady(true);
        setNotice(null);
        if (data.workspaceRoot) {
          void refreshTree();
          void refreshGit();
          void refreshSessions();
        }
      } catch (err) {
        if (cancelled) return;
        if (attempt < maxAttempts) {
          if (attempt === 0 && isTauri) setNotice('正在启动本地桥接服务…');
          timer = window.setTimeout(() => void connect(attempt + 1), 500);
        } else {
          const reason = err instanceof Error ? err.message : String(err);
          const message = isTauri
            ? `无法连接本地桥接服务: ${reason}（安装版需设置 LOOM_PROJECT_ROOT 指向 Loom 项目目录并安装 Node 依赖）`
            : `无法连接本地桥接服务: ${reason}`;
          setNotice(message);
          setBootError(message);
        }
      }
    };
    void connect(0);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [refreshTree, refreshGit, refreshSessions, bootAttempt]);

  useEffect(() => {
    if (!ready || !info?.workspaceRoot) return;
    const activeSessionId = info.sessionId;
    const seen = new Set<number>();
    for (const item of eventsRef.current) {
      if (typeof item.seq === 'number') seen.add(item.seq);
    }
    seenEventSeqsRef.current = seen;
    const last = eventsRef.current.at(-1);
    const since = last?.seq ?? 0;
    const source = new EventSource(api(`/api/events?sinceSeq=${since}`));
    source.onopen = () => {
      // 重连后以服务端快照校正一次运行态，避免断线期间漏掉 turn.finished。
      void refreshState();
    };
    source.onmessage = (message) => {
      try {
        const ev = JSON.parse(message.data) as LoomEvent;
        if (typeof ev.seq === 'number') {
          if (seenEventSeqsRef.current.has(ev.seq)) return;
          seenEventSeqsRef.current.add(ev.seq);
        }
        if (ev.sessionId && activeSessionId && ev.sessionId !== activeSessionId) {
          if (ev.type === 'turn.finished' || ev.type === 'user.message') void refreshSessions();
          return;
        }
        if (typeof ev.seq === 'number' && ev.seq > maxEventSeqRef.current) {
          maxEventSeqRef.current = ev.seq;
        }
        setEvents((prev) => [...prev, ev]);
        const d = ev.data ?? {};
        if (ev.type === 'session.state') {
          setInfo((prev) =>
            prev
              ? {
                  ...prev,
                  state: String(d.state ?? prev.state),
                  todo: (d.todo as StateResponse['todo']) ?? prev.todo,
                }
              : prev,
          );
        }
        if (ev.type === 'turn.finished') {
          setBusy(false);
          void refreshState();
          void refreshSessions();
        }
        if (ev.type === 'error' && d.code === 'QUOTA_EXCEEDED') {
          setNotice(String(d.message ?? '配额超限，任务已终止'));
        }
        if (ev.type === 'edit.proposed') {
          const file = String(d.file ?? '');
          if (file) {
            setChangedFiles((prev) => ({ ...prev, [file]: true }));
            setPendingReviewFiles((prev) => ({ ...prev, [file]: true }));
            void refreshTree();
            void refreshGit();
            if (filesRef.current[file] !== undefined) {
              void fetchFileText(file).then((text) => {
                if (text !== null) syncFileFromDisk(file, text);
              });
            }
          }
        }
        if (ev.type === 'provider.status') {
          setInfo((prev) =>
            prev
              ? {
                  ...prev,
                  providerStatus: {
                    provider: String(d.provider ?? prev.provider),
                    degraded: d.degraded === true,
                    offline: d.offline === true,
                    message: String(d.message ?? ''),
                  },
                }
              : prev,
          );
        }
        if (ev.type === 'edit.rejected') {
          const file = String(d.file ?? '');
          void refreshTree();
          void refreshGit();
          if (file && filesRef.current[file] !== undefined) {
            void fetchFileText(file).then((text) => {
              if (text !== null) syncFileFromDisk(file, text);
            });
          }
        }
        if (ev.type === 'edit.undone') {
          const restored = Array.isArray(d.restored) ? (d.restored as string[]) : [];
          const skipped = Array.isArray(d.skipped) ? (d.skipped as string[]) : [];
          void refreshTree();
          void refreshGit();
          if (d.mode === 'all' && skipped.length === 0) {
            setChangedFiles({});
            setPendingReviewFiles({});
          } else {
            setChangedFiles((prev) => {
              const next = { ...prev };
              for (const f of restored) delete next[f];
              return next;
            });
            setPendingReviewFiles((prev) => {
              const next = { ...prev };
              for (const f of restored) delete next[f];
              return next;
            });
          }
          for (const file of restored) {
            if (filesRef.current[file] !== undefined) {
              void fetchFileText(file).then((text) => {
                if (text !== null) syncFileFromDisk(file, text);
              });
            }
          }
        }
      } catch {
        // 忽略无法解析的心跳/注释帧。
      }
    };
    return () => source.close();
  }, [ready, info?.workspaceRoot, info?.sessionId, refreshState, refreshTree, refreshGit, refreshSessions, fetchFileText, syncFileFromDisk]);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !autoScrollRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [events.length, busy]);

  const cards = useMemo(() => {
    const cached = cardCacheRef.current;
    if (cached && cached.events === events) return cached.projector.cards;
    if (
      cached &&
      cached.events.length > 0 &&
      events.length >= cached.events.length &&
      events[cached.events.length - 1] === cached.events[cached.events.length - 1]
    ) {
      for (let i = cached.events.length; i < events.length; i++) {
        projectEvent(cached.projector, events[i]!);
      }
      cached.events = events;
      cached.projector.cards = cached.projector.cards.slice();
      return cached.projector.cards;
    }
    const projector = createCardProjector();
    for (const ev of events) projectEvent(projector, ev);
    cardCacheRef.current = { events, projector };
    return projector.cards;
  }, [events]);
  const chatCards = useMemo(() => cards.filter(isVisibleChatCard), [cards]);
  const chatEntries = useMemo(() => buildChatEntries(chatCards), [chatCards]);
  const outputDigest = useMemo(() => buildOutputDigest(chatCards), [chatCards]);
  const treeFilePaths = useMemo(() => {
    const out: string[] = [];
    const walk = (nodes: TreeNode[]): void => {
      for (const node of nodes) {
        if (node.kind === 'file') out.push(node.path);
        else if (node.children) walk(node.children);
      }
    };
    walk(tree);
    return out;
  }, [tree]);
  const filePaths = useMemo(
    () => (workspaceFiles.length > 0 ? workspaceFiles : treeFilePaths.slice(0, 2000)),
    [workspaceFiles, treeFilePaths],
  );
  const displayState =
    info?.state && info.state !== 'idle'
      ? info.state
      : busy
        ? 'thinking'
        : info?.state ?? 'idle';
  const stateKey = `state.${displayState}`;
  const translatedState = tr(stateKey);
  const displayStateText = translatedState === stateKey ? stateLabel(displayState) : translatedState;
  // 发送后立即弹出思考占位：在模型首 token 或工具结果返回前就显示“正在思考”，首个思考片段到达后由真实思考卡接管。
  const lastVisibleCard = chatCards[chatCards.length - 1];
  const pendingThinking =
    busy &&
    displayState !== 'awaiting_approval' &&
    displayState !== 'awaiting_user' &&
    (!lastVisibleCard ||
      (lastVisibleCard.kind !== 'thinking' &&
        lastVisibleCard.kind !== 'assistant' &&
        lastVisibleCard.kind !== 'approval' &&
        lastVisibleCard.kind !== 'question' &&
        !(lastVisibleCard.kind === 'tool' && lastVisibleCard.ok === undefined)));
  const canSend = prompt.trim().length > 0;
  const selectedAgent =
    agents.find((agent) => agent.id === selectedAgentId) ?? agents[0] ?? DEFAULT_AGENTS[0]!;
  const inlineEdit = useMemo(() => {
    let found: { callId: string; file: string; hunks: DiffHunk[] } | null = null;
    for (const ev of events) {
      const d = ev.data ?? {};
      if (ev.type === 'edit.proposed' && typeof d.file === 'string' && d.file === activeFile) {
        found = {
          callId: String(d.callId ?? ''),
          file: d.file,
          hunks: Array.isArray(d.hunks) ? (d.hunks as DiffHunk[]) : [],
        };
      } else if (ev.type === 'edit.undone') {
        const restored = Array.isArray(d.restored) ? (d.restored as string[]) : [];
        if (activeFile && (d.mode === 'all' || restored.includes(activeFile))) found = null;
      } else if (ev.type === 'edit.rejected' && d.file === activeFile) {
        found = null;
      }
    }
    return found;
  }, [events, activeFile]);

  const budget = useMemo(() => {
    const empty: { used: number; limit: number; breakdown: Record<string, number> } = {
      used: 0,
      limit: 0,
      breakdown: {},
    };
    const extractBreakdown = (raw: unknown): Record<string, number> => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out: Record<string, number> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      }
      return out;
    };
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type === 'budget.update') {
        return {
          used: Number(ev.data.used ?? 0),
          limit: Number(ev.data.limit ?? 0),
          breakdown: extractBreakdown(ev.data.breakdown),
        };
      }
      if (ev.type === 'session.state' && ev.data.budget && typeof ev.data.budget === 'object') {
        const b = ev.data.budget as { used?: number; limit?: number; breakdown?: unknown };
        if (typeof b.limit === 'number' && b.limit > 0) {
          return {
            used: Number(b.used ?? 0),
            limit: b.limit,
            breakdown: extractBreakdown(b.breakdown),
          };
        }
      }
    }
    return empty;
  }, [events]);

  const usageStats = useMemo(() => {
    let inputTokens = 0;
    let outputTokens = 0;
    let turns = 0;
    let toolCalls = 0;
    const groupMap = new Map<string, { label: string; inputTokens: number; outputTokens: number }>();
    let currentLabel = '默认';
    for (const ev of events) {
      if (ev.type === 'user.message') {
        const agent = String((ev.data as { agentName?: unknown }).agentName ?? '').trim();
        const model = String((ev.data as { model?: unknown }).model ?? '').trim();
        currentLabel = [agent, model].filter(Boolean).join(' · ') || '默认';
      } else if (ev.type === 'turn.finished') {
        const usage = ev.data?.usage as { inputTokens?: unknown; outputTokens?: unknown } | undefined;
        if (usage) {
          const input = Number(usage.inputTokens ?? 0) || 0;
          const output = Number(usage.outputTokens ?? 0) || 0;
          inputTokens += input;
          outputTokens += output;
          const existing = groupMap.get(currentLabel) ?? {
            label: currentLabel,
            inputTokens: 0,
            outputTokens: 0,
          };
          existing.inputTokens += input;
          existing.outputTokens += output;
          groupMap.set(currentLabel, existing);
        }
        turns += 1;
      } else if (ev.type === 'tool.call') {
        toolCalls += 1;
      }
    }
    const cost =
      (inputTokens / 1_000_000) * pricing.inputPerMillion +
      (outputTokens / 1_000_000) * pricing.outputPerMillion;
    const hasPricing = pricing.inputPerMillion > 0 || pricing.outputPerMillion > 0;
    const groups = [...groupMap.values()].map((group) => ({
      ...group,
      totalTokens: group.inputTokens + group.outputTokens,
      cost:
        (group.inputTokens / 1_000_000) * pricing.inputPerMillion +
        (group.outputTokens / 1_000_000) * pricing.outputPerMillion,
    }));
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      turns,
      toolCalls,
      cost,
      hasPricing,
      groups,
    };
  }, [events, pricing]);
  const quotaTokenPct =
    quota.maxTokens > 0 ? Math.min(999, Math.round((usageStats.totalTokens / quota.maxTokens) * 100)) : null;
  const draftTokens = useMemo(() => estimateDraftTokens(prompt), [prompt]);
  const visibleQueue = useMemo(
    () => queue.filter((item) => item.sessionId === info?.sessionId),
    [queue, info?.sessionId],
  );
  const composerInsights = useMemo(() => {
    const chips: Array<{ key: string; label: string; tone: 'ok' | 'warn' | 'info' }> = [];
    const skillSet = new Set(skills.map((skill) => skill.name));
    const mcpMap = new Map(mcpServers.map((server) => [server.name, server]));
    const fileSet = filePaths.length > 0 ? new Set(filePaths) : null;
    for (const block of composerBlocks) {
      if (block.kind === 'skill') {
        const exists = skillSet.has(block.value);
        chips.push({
          key: `sk:${block.value}`,
          tone: exists ? 'ok' : 'warn',
          label: exists ? `Skill · ${block.value}（已找到）` : `Skill · ${block.value}（未找到）`,
        });
      } else if (block.kind === 'mcp') {
        const server = mcpMap.get(block.value);
        if (!server) {
          chips.push({ key: `mcp:${block.value}`, tone: 'warn', label: `MCP · ${block.value}（未配置）` });
        } else if (server.connected === true) {
          chips.push({
            key: `mcp:${block.value}`,
            tone: 'ok',
            label: `MCP · ${block.value}（已连接 · ${server.tools ?? 0} 个工具）`,
          });
        } else if (server.error) {
          chips.push({
            key: `mcp:${block.value}`,
            tone: 'warn',
            label: `MCP · ${block.value}（连接失败：${server.error.slice(0, 24)}）`,
          });
        } else {
          chips.push({
            key: `mcp:${block.value}`,
            tone: 'info',
            label: `MCP · ${block.value}（尚未连接，发送时自动连接）`,
          });
        }
      } else if (block.kind === 'file') {
        const exists = fileSet === null || fileSet.has(block.value);
        chips.push({
          key: `file:${block.value}`,
          tone: exists ? 'ok' : 'warn',
          label: exists ? `@${block.value}` : `@${block.value}（文件不存在）`,
        });
      } else if (block.kind === 'image') {
        chips.push({
          key: `img:${block.value}`,
          tone: info?.vision === false ? 'warn' : 'ok',
          label: info?.vision === false ? '图片（当前模型不支持视觉，仅记录不发送）' : '图片（将随消息发送）',
        });
      } else if (block.kind === 'attachment') {
        chips.push({
          key: `att:${block.value}`,
          tone: 'ok',
          label: `${block.label ?? '文本附件'}（发送时注入正文）`,
        });
      }
    }
    if (fileSet) {
      const unresolved: string[] = [];
      const refRegex = /(^|\s)@([^\s@#，。；：！？,;]+)/g;
      for (const match of prompt.matchAll(refRegex)) {
        const value = (match[2] ?? '').replace(/[),.;!?，。；：！？、]+$/u, '');
        if (!value || value === 'workspace' || value === 'git:staged' || value === 'git:unstaged') continue;
        if (fileSet.has(value) || filePaths.some((file) => file.startsWith(`${value}/`))) continue;
        if (!unresolved.includes(value)) unresolved.push(value);
      }
      for (const value of unresolved.slice(0, 3)) {
        chips.push({ key: `ref:${value}`, tone: 'warn', label: `@${value} 引用未找到` });
      }
    }
    const symbolSet = new Set(workspaceSymbols.map((symbol) => symbol.name));
    if (symbolSet.size > 0) {
      const missing: string[] = [];
      const symbolRegex = /(^|\s)#([A-Za-z_][A-Za-z0-9_]*)/g;
      for (const match of prompt.matchAll(symbolRegex)) {
        const name = match[2] ?? '';
        if (!name || symbolSet.has(name) || missing.includes(name)) continue;
        missing.push(name);
      }
      for (const name of missing.slice(0, 2)) {
        chips.push({ key: `sym:${name}`, tone: 'warn', label: `#${name} 符号未找到` });
      }
    }
    return chips;
  }, [composerBlocks, prompt, skills, mcpServers, filePaths, workspaceSymbols, info?.vision]);

  const problems = useMemo(() => {
    const callTools = new Map<string, { tool: string; input: Record<string, unknown> }>();
    for (const ev of events) {
      if (ev.type !== 'tool.call') continue;
      const callId = String(ev.data.callId ?? '');
      if (!callId) continue;
      const input =
        ev.data.input && typeof ev.data.input === 'object' && !Array.isArray(ev.data.input)
          ? (ev.data.input as Record<string, unknown>)
          : {};
      callTools.set(callId, { tool: String(ev.data.tool ?? ''), input });
    }
    const list: Array<{ key: string; title: string; detail: string; file?: string; line?: number }> = [];
    events.forEach((ev, index) => {
      const d = ev.data ?? {};
      if (ev.type === 'error') {
        list.push({ key: `err-${index}`, title: String(d.code ?? 'ERROR'), detail: String(d.message ?? '') });
      } else if (ev.type === 'tool.result' && d.ok === false) {
        const call = callTools.get(String(d.callId ?? ''));
        const input = call?.input ?? {};
        const file =
          typeof input.path === 'string'
            ? input.path
            : typeof input.file === 'string'
              ? input.file
              : undefined;
        const rawLine = typeof input.line === 'number' ? input.line : undefined;
        list.push({
          key: `tool-${index}`,
          title: `工具执行失败${call?.tool ? ` · ${call.tool}` : ''}`,
          detail: String(d.summary ?? ''),
          ...(file ? { file } : {}),
          ...(rawLine && rawLine > 0 ? { line: rawLine } : {}),
        });
      }
    });
    return list;
  }, [events]);

  const handleComposerChange = useCallback((text: string, payload: ComposerPayload) => {
    setPrompt(text);
    setComposerBlocks(payload.blocks);
  }, []);

  const recordRecentFiles = useCallback(
    (files: string[]) => {
      if (files.length === 0) return;
      const root = info?.workspaceRoot;
      setRecentFiles((prev) => {
        const next = [...files, ...prev.filter((item) => !files.includes(item))].slice(0, 20);
        saveRecentFiles(root, next);
        return next;
      });
    },
    [info?.workspaceRoot],
  );

  const submitTaskPayload = useCallback(
    async (
      rawText: string,
      payload: ComposerPayload | null,
      agentId: string,
    ): Promise<boolean> => {
      const text = rawText.trim();
      if (text.length === 0) return true;
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/task'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt: text,
            agentId,
            ...(payload ? { blocks: payload.blocks, segments: payload.segments } : {}),
          }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          setBusy(false);
          setNotice(data.error ?? '请求失败');
          return false;
        }
        const files = (payload?.blocks ?? [])
          .filter((block) => block.kind === 'file')
          .map((block) => block.value);
        if (files.length > 0) recordRecentFiles(files);
        return true;
      } catch (err) {
        setBusy(false);
        setNotice(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        void refreshState();
        void refreshTree();
        void refreshSessions();
      }
    },
    [recordRecentFiles, refreshState, refreshTree, refreshSessions],
  );

  const editAndResendMessage = useCallback(
    async (seq: number, currentText: string) => {
      if (busy || switchingSession) {
        setNotice('任务运行中，请等待完成后再编辑重发');
        return;
      }
      const next = await promptDialog({
        title: '编辑并重发用户消息',
        label: '用户消息内容（将截断该消息之后的对话并重新执行）',
        defaultValue: currentText,
        confirmText: '保存并重发',
        validate: (value) => (value.trim().length === 0 ? '内容不能为空' : null),
      });
      if (next === null) return;
      const text = next.trim();
      if (text.length === 0) return;
      setBusy(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/sessions/edit'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ seq, text }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          setBusy(false);
          setNotice(data.error ?? '编辑重发失败');
          return;
        }
        await reloadSessionState();
        void refreshSessions();
      } catch (err) {
        setBusy(false);
        setNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [busy, switchingSession, reloadSessionState, refreshSessions],
  );

  const regenerateLastReply = useCallback(async () => {
    if (busy || switchingSession) {
      setNotice('任务运行中，请等待完成后再重新生成');
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(api('/api/sessions/regenerate'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setBusy(false);
        setNotice(data.error ?? '重新生成失败');
        return;
      }
      await reloadSessionState();
      void refreshSessions();
    } catch (err) {
      setBusy(false);
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }, [busy, switchingSession, reloadSessionState, refreshSessions]);

  const retryFailedTurn = useCallback(async () => {
    if (busy || switchingSession) {
      setNotice('任务运行中，请等待完成后再重试');
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch(api('/api/sessions/retry'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setBusy(false);
        setNotice(data.error ?? '重试失败');
        return;
      }
      await reloadSessionState();
      void refreshSessions();
    } catch (err) {
      setBusy(false);
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }, [busy, switchingSession, reloadSessionState, refreshSessions]);

  const forkCurrentSession = useCallback(
    async (fromSeq?: number) => {
      if (switchingSession) return;
      if (busy) {
        setNotice('任务运行中，请等待完成后再分支会话');
        return;
      }
      setSwitchingSession(true);
      setNotice(null);
      try {
        const res = await fetch(api('/api/sessions/fork'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(fromSeq !== undefined ? { fromSeq } : {}),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          session?: SessionSummary;
          state?: StateResponse;
          error?: string;
        };
        if (!res.ok || !data.state) {
          setNotice(data.error ?? '分支会话失败');
          return;
        }
        setInfo(data.state);
        setBusy(resolveSnapshotBusy(data.state));
        resetSessionEvents(data.state.events ?? []);
        void refreshSessions();
        if (data.session) setNotice(`已创建分支会话：${data.session.title}`);
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
      } finally {
        setSwitchingSession(false);
      }
    },
    [busy, switchingSession, resetSessionEvents, refreshSessions],
  );

  const attachImageFile = useCallback(
    async (
      file: File,
    ): Promise<{ id: string; label: string; kind: 'image' | 'attachment' } | null> => {
      const isImage = file.type.startsWith('image/');
      const allowedImage = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type);
      const allowedExt = /\.(txt|md|json|log|csv|ts|tsx|js|jsx|mjs|cjs|py|css|html|xml|yaml|yml|toml|sh|ps1)$/i;
      const fileName = file.name || (isImage ? 'screenshot.png' : 'attachment.txt');
      if (isImage && !allowedImage) {
        setNotice('仅支持 PNG / JPEG / WebP / GIF 图片');
        return null;
      }
      if (!isImage && !allowedExt.test(fileName)) {
        setNotice('仅支持图片或文本文件附件（txt / md / json / log / 源码等）');
        return null;
      }
      const limit = isImage ? 8 * 1024 * 1024 : 1024 * 1024;
      if (file.size > limit) {
        setNotice(isImage ? '图片过大（最多 8MB）' : '文本附件过大（最多 1MB）');
        return null;
      }
      setNotice(null);
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(new Error('读取附件失败'));
          reader.readAsDataURL(file);
        });
        const res = await fetch(api('/api/attachments'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dataUrl, name: fileName }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          attachment?: { id?: string; name?: string; kind?: string };
          error?: string;
        };
        if (!res.ok || !data.attachment?.id) {
          setNotice(data.error ?? '上传附件失败');
          return null;
        }
        const kind: 'image' | 'attachment' = data.attachment.kind === 'file' ? 'attachment' : 'image';
        const name = data.attachment.name || fileName || (isImage ? '截图' : '附件');
        if (kind === 'image' && info && info.vision === false) {
          setNotice('当前模型不支持图像输入：图片会记录在消息中，但不会发送给模型');
        }
        return {
          id: data.attachment.id,
          label: kind === 'image' ? `图片 · ${name}` : `附件 · ${name}`,
          kind,
        };
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [info],
  );

  const attachImageAndInsert = useCallback(
    async (file: File) => {
      const uploaded = await attachImageFile(file);
      if (!uploaded) return;
      composerRef.current?.insertBlock(
        uploaded.kind === 'attachment' ? 'attachment' : 'image',
        uploaded.id,
        uploaded.label,
      );
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [attachImageFile],
  );

  const send = useCallback(async () => {
    const payload = composerRef.current?.getPayload() ?? null;
    const rawText = payload ? payload.text : prompt;
    const text = rawText.trim();
    if (text.length === 0) return;
    const isPlainCommand =
      payload !== null &&
      payload.blocks.length === 0 &&
      payload.segments.every((segment) => segment.type === 'text');
    const commandMatch = isPlainCommand ? /^\/(clear|compact|retry)$/i.exec(text) : null;
    if (commandMatch) {
      const command = commandMatch[1]!.toLowerCase();
      setPrompt('');
      setComposerBlocks([]);
      composerRef.current?.clear();
      setNotice(null);
      if (command === 'clear') {
        await createSession();
        return;
      }
      if (busy || switchingSession) {
        setNotice('任务运行中，请等待完成后再执行该命令');
        return;
      }
      if (command === 'compact') {
        try {
          const res = await fetch(api('/api/compact'), { method: 'POST' });
          const data = (await res.json().catch(() => ({}))) as { compacted?: boolean; error?: string };
          if (!res.ok) {
            setNotice(data.error ?? '压缩上下文失败');
            return;
          }
          setNotice(data.compacted ? '上下文已压缩为结构化摘要' : '当前没有更早的历史可压缩');
          void refreshState();
        } catch (err) {
          setNotice(err instanceof Error ? err.message : String(err));
        }
        return;
      }
      const lastUser = [...eventsRef.current]
        .reverse()
        .find((event) => event.type === 'user.message' && typeof event.data?.text === 'string');
      const lastText = lastUser ? String(lastUser.data.text ?? '') : '';
      if (lastText.trim().length === 0) {
        setNotice('没有可重新发送的用户消息');
        return;
      }
      const ok = await submitTaskPayload(lastText, null, selectedAgentId);
      if (!ok) setNotice('重新发送失败');
      return;
    }
    const originalPrompt = prompt;
    const restoreInput = (): void => {
      composerRef.current?.setText(originalPrompt);
      setPrompt(originalPrompt);
      requestAnimationFrame(() => composerRef.current?.focus());
    };
    if (busy) {
      const sid = info?.sessionId ?? '';
      if (!sid) return;
      if (queue.filter((item) => item.sessionId === sid).length >= 10) {
        setNotice('待发送队列已满（最多 10 条）');
        return;
      }
      const queued = {
        id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        sessionId: sid,
        text,
        payload,
        agentId: selectedAgentId,
      };
      setQueue((prev) => [...prev, queued]);
      setPrompt('');
      setComposerBlocks([]);
      composerRef.current?.clear();
      setNotice('已加入待发送队列，将在当前任务完成后自动发送');
      return;
    }
    setPrompt('');
    setComposerBlocks([]);
    composerRef.current?.clear();
    setNotice(null);
    const ok = await submitTaskPayload(text, payload, selectedAgentId);
    if (!ok) restoreInput();
  }, [
    prompt,
    busy,
    info?.sessionId,
    queue,
    tr,
    selectedAgentId,
    createSession,
    switchingSession,
    submitTaskPayload,
  ]);

  const removeQueued = useCallback((id: string) => {
    setQueue((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    if (!ready || !info?.sessionId || busy || switchingSession) return;
    if (queueFlushingRef.current) return;
    const sid = info.sessionId;
    const next = queue.find((item) => item.sessionId === sid);
    if (!next) return;
    queueFlushingRef.current = true;
    setQueue((prev) => prev.filter((item) => item.id !== next.id));
    void (async () => {
      try {
        const ok = await submitTaskPayload(next.text, next.payload, next.agentId);
        if (!ok) setNotice('队列消息发送失败，请检查设置或网络后重试');
      } finally {
        queueFlushingRef.current = false;
      }
    })();
  }, [ready, info?.sessionId, busy, switchingSession, queue, submitTaskPayload]);

  const post = useCallback(async (url: string, body?: unknown): Promise<unknown> => {
    try {
      const res = await fetch(api(url), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setNotice(data.error ?? '请求失败');
        return null;
      }
      return data;
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, []);

  const answerApproval = useCallback(
    async (callId: string, approved: boolean, remember: boolean) => {
      setAnswered((prev) => ({ ...prev, [callId]: true }));
      await post('/api/approval', { callId, approved, remember });
    },
    [post],
  );

  const keepHunk = useCallback((callId: string, file: string, index: number) => {
    setHunkStates((prev) => ({ ...prev, [hunkStateKey(callId, file, index)]: 'accepted' }));
  }, []);

  const acceptAllChanges = useCallback(() => {
    const editKeys = cards.filter((card) => card.kind === 'edit').map((card) => card.key);
    if (editKeys.length > 0) {
      setAcceptedEdits((prev) => {
        const next = { ...prev };
        for (const editKey of editKeys) next[editKey] = true;
        return next;
      });
    }
    setPendingReviewFiles({});
  }, [cards]);

  const rejectHunk = useCallback(
    async (callId: string, file: string, index: number, hunk: DiffHunk) => {
      const result = await post('/api/edit/reject', { path: file, hunk });
      if (result === null) return;
      setHunkStates((prev) => ({ ...prev, [hunkStateKey(callId, file, index)]: 'rejected' }));
    },
    [post],
  );

  const retryProvider = useCallback(async () => {
    const data = await post('/api/provider/retry');
    if (data && typeof data === 'object') {
      const status = (data as { providerStatus?: StateResponse['providerStatus'] }).providerStatus;
      if (status) setInfo((prev) => (prev ? { ...prev, providerStatus: status } : prev));
    }
    await refreshState();
  }, [post, refreshState]);

  const answerQuestion = useCallback(
    async (callId: string, answer: string) => {
      setQuestionAnswers((prev) => ({ ...prev, [callId]: answer }));
      await post('/api/question', { callId, answer });
    },
    [post],
  );


  const undo = useCallback(
    async (all: boolean) => {
      await post(all ? '/api/undo-all' : '/api/undo');
    },
    [post],
  );

  const resume = useCallback(async () => {
    setBusy(true);
    const data = await post('/api/resume');
    if (data === null) {
      setBusy(false);
      void refreshState();
      return;
    }
    void refreshState();
    void refreshTree();
  }, [post, refreshState, refreshTree]);

  const stop = useCallback(async () => {
    await post('/api/stop');
    // 兜底同步：若任务已结束但前端仍停留在运行态，直接以服务端状态校正。
    void refreshState();
  }, [post, refreshState]);

  const runSearch = useCallback(async (override?: string) => {
    const q = (override ?? searchQuery).trim();
    if (q.length === 0) return;
    setSearching(true);
    setNotice(null);
    try {
      const res = await fetch(api(`/api/search?q=${encodeURIComponent(q)}&limit=10`));
      const data = (await res.json()) as {
        results?: SearchResult[];
        search?: StateResponse['search'];
        error?: string;
      };
      if (!res.ok) {
        setNotice(data.error ?? '检索失败');
        return;
      }
      setSearchResults(data.results ?? []);
      if (data.search) setInfo((prev) => (prev ? { ...prev, search: data.search! } : prev));
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }, [searchQuery]);

  const openFile = useCallback(
    async (rel: string, line?: number, review = false) => {
      if (rel.length === 0) return;
      let text = filesRef.current[rel];
      if (text === undefined) {
        const fetched = await fetchFileText(rel);
        if (fetched === null) return;
        text = fetched;
        setFiles((prev) => ({ ...prev, [rel]: fetched }));
      }
      setOpenTabs((prev) => (prev.includes(rel) ? prev : [...prev, rel]));
      gitDiffReqRef.current += 1;
      setGitDiff(null);
      setActiveFile(rel);
      setActiveLine(line ?? null);
      recordRecentFiles([rel]);
      // 编辑器始终处于可编辑状态：打开文件即准备草稿与撤销历史。
      setShowInlineDiff(review);
      if (draftsRef.current[rel] === undefined) {
        const nextDrafts = { ...draftsRef.current, [rel]: text };
        draftsRef.current = nextDrafts;
        setDrafts(nextDrafts);
      }
      if (!editHistoryRef.current[rel]) {
        editHistoryRef.current[rel] = {
          stack: [draftsRef.current[rel] ?? text],
          index: 0,
          lastPushAt: 0,
        };
      }
    },
    [fetchFileText, recordRecentFiles],
  );

  const clearDraft = useCallback((rel: string) => {
    delete editHistoryRef.current[rel];
    if (draftsRef.current[rel] === undefined) return;
    const next = { ...draftsRef.current };
    delete next[rel];
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const closeTab = useCallback(async (rel: string) => {
    const draft = draftsRef.current[rel];
    const dirty = draft !== undefined && draft !== filesRef.current[rel];
    if (
      dirty &&
      !(await confirmDialog({
        title: '放弃未保存修改',
        message: `放弃对 ${rel} 的未保存修改？`,
        confirmText: '放弃修改',
        danger: true,
      }))
    ) {
      return;
    }
    clearDraft(rel);
    setOpenTabs((prev) => {
      const idx = prev.indexOf(rel);
      const next = prev.filter((p) => p !== rel);
      if (activeFileRef.current === rel) {
        const nextActive = next[Math.min(idx, next.length - 1)] ?? null;
        setActiveFile(nextActive);
        setActiveLine(null);
      }
      return next;
    });
  }, [clearDraft]);

  const cancelEdit = useCallback(async (rel: string) => {
    const draft = draftsRef.current[rel];
    const dirty = draft !== undefined && draft !== filesRef.current[rel];
    if (
      dirty &&
      !(await confirmDialog({
        title: '放弃未保存修改',
        message: `放弃对 ${rel} 的未保存修改？`,
        confirmText: '放弃修改',
        danger: true,
      }))
    ) {
      return;
    }
    clearDraft(rel);
    const original = filesRef.current[rel];
    if (original !== undefined) {
      editHistoryRef.current[rel] = { stack: [original], index: 0, lastPushAt: 0 };
    }
  }, [clearDraft]);

  const updateDraft = useCallback((rel: string, value: string) => {
    const next = { ...draftsRef.current, [rel]: value };
    draftsRef.current = next;
    setDrafts(next);
    const history =
      editHistoryRef.current[rel] ??
      { stack: [filesRef.current[rel] ?? ''], index: 0, lastPushAt: 0 };
    const current = history.stack[history.index];
    if (current === value) return;
    const now = Date.now();
    const stack = history.stack.slice(0, history.index + 1);
    if (stack.length > 1 && now - history.lastPushAt < 600) {
      stack[stack.length - 1] = value;
    } else {
      stack.push(value);
    }
    if (stack.length > 200) stack.shift();
    editHistoryRef.current[rel] = { stack, index: stack.length - 1, lastPushAt: now };
  }, []);

  const applyDraftHistory = useCallback((rel: string, direction: -1 | 1) => {
    const history = editHistoryRef.current[rel];
    if (!history) return;
    const nextIndex = history.index + direction;
    if (nextIndex < 0 || nextIndex >= history.stack.length) return;
    history.index = nextIndex;
    history.lastPushAt = 0;
    const value = history.stack[nextIndex] ?? '';
    const next = { ...draftsRef.current, [rel]: value };
    draftsRef.current = next;
    setDrafts(next);
  }, []);

  const undoDraft = useCallback(() => {
    if (activeFile) applyDraftHistory(activeFile, -1);
  }, [activeFile, applyDraftHistory]);

  const redoDraft = useCallback(() => {
    if (activeFile) applyDraftHistory(activeFile, 1);
  }, [activeFile, applyDraftHistory]);

  const saveFile = useCallback(async (rel: string) => {
    const text = draftsRef.current[rel];
    if (text === undefined || saving) return;
    const normalized = text.replace(/\r\n/g, '\n');
    if (filesRef.current[rel] === normalized) {
      clearDraft(rel);
      editHistoryRef.current[rel] = { stack: [normalized], index: 0, lastPushAt: 0 };
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const res = await fetch(api('/api/save'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: rel, text }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setNotice(data.error ?? '保存失败');
        return;
      }
      setFiles((prev) => ({ ...prev, [rel]: normalized }));
      // 保存期间若又产生编辑，保留草稿并停留在编辑态，避免丢失新输入。
      const latest = draftsRef.current[rel];
      if (latest === undefined || latest.replace(/\r\n/g, '\n') === normalized) {
        clearDraft(rel);
        editHistoryRef.current[rel] = { stack: [normalized], index: 0, lastPushAt: 0 };
      }
      void refreshTree();
      void refreshGit();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [saving, refreshTree, refreshGit, clearDraft]);

  useEffect(() => {
    if (!activeFile) return;
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (el) {
        const targetTop = activeLine !== null ? Math.max(0, (activeLine - 1) * 21) : 0;
        el.scrollTop = targetTop;
        if (editHighlightRef.current) editHighlightRef.current.scrollTop = targetTop;
        el.focus();
      }
      if (gutterRef.current) gutterRef.current.scrollTop = editorRef.current?.scrollTop ?? 0;
    });
  }, [activeFile, activeLine]);

  const onEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (!activeFile) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!saving) void saveFile(activeFile);
        return;
      }
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        if (event.shiftKey) redoDraft();
        else undoDraft();
        return;
      }
      if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        redoDraft();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const el = event.currentTarget;
        const start = el.selectionStart;
        const end = el.selectionEnd;
        const next = `${el.value.slice(0, start)}  ${el.value.slice(end)}`;
        updateDraft(activeFile, next);
        requestAnimationFrame(() => {
          el.selectionStart = start + 2;
          el.selectionEnd = start + 2;
        });
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        void cancelEdit(activeFile);
      }
    },
    [activeFile, saving, saveFile, updateDraft, cancelEdit, undoDraft, redoDraft],
  );

  const toggleDir = useCallback((path: string) => {
    setExpandedDirs((prev) => ({ ...prev, [path]: !prev[path] }));
  }, []);

  const focusSearch = useCallback(() => {
    setSidebarOpen(true);
    setSidebarTab('search');
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);

  const selectSidebar = useCallback((tab: SidebarTab) => {
    if (sidebarOpen && sidebarTab === tab) {
      setSidebarOpen(false);
      return;
    }
    setSidebarOpen(true);
    setSidebarTab(tab);
    if (tab === 'search') requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [sidebarOpen, sidebarTab]);

  const beginPanelResize = useCallback(
    (side: 'sidebar' | 'agent', event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      resizeStateRef.current = {
        side,
        startX: event.clientX,
        startWidth: side === 'sidebar' ? sidebarWidth : agentWidth,
      };
      setResizingPanel(side);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      const onMove = (moveEvent: globalThis.PointerEvent) => {
        const state = resizeStateRef.current;
        if (!state) return;
        const dx = moveEvent.clientX - state.startX;
        const resizers =
          (sidebarOpen ? PANEL_RESIZER_WIDTH : 0) + (agentOpen ? PANEL_RESIZER_WIDTH : 0);
        const available = Math.max(
          280,
          window.innerWidth - PANEL_ACTIVITY_WIDTH - resizers - PANEL_MAIN_MIN_WIDTH,
        );
        if (state.side === 'sidebar') {
          const other = agentOpen ? agentWidth : 0;
          const max = Math.min(SIDEBAR_MAX_WIDTH, Math.max(160, available - other));
          const min = Math.min(SIDEBAR_MIN_WIDTH, max);
          setSidebarWidth(Math.min(max, Math.max(min, state.startWidth + dx)));
        } else {
          const other = sidebarOpen ? sidebarWidth : 0;
          const max = Math.min(AGENT_MAX_WIDTH, Math.max(280, available - other));
          const min = Math.min(AGENT_MIN_WIDTH, max);
          setAgentWidth(Math.min(max, Math.max(min, state.startWidth - dx)));
        }
      };
      const onUp = () => {
        resizeStateRef.current = null;
        setResizingPanel(null);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [agentOpen, agentWidth, sidebarOpen, sidebarWidth],
  );

  const changedList = Object.keys(changedFiles);
  const activeSessionId = info?.sessionId ?? null;
  const gitCount = gitStatus?.files.length ?? 0;
  const gitStagedFiles = (gitStatus?.files ?? []).filter((file) => file.staged);
  const gitUnstagedFiles = (gitStatus?.files ?? []).filter((file) => file.unstaged);
  const gitDiffRows = useMemo(
    () => (gitDiff?.data ? parseDiffRows(gitDiff.data.diff) : []),
    [gitDiff],
  );
  const workspaceName =
    info?.workspaceName ??
    (info?.workspaceRoot ? info.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() : 'loom');
  const isEditing = activeFile !== null;
  const draftValue = activeFile ? (drafts[activeFile] ?? files[activeFile] ?? '') : '';
  const activeDirty =
    activeFile !== null && drafts[activeFile] !== undefined && drafts[activeFile] !== files[activeFile];
  const draftLineCount = isEditing ? draftValue.split('\n').length : 0;
  const draftLanguage = activeFile ? languageForPath(activeFile) : undefined;
  const draftHighlighted = useMemo(
    () => (isEditing ? highlightCodeLines(draftValue, draftLanguage) : []),
    [isEditing, draftValue, draftLanguage],
  );
  const activeHistory = activeFile ? editHistoryRef.current[activeFile] : undefined;
  const canUndoDraft = isEditing && (activeHistory?.index ?? 0) > 0;
  const canRedoDraft =
    isEditing && activeHistory !== undefined && activeHistory.index < activeHistory.stack.length - 1;
  const changeRecords = useMemo<FileChangeRecord[]>(() => {
    const agentRecords = collectAgentChangeRecords(events, hunkStates);
    // 当前文件未保存草稿差异优先，并替换同文件的 Agent 记录避免重复。
    if (activeFile) {
      const saved = files[activeFile];
      const draft = drafts[activeFile];
      if (saved !== undefined && draft !== undefined && saved !== draft) {
        const draftRecords = buildDraftChangeRecords(saved, draft).map<FileChangeRecord>((record) => ({
          ...record,
          id: `${activeFile}-${record.id}`,
          file: activeFile,
        }));
        if (draftRecords.length > 0) {
          return [...draftRecords, ...agentRecords.filter((record) => record.file !== activeFile)];
        }
      }
    }
    return agentRecords;
  }, [events, hunkStates, activeFile, files, drafts]);

  const agentHunksByFile = useMemo(() => {
    const map = new Map<string, Array<{ callId: string; file: string; index: number; hunk: DiffHunk }>>();
    for (const ev of events) {
      if (ev.type !== 'edit.proposed') continue;
      const data = ev.data ?? {};
      const file = typeof data.file === 'string' ? data.file : '';
      if (!file) continue;
      const callId = String(data.callId ?? '');
      const hunks = Array.isArray(data.hunks) ? (data.hunks as DiffHunk[]) : [];
      hunks.forEach((hunk, index) => {
        if (hunkStates[hunkStateKey(callId, file, index)] === 'rejected') return;
        const list = map.get(file) ?? [];
        list.push({ callId, file, index, hunk });
        map.set(file, list);
      });
    }
    return map;
  }, [events, hunkStates]);

  const jumpToEditorLine = useCallback(
    (line: number, fileArg?: string) => {
      const file = fileArg ?? activeFile;
      if (!file) return;
      setShowInlineDiff(false);
      const run = (): void => {
        const el = editorRef.current;
        if (!el) return;
        const value = draftsRef.current[file] ?? filesRef.current[file] ?? '';
        const lines = value.split('\n');
        const target = Math.max(1, Math.min(lines.length, line));
        let offset = 0;
        for (let i = 0; i < target - 1; i++) offset += (lines[i]?.length ?? 0) + 1;
        const lineText = lines[target - 1] ?? '';
        el.focus();
        el.setSelectionRange(offset, offset + lineText.length);
        const top = Math.max(0, (target - 1) * 21 - 63);
        el.scrollTop = top;
        if (editHighlightRef.current) editHighlightRef.current.scrollTop = top;
        if (gutterRef.current) gutterRef.current.scrollTop = top;
      };
      requestAnimationFrame(() => requestAnimationFrame(run));
    },
    [activeFile],
  );

  const jumpToChangeRecord = useCallback(
    (record: { file: string; line: number }) => {
      if (record.file === activeFile) {
        jumpToEditorLine(record.line, record.file);
        return;
      }
      void openFile(record.file, record.line).then(() => {
        jumpToEditorLine(record.line, record.file);
      });
    },
    [activeFile, jumpToEditorLine, openFile],
  );

  const changeRows = useMemo<ChangeFileRow[]>(() => {
    const rows = new Map<string, ChangeFileRow>();
    for (const record of changeRecords) {
      const existing = rows.get(record.file);
      if (existing) {
        existing.added += record.added;
        existing.deleted += record.deleted;
        if (record.source === 'draft') existing.hasDraft = true;
      } else {
        rows.set(record.file, {
          file: record.file,
          line: record.line,
          added: record.added,
          deleted: record.deleted,
          hasDraft: record.source === 'draft',
        });
      }
    }
    return [...rows.values()];
  }, [changeRecords]);

  const acceptChangeRow = useCallback(
    async (row: ChangeFileRow) => {
      const file = row.file;
      if (row.hasDraft && file === activeFile) {
        await saveFile(file);
      }
      const hunks = agentHunksByFile.get(file) ?? [];
      if (hunks.length > 0) {
        setHunkStates((prev) => {
          const next = { ...prev };
          for (const item of hunks) next[hunkStateKey(item.callId, file, item.index)] = 'accepted';
          return next;
        });
        const editCards = cards.filter((card) => card.kind === 'edit' && card.file === file);
        if (editCards.length > 0) {
          setAcceptedEdits((prev) => {
            const next = { ...prev };
            for (const card of editCards) next[card.key] = true;
            return next;
          });
        }
      }
      // 同意后同步清理文件状态：移除改动标记与待审阅状态，刷新文件树与 Git 状态。
      setChangedFiles((prev) => {
        if (!prev[file]) return prev;
        const next = { ...prev };
        delete next[file];
        return next;
      });
      setPendingReviewFiles((prev) => {
        if (!prev[file]) return prev;
        const next = { ...prev };
        delete next[file];
        return next;
      });
      void refreshTree();
      void refreshGit();
    },
    [activeFile, agentHunksByFile, cards, refreshGit, refreshTree, saveFile],
  );

  const rejectChangeRow = useCallback(
    async (row: ChangeFileRow) => {
      const file = row.file;
      let handled = false;
      if (row.hasDraft && file === activeFile) {
        clearDraft(file);
        handled = true;
      }
      const hunks = agentHunksByFile.get(file) ?? [];
      let rejected = 0;
      for (const item of [...hunks].reverse()) {
        const result = await post('/api/edit/reject', { path: file, hunk: item.hunk });
        if (result === null) break;
        rejected++;
        handled = true;
        setHunkStates((prev) => ({
          ...prev,
          [hunkStateKey(item.callId, file, item.index)]: 'rejected',
        }));
      }
      if (rejected > 0) {
        const text = await fetchFileText(file);
        if (text !== null) syncFileFromDisk(file, text);
      }
      if (!handled) return;
      if (hunks.length === 0 || rejected === hunks.length) {
        setChangedFiles((prev) => {
          if (!prev[file]) return prev;
          const next = { ...prev };
          delete next[file];
          return next;
        });
        setPendingReviewFiles((prev) => {
          if (!prev[file]) return prev;
          const next = { ...prev };
          delete next[file];
          return next;
        });
      }
      void refreshTree();
      void refreshGit();
    },
    [activeFile, agentHunksByFile, clearDraft, fetchFileText, post, refreshGit, refreshTree, syncFileFromDisk],
  );

  const acceptAllChangeRows = useCallback(async () => {
    for (const row of changeRows) {
      await acceptChangeRow(row);
    }
  }, [acceptChangeRow, changeRows]);

  const rejectAllChangeRows = useCallback(async () => {
    for (const row of changeRows) {
      await rejectChangeRow(row);
    }
  }, [changeRows, rejectChangeRow]);

  const changeTotals = useMemo(
    () =>
      changeRows.reduce(
        (acc, row) => ({ added: acc.added + row.added, deleted: acc.deleted + row.deleted }),
        { added: 0, deleted: 0 },
      ),
    [changeRows],
  );

  const suggestions = useMemo(() => {
    const list: string[] = [];
    if (activeFile) {
      list.push(`解释 @${activeFile} 的核心实现`);
      list.push(`检查 @${activeFile} 的潜在问题与边界条件`);
    }
    const firstFile = filePaths[0];
    if (firstFile && firstFile !== activeFile) {
      list.push(`梳理当前工程结构并解释 @${firstFile}`);
    }
    list.push('梳理当前工程的结构与入口');
    list.push('检查当前工程潜在问题并给出改进建议');
    list.push('为当前工程补充关键单元测试');
    return [...new Set(list)].slice(0, 4);
  }, [activeFile, filePaths]);

  const openContextMenu = useCallback((event: ReactMouseEvent, items: ContextMenuItem[]) => {
    event.preventDefault();
    event.stopPropagation();
    if (items.length === 0) return;
    setAppMenu(null);
    setCtxMenu({ x: event.clientX, y: event.clientY, items });
  }, []);

  const openChangeRowMenu = useCallback(
    (event: ReactMouseEvent, row: ChangeFileRow) => {
      openContextMenu(event, [
        {
          id: 'accept-change',
          label: '同意',
          icon: 'check',
          onSelect: () => void acceptChangeRow(row),
        },
        {
          id: 'reject-change',
          label: '拒绝',
          icon: 'x',
          danger: true,
          onSelect: () => void rejectChangeRow(row),
        },
      ]);
    },
    [acceptChangeRow, openContextMenu, rejectChangeRow],
  );

  const copyText = useCallback(async (text: string, label = '已复制') => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setNotice(label);
        return;
      }
    } catch {
      // 剪贴板 API 不可用时退回到隐蔽 textarea + execCommand
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      area.style.top = '0';
      document.body.appendChild(area);
      area.focus();
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      setNotice(ok ? label : '复制失败：剪贴板不可用');
    } catch {
      setNotice('复制失败：剪贴板不可用');
    }
  }, []);

  const absPathOf = useCallback(
    (rel: string): string => {
      const root = info?.workspaceRoot ?? '';
      if (!root) return rel;
      const sep = root.includes('\\') ? '\\' : '/';
      return `${root.replace(/[\\/]+$/, '')}${sep}${rel.replace(/[\\/]+/g, sep)}`;
    },
    [info?.workspaceRoot],
  );

  const createFsEntry = useCallback(
    async (parentRel: string, kind: 'file' | 'dir') => {
      const name = await promptDialog({
        title: kind === 'dir' ? '新建文件夹' : '新建文件',
        label: kind === 'dir' ? '文件夹名称' : '文件名称（可包含相对路径）',
        defaultValue: kind === 'dir' ? 'new-folder' : 'untitled.md',
        confirmText: '创建',
        validate: (value) => (value.trim().length === 0 ? '名称不能为空' : null),
      });
      const trimmed = name?.trim();
      if (!trimmed) return;
      const rel = parentRel ? `${parentRel.replace(/\/+$/, '')}/${trimmed}` : trimmed;
      const result = await post('/api/fs/create', { path: rel, kind });
      if (result === null) return;
      const created = (result as { path?: string }).path ?? rel;
      await refreshTree();
      if (kind === 'file') void openFile(created);
      setNotice(`已创建 ${created}`);
    },
    [post, refreshTree, openFile],
  );

  const renameFsEntry = useCallback(
    async (rel: string) => {
      const base = rel.split('/').pop() ?? rel;
      const next = await promptDialog({
        title: '重命名',
        label: `重命名 ${base}`,
        defaultValue: base,
        confirmText: '重命名',
        validate: (value) => (value.trim().length === 0 ? '名称不能为空' : null),
      });
      const newName = next?.trim();
      if (!newName || newName === base) return;
      const result = await post('/api/fs/rename', { path: rel, newName });
      if (result === null) return;
      const to = (result as { to?: string }).to ?? rel;
      setOpenTabs((prev) => prev.map((p) => (p === rel ? to : p.startsWith(`${rel}/`) ? `${to}${p.slice(rel.length)}` : p)));
      setActiveFile((prev) => (prev === rel ? to : prev));
      setFiles((prev) => {
        if (prev[rel] === undefined) return prev;
        const nextFiles = { ...prev, [to]: prev[rel]! };
        delete nextFiles[rel];
        return nextFiles;
      });
      setDrafts((prev) => {
        if (prev[rel] === undefined) return prev;
        const nextDrafts = { ...prev, [to]: prev[rel]! };
        delete nextDrafts[rel];
        return nextDrafts;
      });
      await refreshTree();
      setNotice(`已重命名为 ${to}`);
    },
    [post, refreshTree],
  );

  const deleteFsEntry = useCallback(
    async (rel: string) => {
      if (
        !(await confirmDialog({
          title: '删除文件/目录',
          message: `确定删除 ${rel} 吗？此操作不可恢复。`,
          confirmText: '删除',
          danger: true,
        }))
      ) {
        return;
      }
      const result = await post('/api/fs/delete', { path: rel });
      if (result === null) return;
      setOpenTabs((prev) => prev.filter((p) => p !== rel && !p.startsWith(`${rel}/`)));
      setActiveFile((prev) => (prev === rel || (prev !== null && prev.startsWith(`${rel}/`)) ? null : prev));
      setFiles((prev) => {
        const nextFiles = { ...prev };
        for (const key of Object.keys(nextFiles)) {
          if (key === rel || key.startsWith(`${rel}/`)) delete nextFiles[key];
        }
        return nextFiles;
      });
      setDrafts((prev) => {
        const nextDrafts = { ...prev };
        for (const key of Object.keys(nextDrafts)) {
          if (key === rel || key.startsWith(`${rel}/`)) delete nextDrafts[key];
        }
        return nextDrafts;
      });
      await refreshTree();
      setNotice(`已删除 ${rel}`);
    },
    [post, refreshTree],
  );

  const revealFsEntry = useCallback(
    async (rel: string) => {
      await post('/api/fs/reveal', { path: rel });
    },
    [post],
  );

  const openTreeContextMenu = useCallback(
    (event: ReactMouseEvent, node: TreeNode | null) => {
      const baseDir = node === null ? '' : node.kind === 'dir' ? node.path : node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
      const items: ContextMenuItem[] = [];
      if (node) {
        items.push(
          node.kind === 'dir'
            ? {
                id: 'toggle',
                label: expandedDirs[node.path] ? '折叠目录' : '展开目录',
                icon: expandedDirs[node.path] ? 'chevronDown' : 'chevronRight',
                onSelect: () => toggleDir(node.path),
              }
            : { id: 'open', label: '打开文件', icon: 'file', onSelect: () => void openFile(node.path) },
          {
            id: 'new-file',
            label: '新建文件…',
            icon: 'plus',
            onSelect: () => void createFsEntry(baseDir, 'file'),
          },
          {
            id: 'new-dir',
            label: '新建文件夹…',
            icon: 'folder',
            onSelect: () => void createFsEntry(baseDir, 'dir'),
          },
          { sep: true },
          { id: 'rename', label: '重命名…', icon: 'edit', shortcut: 'F2', onSelect: () => void renameFsEntry(node.path) },
          { id: 'delete', label: '删除', icon: 'close', danger: true, shortcut: 'Del', onSelect: () => void deleteFsEntry(node.path) },
          { sep: true },
          {
            id: 'copy-rel',
            label: '复制相对路径',
            icon: 'file',
            onSelect: () => void copyText(node.path),
          },
          {
            id: 'copy-abs',
            label: '复制绝对路径',
            icon: 'file',
            onSelect: () => void copyText(absPathOf(node.path)),
          },
          {
            id: 'reveal',
            label: '在资源管理器中显示',
            icon: 'folderOpen',
            onSelect: () => void revealFsEntry(node.path),
          },
          { sep: true },
          { id: 'refresh', label: '刷新', icon: 'refresh', shortcut: 'F5', onSelect: () => void refreshTree() },
        );
      } else {
        items.push(
          { id: 'new-file', label: '新建文件…', icon: 'plus', onSelect: () => void createFsEntry('', 'file') },
          { id: 'new-dir', label: '新建文件夹…', icon: 'folder', onSelect: () => void createFsEntry('', 'dir') },
          { sep: true },
          { id: 'refresh', label: '刷新', icon: 'refresh', shortcut: 'F5', onSelect: () => void refreshTree() },
          { id: 'switch', label: '切换工作区目录…', icon: 'folderOpen', onSelect: () => setPickerOpen(true) },
        );
      }
      openContextMenu(event, items);
    },
    [
      expandedDirs,
      toggleDir,
      openFile,
      createFsEntry,
      renameFsEntry,
      deleteFsEntry,
      revealFsEntry,
      copyText,
      absPathOf,
      refreshTree,
      openContextMenu,
    ],
  );

  const openEditorContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      const file = activeFile;
      if (!file) return;
      const items: ContextMenuItem[] = [
        {
          id: 'copy',
          label: '复制',
          icon: 'file',
          shortcut: 'Ctrl+C',
          onSelect: () => {
            const el = editorRef.current;
            const value = draftsRef.current[file] ?? filesRef.current[file] ?? '';
            const selected = el ? value.slice(el.selectionStart, el.selectionEnd) : '';
            void copyText(selected || value);
          },
        },
        {
          id: 'cut',
          label: '剪切',
          icon: 'edit',
          shortcut: 'Ctrl+X',
          onSelect: () => {
            const el = editorRef.current;
            if (!el) return;
            const value = draftsRef.current[file] ?? filesRef.current[file] ?? '';
            const start = el.selectionStart;
            const end = el.selectionEnd;
            if (start === end) return;
            void copyText(value.slice(start, end));
            updateDraft(file, `${value.slice(0, start)}${value.slice(end)}`);
          },
        },
        {
          id: 'paste',
          label: '粘贴',
          icon: 'plus',
          shortcut: 'Ctrl+V',
          onSelect: () => {
            void (async () => {
              try {
                const text = await navigator.clipboard.readText();
                const el = editorRef.current;
                if (!el) return;
                const value = draftsRef.current[file] ?? filesRef.current[file] ?? '';
                const start = el.selectionStart;
                const end = el.selectionEnd;
                updateDraft(file, `${value.slice(0, start)}${text}${value.slice(end)}`);
              } catch {
                setNotice('粘贴失败：无法读取剪贴板');
              }
            })();
          },
        },
        { sep: true },
        {
          id: 'select-all',
          label: '全选',
          shortcut: 'Ctrl+A',
          onSelect: () => {
            editorRef.current?.focus();
            editorRef.current?.select();
          },
        },
        {
          id: 'save',
          label: '保存',
          icon: 'check',
          shortcut: 'Ctrl+S',
          disabled: !activeDirty,
          onSelect: () => void saveFile(file),
        },
        { sep: true },
        { id: 'copy-rel', label: '复制相对路径', icon: 'file', onSelect: () => void copyText(file) },
        { id: 'copy-abs', label: '复制绝对路径', icon: 'file', onSelect: () => void copyText(absPathOf(file)) },
        { id: 'reveal', label: '在资源管理器中显示', icon: 'folderOpen', onSelect: () => void revealFsEntry(file) },
      ];
      openContextMenu(event, items);
    },
    [
      activeFile,
      activeDirty,
      copyText,
      updateDraft,
      saveFile,
      absPathOf,
      revealFsEntry,
      openContextMenu,
    ],
  );

  const messageContextMenu = useCallback(
    (event: ReactMouseEvent, card: UiCard) => {
      const text = card.text ?? '';
      const items: ContextMenuItem[] = [
        {
          id: 'copy-msg',
          label: '复制消息内容',
          icon: 'file',
          onSelect: () => void copyText(text),
        },
      ];
      if (card.kind === 'user' || card.kind === 'assistant') {
        items.push({
          id: 'quote',
          label: '引用到输入框',
          icon: 'edit',
          onSelect: () => {
            const quoted = `${text}\n`;
            composerRef.current?.setText(quoted);
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        });
      }
      if (card.kind === 'user') {
        items.push({
          id: 'resend',
          label: '重新发送',
          icon: 'send',
          onSelect: () => {
            composerRef.current?.setText(text);
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        });
      }
      openContextMenu(event, items);
    },
    [copyText, openContextMenu],
  );

  const sessionContextMenu = useCallback(
    (event: ReactMouseEvent, session: SessionSummary, active: boolean) => {
      const items: ContextMenuItem[] = [
        { id: 'rename', label: '重命名会话…', icon: 'edit', onSelect: () => void renameSession(session) },
        {
          id: 'delete',
          label: active ? '当前会话不可删除' : '删除会话',
          icon: 'close',
          danger: true,
          disabled: active || session.busy === true || switchingSession,
          onSelect: () => void deleteSession(session),
        },
        { sep: true },
        { id: 'copy-id', label: '复制会话 ID', icon: 'file', onSelect: () => void copyText(session.id) },
      ];
      openContextMenu(event, items);
    },
    [renameSession, deleteSession, copyText, openContextMenu, switchingSession],
  );

  const composerContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      const items: ContextMenuItem[] = [
        {
          id: 'copy',
          label: '复制',
          shortcut: 'Ctrl+C',
          onSelect: () => {
            const selection = window.getSelection()?.toString() ?? '';
            void copyText(selection || prompt);
          },
        },
        {
          id: 'paste',
          label: '粘贴',
          shortcut: 'Ctrl+V',
          onSelect: () => {
            void (async () => {
              try {
                const text = await navigator.clipboard.readText();
                composerRef.current?.setText(`${prompt}${text}`);
                requestAnimationFrame(() => composerRef.current?.focus());
              } catch {
                setNotice('粘贴失败：无法读取剪贴板');
              }
            })();
          },
        },
        { sep: true },
        {
          id: 'select-all',
          label: '全选',
          shortcut: 'Ctrl+A',
          onSelect: () => {
            const el = document.querySelector<HTMLElement>('.composer-editor');
            el?.focus();
            const range = document.createRange();
            if (el) {
              range.selectNodeContents(el);
              const sel = window.getSelection();
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          },
        },
        {
          id: 'clear',
          label: '清空输入',
          icon: 'close',
          disabled: prompt.length === 0,
          onSelect: () => {
            composerRef.current?.clear();
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        },
      ];
      openContextMenu(event, items);
    },
    [prompt, copyText, openContextMenu],
  );

  useEffect(() => {
    void isAppWindowMaximized().then(setWindowMaximized);
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void subscribeWindowResize((maximized) => {
      if (!disposed) setWindowMaximized(maximized);
    }).then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleToggleMaximizeWindow = useCallback(() => {
    void toggleMaximizeAppWindow().then((state) => {
      if (state !== null) setWindowMaximized(state);
    });
  }, []);

  const selectComposerAll = useCallback(() => {
    const el = document.querySelector<HTMLElement>('.composer-editor');
    if (!el) return;
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }, []);

  const openWorkspaceMenu = useCallback(
    (event: ReactMouseEvent) => {
      openContextMenu(event, [
        {
          id: 'open-explorer',
          label: '打开资源管理器',
          icon: 'folderOpen',
          onSelect: () => {
            void post('/api/workspace/reveal').then((result) => {
              if (result !== null) setNotice('已在系统资源管理器中打开工作区');
            });
          },
        },
        {
          id: 'open-sidebar-explorer',
          label: '在侧栏显示文件树',
          icon: 'explorer',
          onSelect: () => {
            setSidebarOpen(true);
            setSidebarTab('explorer');
            void refreshTree();
          },
        },
        { id: 'switch', label: '切换工作区目录…', icon: 'folderOpen', onSelect: () => setPickerOpen(true) },
        {
          id: 'refresh',
          label: '刷新',
          icon: 'refresh',
          shortcut: 'F5',
          onSelect: () => {
            void refreshTree();
            void refreshGit();
          },
        },
        { sep: true },
        {
          id: 'copy-root',
          label: '复制工作区路径',
          icon: 'file',
          onSelect: () => void copyText(info?.workspaceRoot ?? ''),
        },
      ]);
    },
    [openContextMenu, post, refreshTree, refreshGit, copyText, info?.workspaceRoot],
  );

  const searchHitMenu = useCallback(
    (event: ReactMouseEvent, hit: SearchResult) => {
      openContextMenu(event, [
        {
          id: 'open',
          label: `打开 ${hit.path}:${hit.startLine}`,
          icon: 'file',
          onSelect: () => void openFile(hit.path, hit.startLine),
        },
        { id: 'copy-path', label: '复制相对路径', icon: 'file', onSelect: () => void copyText(hit.path) },
        { id: 'copy-abs', label: '复制绝对路径', icon: 'file', onSelect: () => void copyText(absPathOf(hit.path)) },
        {
          id: 'copy-snippet',
          label: '复制代码片段',
          icon: 'code',
          onSelect: () => void copyText(hit.text),
        },
        {
          id: 'quote-ref',
          label: '引用到输入框',
          icon: 'edit',
          onSelect: () => {
            composerRef.current?.setText(`${prompt}@${hit.path} `);
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        },
        { sep: true },
        {
          id: 'reveal',
          label: '在资源管理器中显示',
          icon: 'folderOpen',
          onSelect: () => void revealFsEntry(hit.path),
        },
      ]);
    },
    [openContextMenu, openFile, copyText, absPathOf, revealFsEntry, prompt],
  );

  const gitFileMenu = useCallback(
    (event: ReactMouseEvent, file: GitFileChange, forceStaged?: boolean) => {
      openContextMenu(event, [
        {
          id: 'diff',
          label: '查看差异',
          icon: 'diff',
          onSelect: () => void openGitDiff(file, forceStaged),
        },
        { id: 'open', label: '打开文件', icon: 'file', onSelect: () => void openFile(file.path) },
        { sep: true },
        { id: 'copy-path', label: '复制相对路径', icon: 'file', onSelect: () => void copyText(file.path) },
        { id: 'copy-abs', label: '复制绝对路径', icon: 'file', onSelect: () => void copyText(absPathOf(file.path)) },
        {
          id: 'reveal',
          label: '在资源管理器中显示',
          icon: 'folderOpen',
          onSelect: () => void revealFsEntry(file.path),
        },
        { sep: true },
        { id: 'refresh', label: '刷新 Git 状态', icon: 'refresh', onSelect: () => void refreshGit() },
      ]);
    },
    [openContextMenu, openGitDiff, openFile, copyText, absPathOf, revealFsEntry, refreshGit],
  );

  const toolCardMenu = useCallback(
    (event: ReactMouseEvent, card: UiCard) => {
      const output = card.text ?? '';
      const input = card.input !== undefined ? JSON.stringify(card.input, null, 2) : '';
      openContextMenu(event, [
        { id: 'copy-output', label: '复制工具结果', icon: 'file', disabled: output.length === 0, onSelect: () => void copyText(output) },
        { id: 'copy-input', label: '复制工具参数', icon: 'code', disabled: input.length === 0, onSelect: () => void copyText(input) },
        {
          id: 'quote-output',
          label: '引用结果到输入框',
          icon: 'edit',
          disabled: output.length === 0,
          onSelect: () => {
            composerRef.current?.setText(`${prompt}${output}\n`);
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        },
        { sep: true },
        { id: 'copy-tool', label: `复制工具名 ${card.tool ?? ''}`.trim(), icon: 'blocks', disabled: !card.tool, onSelect: () => void copyText(card.tool ?? '') },
      ]);
    },
    [openContextMenu, copyText, prompt],
  );

  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true;
    };
    const onKey = (event: KeyboardEvent): void => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.key === 'Escape' && helpDialog) {
        event.preventDefault();
        setHelpDialog(null);
        return;
      }
      if (mod && event.shiftKey && key === 'n') {
        event.preventDefault();
        if (!busy && !switchingSession) void createSession();
        return;
      }
      if (mod && event.shiftKey && event.key === 'Enter') {
        event.preventDefault();
        acceptAllChanges();
        return;
      }
      if (mod && key === 'l') {
        event.preventDefault();
        if (!agentOpen) setAgentOpen(true);
        requestAnimationFrame(() => composerRef.current?.focus());
        return;
      }
      if (mod && key === 'k') {
        event.preventDefault();
        focusSearch();
        return;
      }
      if (mod && key === 'b') {
        event.preventDefault();
        setSidebarOpen((prev) => !prev);
        return;
      }
      if (mod && key === 'j') {
        event.preventDefault();
        setBottomOpen((prev) => !prev);
        return;
      }
      if (mod && key === 'w') {
        event.preventDefault();
        if (activeFile) closeTab(activeFile);
        return;
      }
      if (mod && key === 's') {
        if (activeFile && isEditing) {
          event.preventDefault();
          void saveFile(activeFile);
        }
        return;
      }
      if (event.key === 'F2') {
        if (selectedTreePath && !isEditableTarget(event.target)) {
          event.preventDefault();
          void renameFsEntry(selectedTreePath);
        }
        return;
      }
      if (event.key === 'Delete') {
        if (selectedTreePath && !isEditableTarget(event.target)) {
          event.preventDefault();
          void deleteFsEntry(selectedTreePath);
        }
        return;
      }
      if (event.key === 'F5') {
        event.preventDefault();
        void refreshTree();
        void refreshGit();
        return;
      }
      if (event.key === 'Escape' && busy) {
        event.preventDefault();
        void stop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    helpDialog,
    busy,
    switchingSession,
    createSession,
    acceptAllChanges,
    agentOpen,
    stop,
    focusSearch,
    activeFile,
    closeTab,
    isEditing,
    saveFile,
    selectedTreePath,
    renameFsEntry,
    deleteFsEntry,
    refreshTree,
    refreshGit,
  ]);

  const appMenus: Array<{ id: string; label: string; items: ContextMenuItem[] }> = [
    {
      id: 'file',
      label: '文件',
      items: [
        {
          id: 'new-session',
          label: '新建会话',
          icon: 'plus',
          shortcut: 'Ctrl+Shift+N',
          onSelect: () => {
            if (!busy && !switchingSession) void createSession();
          },
        },
        { id: 'open-folder', label: '打开工作区目录…', icon: 'folderOpen', onSelect: () => setPickerOpen(true) },
        {
          id: 'refresh',
          label: '刷新',
          icon: 'refresh',
          shortcut: 'F5',
          onSelect: () => {
            void refreshTree();
            void refreshGit();
          },
        },
        {
          id: 'save',
          label: '保存',
          icon: 'check',
          shortcut: 'Ctrl+S',
          disabled: !(activeFile && isEditing && activeDirty),
          onSelect: () => {
            if (activeFile) void saveFile(activeFile);
          },
        },
        { sep: true },
        {
          id: 'logout',
          label: `退出登录（${authStatus?.username ?? '当前用户'}）`,
          icon: 'user',
          onSelect: () => void handleLogout(),
        },
        { id: 'quit', label: '退出', icon: 'close', onSelect: () => void closeAppWindow() },
      ],
    },
    {
      id: 'edit',
      label: '编辑',
      items: [
        {
          id: 'undo',
          label: '撤销',
          icon: 'undo',
          shortcut: 'Ctrl+Z',
          disabled: !canUndoDraft,
          onSelect: () => {
            undoDraft();
            editorRef.current?.focus();
          },
        },
        {
          id: 'redo',
          label: '重做',
          icon: 'refresh',
          shortcut: 'Ctrl+Y',
          disabled: !canRedoDraft,
          onSelect: () => {
            redoDraft();
            editorRef.current?.focus();
          },
        },
        { sep: true },
        {
          id: 'copy-file',
          label: '复制文件内容',
          icon: 'file',
          disabled: !activeFile,
          onSelect: () => void copyText(activeFile ? (filesRef.current[activeFile] ?? '') : ''),
        },
        {
          id: 'copy-file-path',
          label: '复制文件路径',
          icon: 'file',
          disabled: !activeFile,
          onSelect: () => void copyText(activeFile ?? ''),
        },
        { sep: true },
        { id: 'select-all-composer', label: '全选输入框', shortcut: 'Ctrl+A', onSelect: () => selectComposerAll() },
        {
          id: 'clear-composer',
          label: '清空输入',
          disabled: prompt.length === 0,
          onSelect: () => {
            composerRef.current?.clear();
            requestAnimationFrame(() => composerRef.current?.focus());
          },
        },
        { sep: true },
        { id: 'stop-task', label: '停止任务', icon: 'stop', shortcut: 'Esc', disabled: !busy, onSelect: () => void stop() },
      ],
    },
    {
      id: 'view',
      label: '视图',
      items: [
        {
          id: 'toggle-sidebar',
          label: '切换侧栏',
          icon: 'sidebar',
          shortcut: 'Ctrl+B',
          onSelect: () => setSidebarOpen((prev) => !prev),
        },
        { id: 'focus-search', label: '检索代码', icon: 'search', shortcut: 'Ctrl+K', onSelect: () => focusSearch() },
        {
          id: 'toggle-bottom',
          label: '切换底部面板',
          icon: 'terminal',
          shortcut: 'Ctrl+J',
          onSelect: () => setBottomOpen((prev) => !prev),
        },
        {
          id: 'toggle-agent',
          label: '切换 Agent 面板',
          icon: 'panel',
          onSelect: () => setAgentOpen((prev) => !prev),
        },
        { sep: true },
        { id: 'governance', label: '治理与审计', icon: 'shield', onSelect: () => setGovernanceOpen(true) },
        { id: 'settings', label: '设置', icon: 'settings', onSelect: () => setSettingsOpen(true) },
      ],
    },
    {
      id: 'window',
      label: '窗口',
      items: [
        {
          id: 'minimize',
          label: '最小化',
          icon: 'sidebar',
          onSelect: () => void minimizeAppWindow(),
        },
        {
          id: 'maximize',
          label: windowMaximized ? '还原窗口' : '最大化',
          icon: 'panel',
          onSelect: () => handleToggleMaximizeWindow(),
        },
        { sep: true },
        { id: 'close', label: '关闭窗口', icon: 'close', shortcut: 'Alt+F4', onSelect: () => void closeAppWindow() },
      ],
    },
    {
      id: 'help',
      label: '帮助',
      items: [
        { id: 'shortcuts', label: '快捷键说明', icon: 'command', onSelect: () => setHelpDialog('shortcuts') },
        { id: 'about', label: '关于 Loom', icon: 'sparkle', onSelect: () => setHelpDialog('about') },
      ],
    },
  ];

  const renderCard = (card: UiCard, cardIndex: number) => {
    if (card.kind === 'plan') {
      return <PlanCardView key={card.key} items={card.todo ?? []} />;
    }
    if (card.kind === 'edit') {
      const hunks = card.hunks ?? [];
      let adds = 0;
      let dels = 0;
      for (const hunk of hunks) {
        for (const line of hunk.lines) {
          if (line.kind === 'add') adds++;
          else if (line.kind === 'del') dels++;
        }
      }
      const accepted = acceptedEdits[card.key] === true;
      const filePath = card.file ?? '';
      return (
        <details key={card.key} className={`edit-card ${accepted ? 'accepted' : ''}`}>
          <summary className="edit-summary">
            <span className="edit-summary-title">
              <span className="edit-icon">
                <Icon name="edit" size={12} />
              </span>
              已编辑 1 个文件
            </span>
            <span className="edit-file-row">
              <span className={`file-glyph edit-file-glyph ${fileClass(filePath)}`}>
                {fileGlyph(filePath)}
              </span>
              <span className="edit-file-name">{baseName(filePath)}</span>
              <span className="edit-file-path">{dirOf(filePath)}</span>
              <span className="edit-stats">
                <span className="add-count">+{adds}</span>
                <span className="del-count">-{dels}</span>
              </span>
              <Icon name="chevronRight" size={11} className="edit-chevron" />
            </span>
          </summary>
          <div className="edit-body">
          <div className="diff-view">
            {hunks.map((hunk, hi) => {
              const state = hunkStates[hunkStateKey(card.callId, card.file, hi)];
              return (
                <div key={hi} className={`inline-hunk ${state ?? ''}`}>
                  <div className="diff-line context hunk-head">
                    <span>
                      @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
                    </span>
                    <span className="hunk-actions">
                      {state === 'rejected' ? (
                        <span className="accepted-tag rejected-tag">已拒绝</span>
                      ) : state === 'accepted' ? (
                        <span className="accepted-tag">已保留</span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="ghost-sm"
                            onClick={() => keepHunk(card.callId ?? '', card.file ?? '', hi)}
                          >
                            保留
                          </button>
                          <button
                            type="button"
                            className="ghost-sm danger-text"
                            onClick={() =>
                              void rejectHunk(card.callId ?? '', card.file ?? '', hi, hunk)
                            }
                          >
                            拒绝
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                  {hunk.lines.map((line, li) => (
                    <div key={li} className={`diff-line ${line.kind}`}>
                      <span className="diff-sign">
                        {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                      </span>
                      <span>{line.text || '\u00a0'}</span>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
          <div className="edit-actions">
            <button
              type="button"
              className="ghost-sm"
              onClick={() => {
                void openFile(card.file ?? '', hunks[0]?.newStart, true);
              }}
            >
              <Icon name="code" size={11} />
              打开文件
            </button>
            <span className="spacer" />
            {accepted ? (
              <span className="accepted-tag">
                <Icon name="check" size={11} />
                已保留
              </span>
            ) : (
              <button
                type="button"
                className="ghost-sm"
                onClick={() => {
                  setAcceptedEdits((prev) => ({ ...prev, [card.key]: true }));
                  if (card.file) {
                    setPendingReviewFiles((prev) => {
                      if (!prev[card.file!]) return prev;
                      const next = { ...prev };
                      delete next[card.file!];
                      return next;
                    });
                  }
                }}
              >
                保留
              </button>
            )}
            <button
              type="button"
              className="ghost-sm danger-text"
              onClick={() => void undo(false)}
              title="撤销最近一次编辑"
            >
              <Icon name="undo" size={11} />
              撤销
            </button>
          </div>
          </div>
        </details>
      );
    }
    if (card.kind === 'question') {
      return (
        <QuestionCardView
          key={card.key}
          card={card}
          answer={card.callId ? questionAnswers[card.callId] : undefined}
          onAnswer={(callId, answer) => void answerQuestion(callId, answer)}
        />
      );
    }
    if (card.kind === 'approval') {
      const done = card.callId ? answered[card.callId] === true : false;
      return (
        <div key={card.key} className={`approval-card ${done ? 'done' : ''}`}>
          <div className="approval-head">
            <span className="approval-icon">
              <Icon name="alert" size={13} />
            </span>
            <span className="approval-title">需要你的确认</span>
            {done && <span className="done-chip">已处理</span>}
          </div>
          <code className="approval-command">{card.title}</code>
          {card.text && <div className="approval-reason">{card.text}</div>}
          {!done && (
            <div className="approval-actions">
              <button
                type="button"
                className="btn-primary sm"
                onClick={() => void answerApproval(card.callId ?? '', true, false)}
              >
                允许
              </button>
              <button
                type="button"
                className="btn-ghost sm"
                onClick={() => void answerApproval(card.callId ?? '', false, false)}
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn-link"
                onClick={() => void answerApproval(card.callId ?? '', true, true)}
              >
                本会话始终允许
              </button>
              <button
                type="button"
                className="btn-link"
                onClick={() => void answerApproval(card.callId ?? '', false, true)}
              >
                始终拒绝
              </button>
            </div>
          )}
        </div>
      );
    }
    if (card.kind === 'tool') {
      const activity = toolActivity(card);
      const activityClass =
        card.ok === true ? 'ok' : card.ok === false ? 'failed' : 'running';
      const inputSummary = summarizeToolInput(card.input);
      return (
        <details
          key={card.key}
          className={`tool-card ${activityClass}`}
          open={card.ok === false}
          title={card.tool ?? 'tool'}
          onContextMenu={(event) => toolCardMenu(event, card)}
        >
          <summary className="tool-head">
            <span className="tool-status">
              {card.ok === undefined ? (
                <span className="spinner tiny" />
              ) : card.ok === false ? (
                <Icon name="close" size={11} />
              ) : (
                <Icon name={activity.icon} size={12} />
              )}
            </span>
            <span className="tool-label">{activity.label}</span>
            {card.risk && card.risk !== 'allow' && <span className={`risk-chip ${card.risk}`}>{card.risk}</span>}
            <Icon name="chevronRight" size={11} className="tool-chevron" />
          </summary>
          <div className="tool-body">
            {inputSummary && (
              <div className="tool-md">
                <MarkdownContent text={inputSummary} />
              </div>
            )}
            {card.text &&
              (card.ok === undefined ? (
                <div className="tool-running-text">{card.text}</div>
              ) : (
                <div className="tool-md tool-md-output">
                  <MarkdownContent text={markdownCodeFence(card.text, 'text')} />
                </div>
              ))}
          </div>
        </details>
      );
    }
    if (card.kind === 'user') {
      return (
        <div
          key={card.key}
          className="msg user-msg"
          onContextMenu={(event) => messageContextMenu(event, card)}
        >
          <div className="user-bubble">
            {card.blocks && card.blocks.some((block) => block.kind === 'image') && (
              <div className="user-block-images">
                {card.blocks
                  .filter((block) => block.kind === 'image')
                  .map((block) => (
                    <img
                      key={`img:${block.value}`}
                      className="user-block-image"
                      src={api(`/api/attachments/${encodeURIComponent(block.value)}`)}
                      alt={block.label ?? '图片附件'}
                      title={block.label ?? '图片附件'}
                      loading="lazy"
                    />
                  ))}
              </div>
            )}
            {card.blocks && card.blocks.some((block) => block.kind !== 'image') && (
              <div className="user-blocks">
                {card.blocks
                  .filter((block) => block.kind !== 'image')
                  .map((block) => (
                    <span key={`${block.kind}:${block.value}`} className={`inline-block-chip kind-${block.kind}`}>
                      {block.kind === 'skill'
                        ? `Skill · ${block.value}`
                        : block.kind === 'mcp'
                          ? `MCP · ${block.value}`
                          : block.kind === 'attachment'
                            ? (block.label ?? `附件 · ${block.value}`)
                            : `@${block.value}`}
                    </span>
                  ))}
              </div>
            )}
            {card.mode && card.mode !== 'Agent' && (
              <span className={`user-mode-chip mode-${card.mode.toLowerCase()}`}>{card.mode}</span>
            )}
            {card.text ? <span className="user-bubble-text">{card.text}</span> : null}
            {typeof card.seq === 'number' && (
              <div className="msg-actions">
                <button
                  type="button"
                  className="msg-action-btn"
                  disabled={busy || switchingSession}
                  onClick={() => void editAndResendMessage(card.seq!, card.text ?? '')}
                  title="编辑该用户消息并截断其后对话重新执行"
                >
                  编辑重发
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  disabled={busy || switchingSession}
                  onClick={() => void forkCurrentSession(card.seq)}
                  title="从该消息处创建分支会话"
                >
                  从此分支
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }
    if (card.kind === 'skill' || card.kind === 'mcp') {
      const failed = card.ok === false;
      return (
        <div
          key={card.key}
          className={`sys-card asset ${card.kind}-card ${failed ? 'error' : ''}`}
          title={card.text}
        >
          <Icon name={card.kind === 'skill' ? 'reader' : 'blocks'} size={13} />
          <div>
            <div className="sys-title">
              {card.title}
              {failed ? ' · 失败' : ''}
            </div>
            <div className="sys-detail">{card.text}</div>
          </div>
        </div>
      );
    }
    if (card.kind === 'assistant') {
      return (
        <div
          key={card.key}
          className="msg assistant-msg"
          onContextMenu={(event) => messageContextMenu(event, card)}
        >
          <div className="assistant-avatar">
            <Icon name="sparkle" size={11} />
          </div>
          <div className="assistant-body">
            <MarkdownContent text={card.text ?? ''} />
            <div className="msg-actions">
              <button
                type="button"
                className="msg-action-btn"
                disabled={busy || switchingSession}
                onClick={() => void regenerateLastReply()}
                title="重新生成上一条回复"
              >
                重新生成
              </button>
              <button
                type="button"
                className="msg-action-btn"
                disabled={busy || switchingSession}
                onClick={() => void forkCurrentSession()}
                title="复制当前会话为分支"
              >
                分支会话
              </button>
            </div>
          </div>
        </div>
      );
    }
    if (card.kind === 'thinking') {
      const thinkingText = card.text ?? '';
      const live =
        busy &&
        cardIndex === chatCards.length - 1 &&
        (info?.state === 'thinking' || card.key.startsWith('subthink-'));
      return (
        <ThinkingNode
          key={`${info?.sessionId ?? ''}-${card.key}`}
          text={thinkingText}
          live={live}
        />
      );
    }
    if (card.kind === 'workflow') {
      const nodes = card.workflowNodes ?? [];
      const notes = card.workflowNotes ?? [];
      return (
        <div
          key={card.key}
          className={`sys-card subagent-card workflow-card ${card.ok === false ? 'error' : card.ok === true ? 'ok' : ''}`}
        >
          <Icon name="blocks" size={13} />
          <div>
            <div className="sys-title">
              {card.title ?? `工作流 · ${card.workflowId ?? card.workflowRunId ?? ''}`}
              {card.workflowStatus
                ? ` · ${card.workflowStatus}`
                : card.ok === undefined
                  ? ' · 运行中'
                  : ''}
            </div>
            {nodes.length > 0 && (
              <details className="subagent-trace">
                <summary>工作流节点（{nodes.length}）</summary>
                {nodes.map((node) => (
                  <div
                    key={node.id}
                    className={`subagent-tool ${node.status === 'failed' ? 'fail' : node.status === 'succeeded' ? 'ok' : ''}`}
                  >
                    {node.status} · {node.id}
                    {typeof node.attempts === 'number' && node.attempts > 1
                      ? ` · 第${node.attempts}次`
                      : ''}
                    {node.error
                      ? ` · ${node.error}`
                      : node.output
                        ? ` · ${node.output.slice(0, 160)}`
                        : ''}
                  </div>
                ))}
              </details>
            )}
            {notes.map((note, index) => (
              <div key={index} className="sys-detail">
                {note}
              </div>
            ))}
            {card.text && <div className="sys-detail">{card.text}</div>}
          </div>
        </div>
      );
    }
    if (card.kind === 'subagent') {
      const tools = card.subagentTools ?? [];
      return (
        <div
          key={card.key}
          className={`sys-card subagent-card ${card.ok === false ? 'error' : card.ok === true ? 'ok' : ''}`}
        >
          <Icon name="blocks" size={13} />
          <div>
            <div className="sys-title">
              {card.title}
              {typeof card.subagentSteps === 'number' ? ` · ${card.subagentSteps} 步` : ''}
              {card.ok === true ? ' · 完成' : card.ok === false ? ' · 失败' : ' · 运行中'}
            </div>
            {card.text && <div className="sys-detail">{card.text}</div>}
            {tools.length > 0 && (
              <details className="subagent-trace">
                <summary>子代理轨迹（{tools.length} 个工具调用）</summary>
                {tools.map((item, index) => (
                  <div key={index} className={`subagent-tool ${item.ok ? 'ok' : 'fail'}`}>
                    {item.ok ? '✓' : '✗'} {item.tool} · {item.summary}
                  </div>
                ))}
              </details>
            )}
            {(card.findings ?? []).map((finding, index) => (
              <div key={index} className="sys-detail">
                {finding.file}
                {finding.line ? `:${finding.line}` : ''} · {finding.note}
              </div>
            ))}
            {(card.risks ?? []).length > 0 && (
              <div className="sys-detail warn-text">风险：{(card.risks ?? []).join('；')}</div>
            )}
            {(card.conflicts ?? []).length > 0 && (
              <div className="sys-detail warn-text">冲突：{(card.conflicts ?? []).join('；')}</div>
            )}
          </div>
        </div>
      );
    }
    if (card.kind === 'replan') {
      return (
        <div key={card.key} className="sys-card replan">
          <Icon name="refresh" size={13} />
          <div>
            <div className="sys-title">{card.title}</div>
            {card.text && <div className="sys-detail">{card.text}</div>}
          </div>
        </div>
      );
    }
    if (card.kind === 'critic') {
      return (
        <div key={card.key} className={`sys-card critic ${card.ok ? 'critic-ok' : 'critic-warn'}`}>
          <Icon name={card.ok ? 'check' : 'alert'} size={13} />
          <div>
            <div className="sys-title">
              {card.title} · {card.ok ? '通过' : '需关注'}
            </div>
            <div className="sys-detail">{card.text}</div>
            {(card.issues ?? []).map((issue, index) => (
              <div key={index} className="sys-detail">
                · {issue}
              </div>
            ))}
          </div>
        </div>
      );
    }
    if (card.kind === 'undo') {
      return (
        <div key={card.key} className="sys-card undo">
          <Icon name="undo" size={13} />
          <div className="sys-detail">{card.text}</div>
        </div>
      );
    }
    if (card.kind === 'notice') {
      return (
        <div key={card.key} className="sys-card notice">
          <Icon name="alert" size={13} />
          <div>
            <div className="sys-title">{card.title}</div>
            {(card.items ?? []).map((item, index) => (
              <div key={index} className="sys-detail">
                {item.kind === 'truncated' ? '已截断' : '未找到'} · {item.label}：{item.detail}
              </div>
            ))}
          </div>
        </div>
      );
    }
    if (card.kind === 'error') {
      return (
        <div key={card.key} className="sys-card error">
          <Icon name="alert" size={13} />
          <div>
            <div className="sys-title">{card.title}</div>
            <div className="sys-detail">{card.text}</div>
            {card.retryable && (
              <div className="msg-actions" style={{ justifyContent: 'flex-start' }}>
                <button
                  type="button"
                  className="btn-primary sm error-retry-btn"
                  disabled={busy}
                  onClick={() => void resume()}
                  title="从检查点继续重试该回合"
                >
                  <Icon name="refresh" size={11} />
                  重试
                </button>
                <button
                  type="button"
                  className="ghost-sm"
                  disabled={busy}
                  onClick={() => void retryFailedTurn()}
                  title="截断失败回合并重发上一条用户消息"
                >
                  <Icon name="refresh" size={11} />
                  重发上一回合
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }
    if (card.kind === 'summary') {
      const report = card.turnReport;
      const outcome = card.outcome ?? report?.outcome ?? 'completed';
      const emptyReply = report?.emptyReply === true;
      const metaParts: string[] = [];
      const duration = formatDurationMs(report?.durationMs ?? 0);
      if (duration) metaParts.push(duration);
      if ((report?.toolCalls ?? 0) > 0) metaParts.push(`工具 ${report!.toolCalls}`);
      if ((report?.files ?? 0) > 0) metaParts.push(`文件 ${report!.files}`);
      if (report && (report.inputTokens > 0 || report.outputTokens > 0)) {
        metaParts.push(`${report.inputTokens}/${report.outputTokens} tok`);
      }
      return (
        <div
          key={card.key}
          className={`turn-report outcome-${outcome} ${
            outcome === 'error' || outcome === 'stalled' ? 'is-error' : ''
          }`}
        >
          <div className="turn-report-head">
            <span className="outcome-dot" />
            <span className="turn-report-title">{turnReportTitle(outcome, emptyReply)}</span>
            {metaParts.length > 0 && <span className="turn-report-meta">{metaParts.join(' · ')}</span>}
          </div>
          <div className="turn-report-body">
            <MarkdownContent text={turnReportMarkdown(card)} />
          </div>
        </div>
      );
    }
    return (
      <div key={card.key} className={`turn-summary outcome-${card.outcome ?? 'event'}`}>
        <span className="outcome-dot" />
        <span>回合{outcomeLabel(card.outcome)}</span>
        <span className="summary-meta">{card.text}</span>
      </div>
    );
  };

  /** 已结束回合：折叠思考/读取/编辑/命令过程为「任务耗时 X >」，仅展示最终回复；异常或空回复保留回合报告。 */
  const renderTurnGroup = (entry: Extract<ChatRenderEntry, { type: 'turn' }>) => {
    const summary = entry.summary.card;
    const report = summary.turnReport;
    const outcome = summary.outcome ?? report?.outcome ?? 'completed';
    const emptyReply = report?.emptyReply === true;
    const abnormal = outcome !== 'completed' || emptyReply;
    const duration = formatDurationMs(report?.durationMs ?? 0);
    const expanded = expandedTurns[entry.key] === true;
    const hasActivity = entry.activity.length > 0;
    const showHeader = hasActivity || abnormal;
    const statusText =
      outcome === 'completed'
        ? emptyReply
          ? '未产生文字回复'
          : ''
        : outcome === 'max_steps' || outcome === 'max_turns'
          ? '达到步数上限'
          : `本轮${outcomeLabel(outcome)}`;
    return (
      <div key={entry.key} className="turn-group">
        {renderCard(entry.user.card, entry.user.index)}
        {showHeader && (
          <button
            type="button"
            className={`turn-duration ${expanded ? 'open' : ''} outcome-${outcome}`}
            aria-expanded={expanded}
            disabled={!hasActivity}
            onClick={() =>
              setExpandedTurns((prev) => ({ ...prev, [entry.key]: !prev[entry.key] }))
            }
          >
            <span className="turn-duration-label">
              {duration ? `任务耗时 ${duration}` : '任务完成'}
            </span>
            {statusText && <span className="turn-duration-status">{statusText}</span>}
            {hasActivity && <Icon name="chevronRight" size={11} className="turn-duration-chevron" />}
          </button>
        )}
        {expanded && (
          <div className="turn-activity">
            {entry.activity.map(({ card, index }) => renderCard(card, index))}
            {!abnormal && renderCard(summary, entry.summary.index)}
          </div>
        )}
        {entry.final && renderCard(entry.final.card, entry.final.index)}
        {abnormal && renderCard(summary, entry.summary.index)}
      </div>
    );
  };

  const activityItems: Array<{ id: string; icon: IconName; label: string; active?: boolean; action: () => void }> = [
    {
      id: 'explorer',
      icon: 'explorer',
      label: '资源管理器',
      active: sidebarOpen && sidebarTab === 'explorer',
      action: () => selectSidebar('explorer'),
    },
    {
      id: 'search',
      icon: 'search',
      label: '检索代码 (Ctrl+K)',
      active: sidebarOpen && sidebarTab === 'search',
      action: () => selectSidebar('search'),
    },
    {
      id: 'sessions',
      icon: 'clock',
      label: '会话历史',
      active: sidebarOpen && sidebarTab === 'sessions',
      action: () => selectSidebar('sessions'),
    },
    {
      id: 'git',
      icon: 'git',
      label: '源代码管理',
      active: sidebarOpen && sidebarTab === 'git',
      action: () => selectSidebar('git'),
    },
    {
      id: 'governance',
      icon: 'shield',
      label: '治理与审计',
      active: governanceOpen,
      action: () => setGovernanceOpen(true),
    },
    {
      id: 'terminal',
      icon: 'play',
      label: '终端输出',
      active: bottomOpen && bottomTab === 'terminal',
      action: () => {
        setBottomOpen(true);
        setBottomTab('terminal');
      },
    },
  ];

  const handleTitlebarMouseDown = useCallback((event: ReactMouseEvent) => {
    beginAppWindowDragTracking(event);
  }, []);

  const handleTitlebarDoubleClick = useCallback((event: ReactMouseEvent) => {
    if ((event.target as HTMLElement).closest('button, input, textarea, select, a, [data-no-drag]')) return;
    void toggleTitlebarDoubleClickWindow().then((result) => {
      if (result === 'restored') setWindowMaximized(false);
      else if (result === 'maximized') setWindowMaximized(true);
    });
  }, []);

  if (!authStatus) {
    return (
      <>
        <OnboardingFrame badge="启动中">
          <div className="auth-screen">
            <div className="auth-card auth-boot">
              {bootError ? (
                <>
                  <div className="auth-banner error" role="alert">
                    <Icon name="alert" size={13} />
                    <span>{bootError}</span>
                  </div>
                  <button
                    type="button"
                    className="btn-primary auth-submit"
                    onClick={() => {
                      setBootError(null);
                      setBootAttempt((value) => value + 1);
                    }}
                  >
                    重试
                  </button>
                </>
              ) : (
                <>
                  <span className="spinner" />
                  <p>正在连接本地桥接服务…</p>
                </>
              )}
            </div>
          </div>
        </OnboardingFrame>
        <AppDialogHost />
      </>
    );
  }

  if (!authStatus.authenticated) {
    return (
      <>
        <LoginScreen
          hasAccount={authStatus.hasAccount}
          defaultUsername={getSavedUsername() || authStatus.username || ''}
          connectionError={bootError}
          onRetry={() => {
            setBootError(null);
            setBootAttempt((value) => value + 1);
          }}
          onAuthenticated={(payload) => void handleAuthenticated(payload)}
        />
        <AppDialogHost />
      </>
    );
  }

  if (!info?.workspaceRoot) {
    return (
      <>
        <WorkspacePicker
          username={authStatus.username ?? getSavedUsername()}
          onSelectWorkspace={switchWorkspace}
          onLogout={() => void handleLogout()}
        />
        <AppDialogHost />
      </>
    );
  }

  return (
    <div className="app">
      <header
        className="titlebar"
        data-tauri-drag-region
        onMouseDown={handleTitlebarMouseDown}
        onDoubleClick={handleTitlebarDoubleClick}
      >
        <div className="titlebar-left">
          <div className="brand-badge" data-tauri-drag-region>
            <Icon name="sparkle" size={12} />
          </div>
          <span className="brand-name" data-tauri-drag-region>
            Loom
          </span>
          <span className="titlebar-sep" />
          <button
            type="button"
            className="workspace-chip"
            onClick={(event) => openWorkspaceMenu(event)}
            title={info?.workspaceRoot ?? ''}
          >
            <Icon name="folder" size={13} />
            <span>{workspaceName}</span>
            <Icon name="chevronDown" size={11} />
          </button>
        </div>
        <button type="button" className="command-center" onClick={focusSearch} title={tr('app.searchPlaceholder')}>
          <Icon name="search" size={13} />
          <span>{tr('app.searchPlaceholder')}</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="titlebar-right">
          <span
            className={`conn-dot ${ready ? 'online' : ''}`}
            title={ready ? '桥接服务已连接' : '正在连接桥接服务…'}
          />
          <button
            type="button"
            className={`icon-btn ${sidebarOpen ? 'active' : ''}`}
            onClick={() => setSidebarOpen((prev) => !prev)}
            title="切换侧栏 (Ctrl+B)"
          >
            <Icon name="sidebar" size={15} />
          </button>
          <button
            type="button"
            className={`icon-btn ${bottomOpen ? 'active' : ''}`}
            onClick={() => setBottomOpen((prev) => !prev)}
            title="切换底部面板 (Ctrl+J)"
          >
            <Icon name="terminal" size={15} />
          </button>
          <button
            type="button"
            className={`icon-btn ${agentOpen ? 'active' : ''}`}
            onClick={() => setAgentOpen((prev) => !prev)}
            title="切换 Agent 面板"
          >
            <Icon name="panel" size={15} />
          </button>
          <span className="titlebar-sep" />
          <div className="traffic">
            <button
              type="button"
              className="t-red"
              title="关闭窗口"
              aria-label="关闭窗口"
              onClick={() => void closeAppWindow()}
            />
            <button
              type="button"
              className="t-yellow"
              title="最小化"
              aria-label="最小化"
              onClick={() => void minimizeAppWindow()}
            />
            <button
              type="button"
              className="t-green"
              title={windowMaximized ? '还原窗口' : '最大化'}
              aria-label={windowMaximized ? '还原窗口' : '最大化'}
              onClick={() => handleToggleMaximizeWindow()}
            />
          </div>
        </div>
      </header>

      <nav className="menubar" aria-label="应用菜单">
        {appMenus.map((menu) => (
          <button
            key={menu.id}
            type="button"
            className={`menubar-item ${appMenu?.id === menu.id ? 'active' : ''}`}
            onClick={(event) => {
              if (appMenu?.id === menu.id) {
                setAppMenu(null);
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              setCtxMenu(null);
              setAppMenu({ id: menu.id, x: rect.left, y: rect.bottom + 2 });
            }}
            onMouseEnter={(event) => {
              if (appMenu && appMenu.id !== menu.id) {
                const rect = event.currentTarget.getBoundingClientRect();
                setAppMenu({ id: menu.id, x: rect.left, y: rect.bottom + 2 });
              }
            }}
          >
            {menu.label}
          </button>
        ))}
        <span className="spacer" />
        <span className="menubar-hint">右键任意区域可使用快捷菜单</span>
      </nav>

      {info?.providerStatus && (info.providerStatus.offline || info.providerStatus.degraded) && (
        <div
          className={`provider-banner ${info.providerStatus.offline ? 'offline' : 'degraded'}`}
          role="alert"
        >
          <Icon name="alert" size={13} />
          <span>
            {tr(info.providerStatus.offline ? 'provider.offline' : 'provider.degraded')}
            {info.providerStatus.message || '模型服务状态异常'}
          </span>
          <span className="spacer" />
          <button type="button" className="ghost-sm" onClick={() => void retryProvider()}>
            {tr('provider.retry')}
          </button>
        </div>
      )}

      <div className="workspace">
        <nav className="activitybar" aria-label="活动栏">
          <div className="activity-top">
            {activityItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`activity-btn ${item.active ? 'active' : ''}`}
                onClick={item.action}
                title={item.label}
              >
                <Icon name={item.icon} size={19} />
                {item.id === 'explorer' && changedList.length > 0 && (
                  <span className="activity-badge">{changedList.length}</span>
                )}
                {item.id === 'git' && gitCount > 0 && (
                  <span className="activity-badge git">{gitCount}</span>
                )}
              </button>
            ))}
          </div>
          <div className="activity-bottom">
            <button
              type="button"
              className="activity-btn"
              title="设置"
              onClick={() => setSettingsOpen(true)}
            >
              <Icon name="settings" size={18} />
            </button>
          </div>
        </nav>

        {sidebarOpen && (
          <aside className="sidebar" style={{ width: sidebarWidth, flexBasis: sidebarWidth }}>
            {sidebarTab === 'explorer' ? (
              <>
                <div className="sidebar-head">
                  <span>资源管理器</span>
                  <div className="sidebar-head-actions">
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="切换工作区目录"
                      onClick={() => setPickerOpen(true)}
                    >
                      <Icon name="folderOpen" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="刷新文件树"
                      onClick={() => void refreshTree()}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                  </div>
                </div>
                <div className="tree-toolbar" title={info?.workspaceRoot}>
                  <span className="workspace-label">
                    <Icon name="folderOpen" size={12} />
                    {workspaceName}
                  </span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="ghost-sm tree-switch-btn"
                    title="切换工作区目录"
                    onClick={() => setPickerOpen(true)}
                  >
                    切换
                  </button>
                </div>
                <div
                  className="tree-scroll"
                  onContextMenu={(event) => {
                    if ((event.target as HTMLElement).closest('.tree-row')) return;
                    openTreeContextMenu(event, null);
                  }}
                >
                  {tree.length === 0 ? (
                    <div className="empty-hint">{treeLoading ? '正在读取工作区…' : '工作区为空'}</div>
                  ) : (
                    <FileTreeView
                      nodes={tree}
                      expanded={expandedDirs}
                      onToggle={toggleDir}
                      onOpen={(path) => void openFile(path)}
                      activeFile={activeFile}
                      changedFiles={changedFiles}
                      selectedPath={selectedTreePath}
                      onSelect={(path) => setSelectedTreePath(path)}
                      onNodeContextMenu={(event, node) => {
                        setSelectedTreePath(node.path);
                        openTreeContextMenu(event, node);
                      }}
                    />
                  )}
                </div>
                <div className="changes-panel">
                  <div className="section-title">
                    <span>
                      AGENT 变更
                      {changedList.length > 0 && <span className="section-count">{changedList.length}</span>}
                    </span>
                    {changedList.length > 0 && (
                      <div className="section-actions">
                        <button type="button" title="撤销最近编辑" onClick={() => void undo(false)}>
                          <Icon name="undo" size={11} />
                        </button>
                        <button type="button" title="撤销全部编辑" onClick={() => void undo(true)}>
                          全部
                        </button>
                      </div>
                    )}
                  </div>
                  {changedList.length === 0 ? (
                    <div className="empty-hint small">暂无变更</div>
                  ) : (
                    changedList.map((file) => (
                      <button
                        key={file}
                        type="button"
                        className={`change-row ${activeFile === file ? 'active' : ''}`}
                        onClick={() => void openFile(file)}
                        onContextMenu={(event) =>
                          openContextMenu(event, [
                            { id: 'open', label: '打开文件', icon: 'file', onSelect: () => void openFile(file) },
                            { sep: true },
                            { id: 'copy-rel', label: '复制相对路径', icon: 'file', onSelect: () => void copyText(file) },
                            { id: 'copy-abs', label: '复制绝对路径', icon: 'file', onSelect: () => void copyText(absPathOf(file)) },
                            {
                              id: 'reveal',
                              label: '在资源管理器中显示',
                              icon: 'folderOpen',
                              onSelect: () => void revealFsEntry(file),
                            },
                          ])
                        }
                        title={file}
                      >
                        <span className="change-dot" />
                        <span className="change-path">{file}</span>
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : sidebarTab === 'search' ? (
              <div className="search-panel">
                <div className="sidebar-head">
                  <span>检索</span>
                  <button
                    type="button"
                    className="icon-btn tiny"
                    title="关闭"
                    onClick={() => setSidebarOpen(false)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
                <div className="search-box">
                  <Icon name="search" size={13} />
                  <input
                    ref={searchInputRef}
                    id="loom-search"
                    name="loom-search"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void runSearch();
                      }
                    }}
                    placeholder="搜索符号、文件或语义描述"
                    spellCheck={false}
                  />
                  {searching && <span className="spinner" />}
                </div>
                <div className="search-meta-row">
                  <span className="meta-chip">
                    <span className="chip-dot accent" />
                    vector {shortVector(info?.search.vector)}
                  </span>
                  <span className="meta-chip">
                    <span className="chip-dot purple" />
                    rerank {info?.search.rerank ?? 'off'}
                  </span>
                  <span className="meta-chip">
                    <span className="chip-dot green" />
                    emb {info?.search.embedding ?? '-'}
                  </span>
                </div>
                {searchResults.length === 0 ? (
                  <div className="search-empty">
                    <p>融合词法、语法结构、调用图与向量语义，再由小模型重排结果。</p>
                    <p className="search-empty-hint">输入符号、文件名或语义描述后按 Enter 检索当前工程。</p>
                  </div>
                ) : (
                  <div className="search-results">
                    <div className="results-head">找到 {searchResults.length} 个相关代码块</div>
                    {searchResults.map((hit, index) => (
                      <button
                        key={`${hit.path}:${hit.startLine}:${index}`}
                        type="button"
                        className="search-hit"
                        onClick={() => void openFile(hit.path, hit.startLine)}
                        onContextMenu={(event) => searchHitMenu(event, hit)}
                      >
                        <div className="hit-head">
                          <span className={`file-glyph small ${fileClass(hit.path)}`}>{fileGlyph(hit.path)}</span>
                          <span className="hit-symbol">{hit.symbol || baseName(hit.path)}</span>
                          <span className="hit-score">{hit.score.toFixed(2)}</span>
                        </div>
                        <div className="hit-path">
                          {hit.path}:{hit.startLine}
                        </div>
                        <div className="hit-reasons">
                          {hit.reason.split('+').map((reason) => (
                            <span key={reason} className={`reason-chip reason-${reason}`}>
                              {reason}
                            </span>
                          ))}
                        </div>
                        <pre className="hit-snippet">{hit.text.split('\n').slice(0, 4).join('\n')}</pre>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : sidebarTab === 'git' ? (
              <div className="git-panel">
                <div className="sidebar-head">
                  <span>源代码管理</span>
                  <div className="head-actions">
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="刷新 Git 状态"
                      onClick={() => void refreshGit()}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="关闭"
                      onClick={() => setSidebarOpen(false)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                </div>
                <div className="git-branch-row" title={info?.workspaceRoot ?? ''}>
                  <Icon name="git" size={13} />
                  <span className="git-branch-name">
                    {gitLoading && !gitStatus ? '读取中…' : gitStatus?.branch ?? '未检测到分支'}
                  </span>
                  {gitLoading && gitStatus && <span className="spinner tiny" />}
                  {gitCount > 0 && <span className="git-count">{gitCount}</span>}
                </div>
                <div className="git-scroll">
                  {!gitStatus ? (
                    <div className="empty-hint">{gitLoading ? '正在读取 Git 状态…' : '尚未读取 Git 状态'}</div>
                  ) : !gitStatus.available ? (
                    <div className="empty-hint">{gitStatus.error ?? '当前工作区不是 Git 仓库'}</div>
                  ) : gitCount === 0 ? (
                    <div className="empty-hint">工作区干净，没有待处理的变更。</div>
                  ) : (
                    [
                      { key: 'staged', title: '暂存的更改', items: gitStagedFiles, forceStaged: true },
                      { key: 'unstaged', title: '更改', items: gitUnstagedFiles, forceStaged: false },
                    ].map((group) =>
                      group.items.length === 0 ? null : (
                        <div key={group.key} className="git-group">
                          <div className="section-title">
                            <span>
                              {group.title}
                              <span className="section-count">{group.items.length}</span>
                            </span>
                          </div>
                          {group.items.map((file) => {
                            const meta = gitStatusMeta(file.status);
                            const expectedStaged =
                              group.forceStaged || (file.staged && !file.unstaged);
                            const active = gitDiff?.path === file.path && gitDiff.staged === expectedStaged;
                            return (
                              <button
                                key={`${group.key}:${file.path}`}
                                type="button"
                                className={`git-file ${active ? 'active' : ''}`}
                                onClick={() => void openGitDiff(file, group.forceStaged)}
                                onContextMenu={(event) => gitFileMenu(event, file, group.forceStaged)}
                                title={`${file.path} · ${meta.label}（${file.code}）`}
                              >
                                <span className={`git-status status-${file.status}`}>{meta.letter}</span>
                                <span className="git-path">{file.path}</span>
                                <span className="git-code">{file.code.trim()}</span>
                              </button>
                            );
                          })}
                        </div>
                      ),
                    )
                  )}
                </div>
                <div className="git-foot">
                  <Icon name="branch" size={11} />
                  点击变更查看与工作区/暂存区的差异
                </div>
              </div>
            ) : (
              <div className="sessions-panel">
                <div className="sidebar-head">
                  <span>会话历史</span>
                  <div className="head-actions">
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="刷新会话"
                      onClick={() => void refreshSessions()}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      title="关闭"
                      onClick={() => setSidebarOpen(false)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                </div>
                <div className="sessions-toolbar">
                  <button
                    type="button"
                    className="btn-primary sm new-session-btn"
                    onClick={() => void createSession()}
                    disabled={!ready || switchingSession}
                    title="新建会话（新会话可与当前任务并行运行）"
                  >
                    <Icon name="plus" size={11} />
                    新建会话
                  </button>
                </div>
                <div className="sessions-scroll">
                  {sessionsLoading && sessions.length === 0 ? (
                    <div className="empty-hint">正在读取会话历史…</div>
                  ) : sessions.length === 0 ? (
                    <div className="empty-hint">暂无历史会话。</div>
                  ) : (
                    sessions.map((session) => {
                      const active = session.id === activeSessionId;
                      return (
                        <div
                          key={session.id}
                          className={`session-row ${active ? 'active' : ''} ${session.busy ? 'running' : ''}`}
                          onContextMenu={(event) => sessionContextMenu(event, session, active)}
                        >
                          <button
                            type="button"
                            className="session-main"
                            onClick={() => {
                              if (!active && !switchingSession) void switchSession(session.id);
                            }}
                            disabled={switchingSession}
                            title={session.busy ? `${session.title}（任务运行中）` : session.title}
                          >
                            <span className="session-dot" />
                            <span className="session-text">
                              <span className="session-title">{session.title}</span>
                              <span className="session-time">
                                {formatSessionTime(session.updatedAt)}
                                {active ? ' · 当前' : ''}
                                {session.busy ? ' · 运行中' : ''}
                              </span>
                            </span>
                          </button>
                          <div className="session-actions">
                            <button
                              type="button"
                              className="session-action"
                              title="重命名会话"
                              onClick={() => void renameSession(session)}
                              disabled={switchingSession}
                            >
                              <Icon name="edit" size={11} />
                            </button>
                            <button
                              type="button"
                              className="session-action danger"
                              title={active ? '当前会话不可删除' : session.busy ? '任务运行中不可删除' : '删除会话'}
                              onClick={() => void deleteSession(session)}
                              disabled={active || session.busy === true || switchingSession}
                            >
                              <Icon name="close" size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
                <div className="sessions-foot">
                  <Icon name="clock" size={11} />
                  会话保存在本机，按最近活跃时间排序
                </div>
              </div>
            )}
          </aside>
        )}
        {sidebarOpen && (
          <div
            className={`panel-resizer ${resizingPanel === 'sidebar' ? 'dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度"
            title="拖拽调整侧边栏宽度"
            onPointerDown={(event) => beginPanelResize('sidebar', event)}
          />
        )}

        <main className="main">
          <section className="editor">
            {gitDiff ? (
              <div className="git-diff-panel">
                <div className="editor-toolbar git-diff-toolbar">
                  <div className="breadcrumbs">
                    <Icon name="diff" size={12} />
                    <span className="crumb">{gitDiff.path}</span>
                    <span className={`git-stage-tag ${gitDiff.staged ? 'staged' : ''}`}>
                      {gitDiff.staged ? '暂存区' : '工作区'}
                    </span>
                  </div>
                  <div className="editor-actions">
                    <button
                      type="button"
                      className="ghost-sm"
                      onClick={() => void openFile(gitDiff.path)}
                    >
                      <Icon name="file" size={11} />
                      打开文件
                    </button>
                    <button
                      type="button"
                      className="ghost-sm"
                      onClick={() => {
                        gitDiffReqRef.current += 1;
                        setGitDiff(null);
                      }}
                    >
                      <Icon name="close" size={11} />
                      关闭
                    </button>
                  </div>
                </div>
                <div className="git-diff-body">
                  {gitDiff.loading ? (
                    <div className="editor-loading">
                      <span className="spinner" />
                      正在读取差异…
                    </div>
                  ) : gitDiff.error ? (
                    <div className="diff-notice error">{gitDiff.error}</div>
                  ) : gitDiff.data?.binary ? (
                    <div className="diff-notice">二进制文件，不展示文本差异。</div>
                  ) : gitDiffRows.length === 0 ? (
                    <div className="diff-notice">没有可展示的文本差异。</div>
                  ) : (
                    <>
                      {gitDiff.data?.truncated && (
                        <div className="diff-notice">差异内容过长，已截断显示。</div>
                      )}
                      <div className="git-diff-view">
                        {gitDiffRows.map((row, index) => (
                          <div key={index} className={`gd-row gd-${row.kind}`}>
                            <span className="gd-no">{row.oldNo}</span>
                            <span className="gd-no">{row.newNo}</span>
                            <span className="gd-sign">
                              {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : row.kind === 'ctx' ? ' ' : ''}
                            </span>
                            <span className="gd-text">{row.text || '\u00a0'}</span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            ) : openTabs.length > 0 ? (
              <>
                <div className="tabs">
                  {openTabs.map((path) => (
                    <div
                      key={path}
                      className={`tab ${activeFile === path ? 'active' : ''}`}
                      onClick={() => void openFile(path)}
                      onContextMenu={(event) => {
                        const others = openTabs.filter((item) => item !== path);
                        openContextMenu(event, [
                          { id: 'close', label: '关闭', icon: 'close', shortcut: 'Ctrl+W', onSelect: () => closeTab(path) },
                          {
                            id: 'close-others',
                            label: '关闭其他标签',
                            disabled: others.length === 0,
                            onSelect: () => {
                              for (const other of others) closeTab(other);
                            },
                          },
                          {
                            id: 'close-all',
                            label: '关闭全部标签',
                            onSelect: () => {
                              for (const item of openTabs) closeTab(item);
                            },
                          },
                          { sep: true },
                          { id: 'copy-rel', label: '复制相对路径', icon: 'file', onSelect: () => void copyText(path) },
                          {
                            id: 'copy-abs',
                            label: '复制绝对路径',
                            icon: 'file',
                            onSelect: () => void copyText(absPathOf(path)),
                          },
                          {
                            id: 'reveal',
                            label: '在资源管理器中显示',
                            icon: 'folderOpen',
                            onSelect: () => void revealFsEntry(path),
                          },
                        ]);
                      }}
                      title={path}
                    >
                      <span className={`file-glyph small ${fileClass(path)}`}>{fileGlyph(path)}</span>
                      <span className="tab-name">{baseName(path)}</span>
                      {drafts[path] !== undefined && drafts[path] !== files[path] && (
                        <span className="tab-dot dirty" title="未保存的修改" />
                      )}
                      {changedFiles[path] && <span className="tab-dot" title="Agent 已修改" />}
                      <button
                        type="button"
                        className="tab-close"
                        onClick={(event) => {
                          event.stopPropagation();
                          closeTab(path);
                        }}
                        title="关闭标签"
                      >
                        <Icon name="close" size={11} />
                      </button>
                    </div>
                  ))}
                </div>
                <div className="editor-toolbar">
                  <div className="breadcrumbs">
                    <span>{workspaceName}</span>
                    {activeFile?.split('/').map((part, index) => (
                      <span key={`${part}-${index}`} className="crumb">
                        <Icon name="chevronRight" size={10} />
                        {part}
                      </span>
                    ))}
                  </div>
                  <div className="editor-actions">
                    {activeFile && inlineEdit && inlineEdit.hunks.length > 0 && (
                      <button
                        type="button"
                        className={`ghost-sm inline-diff-toggle ${showInlineDiff ? 'active' : ''}`}
                        onClick={() => setShowInlineDiff((prev) => !prev)}
                        title="切换内联 diff 审阅"
                      >
                        <Icon name="diff" size={11} />
                        内联 diff
                      </button>
                    )}
                    {activeFile && changedFiles[activeFile] && !activeDirty && (
                      <button type="button" className="ghost-sm" onClick={() => void undo(false)}>
                        <Icon name="undo" size={11} />
                        撤销
                      </button>
                    )}
                  </div>
                </div>
                <div
                  className={`editor-body ${activeFile ? 'editing' : ''}`}
                  onContextMenu={(event) => openEditorContextMenu(event)}
                >
                  {activeFile && files[activeFile] !== undefined ? (
                    showInlineDiff && inlineEdit ? (
                      <InlineDiffView
                        callId={inlineEdit.callId}
                        file={inlineEdit.file}
                        hunks={inlineEdit.hunks}
                        hunkStates={hunkStates}
                        onKeep={keepHunk}
                        onReject={(callId, file, index, hunk) => void rejectHunk(callId, file, index, hunk)}
                      />
                    ) : (
                      <div className="editor-edit">
                        <div className="edit-gutter" ref={gutterRef} aria-hidden="true">
                          {Array.from({ length: draftLineCount }, (_, index) => (
                            <div key={index} className="edit-line-no">
                              {index + 1}
                            </div>
                          ))}
                        </div>
                        <div className="edit-area">
                          <div className="edit-highlight" ref={editHighlightRef} aria-hidden="true">
                            <pre
                              className="edit-highlight-pre"
                              dangerouslySetInnerHTML={{
                                __html: draftHighlighted.length > 0 ? draftHighlighted.join('\n') : '\u00a0',
                              }}
                            />
                          </div>
                          <textarea
                            ref={editorRef}
                            className="edit-textarea"
                            value={draftValue}
                            onChange={(event) => {
                              if (activeFile) updateDraft(activeFile, event.target.value);
                            }}
                            onScroll={(event) => {
                              const target = event.currentTarget;
                              if (gutterRef.current) gutterRef.current.scrollTop = target.scrollTop;
                              if (editHighlightRef.current) {
                                editHighlightRef.current.scrollTop = target.scrollTop;
                                editHighlightRef.current.scrollLeft = target.scrollLeft;
                              }
                            }}
                            onKeyDown={onEditorKeyDown}
                            spellCheck={false}
                            wrap="off"
                            aria-label={`编辑 ${activeFile}`}
                          />
                        </div>
                      </div>
                    )
                  ) : (
                    <div className="editor-loading">
                      <span className="spinner" />
                      正在加载文件…
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="editor-empty">
                <div className="empty-orbit">
                  <div className="empty-logo">
                    <Icon name="sparkle" size={28} />
                  </div>
                </div>
                <h2>
                  Loom <span>Workspace</span>
                </h2>
                <p>AI 原生编码工作区 · 从左侧选择文件，或直接向右侧 Agent 描述任务</p>
                <div className="empty-actions">
                  <button type="button" className="btn-ghost" onClick={focusSearch}>
                    <Icon name="search" size={14} />
                    检索代码
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      setSidebarOpen(true);
                      setSidebarTab('explorer');
                    }}
                  >
                    <Icon name="explorer" size={14} />
                    浏览文件
                  </button>
                </div>
                <div className="shortcut-grid">
                  <div>
                    <kbd>Ctrl K</kbd>
                    <span>全局检索</span>
                  </div>
                  <div>
                    <kbd>Enter</kbd>
                    <span>发送消息</span>
                  </div>
                  <div>
                    <kbd>Shift Enter</kbd>
                    <span>换行</span>
                  </div>
                  <div>
                    <kbd>Ctrl J</kbd>
                    <span>底部面板</span>
                  </div>
                </div>
              </div>
            )}
          </section>

          {bottomOpen && (
            <section className={`bottom-panel ${bottomTab === 'terminal' ? 'terminal-active' : ''}`}>
              <div className="bottom-tabs">
                <button
                  type="button"
                  className={bottomTab === 'terminal' ? 'active' : ''}
                  onClick={() => setBottomTab('terminal')}
                >
                  终端
                </button>
                <button
                  type="button"
                  className={bottomTab === 'output' ? 'active' : ''}
                  onClick={() => setBottomTab('output')}
                >
                  输出
                </button>
                <button
                  type="button"
                  className={bottomTab === 'problems' ? 'active' : ''}
                  onClick={() => setBottomTab('problems')}
                >
                  问题
                  {problems.length > 0 && <span className="count-badge">{problems.length}</span>}
                </button>
                <span className="spacer" />
                <button
                  type="button"
                  className="icon-btn tiny"
                  onClick={() => setBottomOpen(false)}
                  title="关闭面板"
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
              <div className={`bottom-body ${bottomTab === 'terminal' ? 'terminal-body' : ''}`}>
                {bottomTab === 'terminal' && (
                  <Suspense fallback={<div className="panel-empty">正在加载终端…</div>}>
                    <TerminalPanel
                      fontSize={uiPrefs.terminalFontSize}
                      themeKey={uiPrefs.theme}
                      accentColor={uiPrefs.accentColor}
                    />
                  </Suspense>
                )}
                {bottomTab === 'output' &&
                  (outputDigest.length === 0 ? (
                    <div className="panel-empty">暂无可展示的重点内容。</div>
                  ) : (
                    <div className="output-digest">
                      <MarkdownContent text={outputDigest} />
                    </div>
                  ))}
                {bottomTab === 'problems' &&
                  (problems.length === 0 ? (
                    <div className="panel-empty">没有发现错误或失败的工具调用。</div>
                  ) : (
                    <div className="problems-view">
                      {problems.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          className={`problem-row ${item.file ? 'clickable' : ''}`}
                          title={item.file ? `打开 ${item.file}` : '点击复制错误详情'}
                          onClick={() => {
                            if (item.file) void openFile(item.file, item.line);
                            else void copyText(item.detail, '已复制错误详情');
                          }}
                        >
                          <Icon name="alert" size={13} />
                          <span className="problem-title">{item.title}</span>
                          <span className="problem-detail">{item.detail}</span>
                          {item.file && <span className="problem-file">{item.file}</span>}
                        </button>
                      ))}
                    </div>
                  ))}
              </div>
            </section>
          )}
        </main>

        {agentOpen && (
          <>
            <div
              className={`panel-resizer ${resizingPanel === 'agent' ? 'dragging' : ''}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="调整对话面板宽度"
              title="拖拽调整对话面板宽度"
              onPointerDown={(event) => beginPanelResize('agent', event)}
            />
            <aside className="agent" style={{ width: agentWidth, flexBasis: agentWidth }}>
            <div className="agent-header">
              <div className="agent-brand">
                <span className="agent-logo">
                  <Icon name="sparkle" size={12} />
                </span>
                <span>Loom Agent</span>
              </div>
              <button
                type="button"
                className="icon-btn tiny"
                onClick={() => setAgentOpen(false)}
                title="收起面板"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
            <div className="agent-context">
              <span className="context-pill" title={info?.workspaceRoot}>
                <Icon name="folder" size={11} />
                {workspaceName}
              </span>
              <span className="context-pill" title={selectedAgent.description || selectedAgent.name}>
                <Icon name="sparkle" size={11} />
                {selectedAgent.name}
              </span>
              <span className="context-pill">
                <Icon name="code" size={11} />
                {info?.provider ?? '连接中'}
              </span>
              <span
                className={`state-pill state-${displayState}`}
                role="status"
                aria-live="polite"
                data-state={displayState}
                title={`会话状态：${displayStateText}`}
              >
                <span className="dot" />
                {displayStateText}
              </span>
            </div>

            <div
              className="chat-scroll"
              ref={chatScrollRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
            >
              {chatCards.length === 0 ? (
                <div className="chat-welcome">
                  <div className="welcome-mark">
                    <Icon name="sparkle" size={20} />
                  </div>
                  <h3>今天想构建什么？</h3>
                  <p>我可以检索整个代码库、解释实现、修改代码并运行校验。</p>
                  <div className="suggestion-list">
                    {suggestions.map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        onClick={() => {
                          composerRef.current?.setText(suggestion);
                          requestAnimationFrame(() => composerRef.current?.focus());
                        }}
                      >
                        <span>{suggestion}</span>
                        <Icon name="arrowUp" size={12} />
                      </button>
                    ))}
                  </div>
                  <div className="welcome-hint">
                    <span className="pulse-dot" />
                    检索增强已启用：{shortVector(info?.search.vector)} · rerank {info?.search.rerank ?? 'off'} · 摘要{' '}
                    {info?.summaryModel ?? 'off'}
                  </div>
                </div>
              ) : (
                (() => {
                  const hiddenCount = Math.max(0, chatEntries.length - visibleCardLimit);
                  const visibleEntries =
                    hiddenCount > 0 ? chatEntries.slice(-visibleCardLimit) : chatEntries;
                  return (
                    <>
                      {(hiddenCount > 0 || historyHasMore) && (
                        <div className="chat-history-fold">
                          <button
                            type="button"
                            className="ghost-sm"
                            disabled={historyLoading}
                            onClick={() => {
                              if (hiddenCount > 0) {
                                setVisibleCardLimit((prev) => Math.min(chatEntries.length, prev + 80));
                              } else {
                                void loadOlderHistory();
                              }
                            }}
                          >
                            {historyLoading
                              ? '正在加载历史…'
                              : hiddenCount > 0
                                ? `加载更早消息（已折叠 ${hiddenCount} 条）`
                                : '加载更早历史记录'}
                          </button>
                        </div>
                      )}
                      {visibleEntries.map((entry) =>
                        entry.type === 'turn'
                          ? renderTurnGroup(entry)
                          : renderCard(entry.card, entry.index),
                      )}
                      {pendingThinking && <ThinkingNode key="pending-think" text="" live />}
                    </>
                  );
                })()
              )}
              <div ref={chatEndRef} />
            </div>

            {notice && (
              <div className="notice-bar">
                <Icon name="alert" size={13} />
                <span>{notice}</span>
                <button type="button" className="icon-btn tiny" onClick={() => setNotice(null)} title="关闭提示">
                  <Icon name="close" size={11} />
                </button>
              </div>
            )}

            <div className="composer-wrap">
              {showBudgetDetails && (
                <div className="budget-details">
                  <div className="budget-details-head">
                    <span>上下文构成（估算 tokens）</span>
                    <button
                      type="button"
                      className="icon-btn tiny"
                      onClick={() => setShowBudgetDetails(false)}
                      title="关闭"
                    >
                      <Icon name="close" size={10} />
                    </button>
                  </div>
                  {Object.entries(budget.breakdown)
                    .filter(([, value]) => value > 0)
                    .map(([key, value]) => (
                      <div key={key} className="budget-row">
                        <span>{budgetSectionLabel(key)}</span>
                        <span>{value} tok</span>
                      </div>
                    ))}
                  {Object.values(budget.breakdown).every((value) => value <= 0) && (
                    <div className="budget-row">
                      <span>暂无装配数据，发送消息后显示</span>
                      <span>-</span>
                    </div>
                  )}
                  <div className="budget-row">
                    <span>合计</span>
                    <span>
                      {budget.used} / {budget.limit || '-'} tok
                    </span>
                  </div>
                  <div className="budget-row">
                    <span>会话累计用量</span>
                    <span>
                      {formatTokenCount(usageStats.inputTokens)} in / {formatTokenCount(usageStats.outputTokens)} out
                    </span>
                  </div>
                  <div className="budget-row">
                    <span>费用估算</span>
                    <span>{usageStats.hasPricing ? formatCost(usageStats.cost) : '未配置单价'}</span>
                  </div>
                  {usageStats.groups.map((group) => (
                    <div className="budget-row" key={group.label}>
                      <span>{group.label}</span>
                      <span>
                        {formatTokenCount(group.totalTokens)} tok
                        {usageStats.hasPricing ? ` · ${formatCost(group.cost)}` : ''}
                      </span>
                    </div>
                  ))}
                  <div className="budget-row">
                    <span>Token 配额</span>
                    <span>
                      {quota.maxTokens > 0
                        ? `${formatTokenCount(usageStats.totalTokens)} / ${formatTokenCount(quota.maxTokens)} (${quotaTokenPct ?? 0}%)`
                        : '不限'}
                    </span>
                  </div>
                  {quota.maxToolCalls > 0 && (
                    <div className="budget-row">
                      <span>工具调用配额</span>
                      <span>
                        {usageStats.toolCalls} / {quota.maxToolCalls} 次
                      </span>
                    </div>
                  )}
                </div>
              )}
              {changeRows.length > 0 && (
                <div className={`change-combo ${changeMenuOpen ? 'open' : ''}`}>
                  <button
                    type="button"
                    className="change-combo-trigger"
                    onClick={() => setChangeMenuOpen((prev) => !prev)}
                    aria-haspopup="listbox"
                    aria-expanded={changeMenuOpen}
                    title="展开或收起修改记录，点击记录可跳转到右侧编辑器对应行"
                  >
                    <Icon name="diff" size={12} />
                    <span className="change-combo-title">{changeRows.length} 个文件已更改</span>
                    <span className="change-combo-totals">
                      <span className="add">+{changeTotals.added}</span>
                      <span className="del">-{changeTotals.deleted}</span>
                    </span>
                    <Icon name="chevronDown" size={11} className="change-combo-chevron" />
                  </button>
                  {changeMenuOpen && (
                    <>
                      <div className="change-combo-panel" role="listbox" aria-label="修改记录">
                        {changeRows.map((row) => (
                          <div
                            key={row.file}
                            role="option"
                            className="change-combo-row"
                            onContextMenu={(event) => openChangeRowMenu(event, row)}
                          >
                            <button
                              type="button"
                              className="change-combo-row-main"
                              onClick={() => jumpToChangeRecord(row)}
                              title={`跳转到 ${row.file} 第 ${row.line} 行`}
                            >
                              <span className={`file-glyph change-combo-icon ${fileClass(row.file)}`}>
                                {fileGlyph(row.file)}
                              </span>
                              <span className="change-combo-file">{baseName(row.file)}</span>
                              <span className="change-combo-path">{dirOf(row.file)}</span>
                              <span className="change-combo-stats">
                                <span className="add">+{row.added}</span>
                                <span className="del">-{row.deleted}</span>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="change-combo-more"
                              onClick={(event) => {
                                event.stopPropagation();
                                openChangeRowMenu(event, row);
                              }}
                              title="同意 / 拒绝"
                              aria-label={`${baseName(row.file)} 更多操作`}
                            >
                              <Icon name="more" size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                      <div className="change-combo-foot">
                        <span className="change-combo-pending">
                          <Icon name="diff" size={11} />
                          {changeRows.length} 个文件待审
                        </span>
                        <div className="change-combo-foot-actions">
                          <button
                            type="button"
                            className="ghost-sm"
                            onClick={() => void rejectAllChangeRows()}
                          >
                            全部拒绝
                          </button>
                          <button
                            type="button"
                            className="btn-primary sm"
                            onClick={() => void acceptAllChangeRows()}
                          >
                            全部保留
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}
              {accessMenuOpen && (
                <div className="access-panel" role="dialog" aria-label="访问权限设置">
                  <div className="access-popover-head">
                    <span className="access-popover-title">如何批准 Agent 的操作？</span>
                    <div className="access-panel-actions">
                      <button
                        type="button"
                        className="access-learn"
                        onClick={() => {
                          setAccessMenuOpen(false);
                          setSettingsOpen(true);
                        }}
                      >
                        了解更多
                      </button>
                      <button
                        type="button"
                        className="icon-btn tiny"
                        title="关闭"
                        onClick={() => setAccessMenuOpen(false)}
                      >
                        <Icon name="close" size={11} />
                      </button>
                    </div>
                  </div>
                  <div className="access-options">
                    {ACCESS_MODE_OPTIONS.map((option) => {
                      const selected = accessMode === option.mode;
                      return (
                        <button
                          key={option.mode}
                          type="button"
                          className={`access-option access-option-${option.mode} ${selected ? 'selected' : ''}`}
                          onClick={() => void changeAccessMode(option.mode)}
                          aria-pressed={selected}
                        >
                          <span className="access-option-text">
                            <strong>{option.label}</strong>
                            <span>{option.description}</span>
                          </span>
                          {selected && (
                            <span className="access-option-check">
                              <Icon name="check" size={14} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {visibleQueue.length > 0 && (
                <div className="composer-queue" role="list" aria-label="待发送队列">
                  <div className="composer-queue-head">
                    <Icon name="clock" size={11} />
                    <span>待发送队列（{visibleQueue.length}）· 当前任务结束后自动发送</span>
                  </div>
                  {visibleQueue.map((item, index) => (
                    <div key={item.id} className="composer-queue-item" role="listitem">
                      <span className="composer-queue-index">{index + 1}</span>
                      <span className="composer-queue-text" title={item.text}>
                        {item.text}
                      </span>
                      <button
                        type="button"
                        className="icon-btn tiny"
                        title="从队列移除"
                        onClick={() => removeQueued(item.id)}
                      >
                        <Icon name="close" size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="composer" onContextMenu={(event) => composerContextMenu(event)}>
                <ComposerEditor
                  ref={composerRef}
                  placeholder={tr('composer.placeholder', { mode: selectedAgent.name })}
                  filePaths={filePaths}
                  recentFiles={recentFiles}
                  skills={skills}
                  mcpServers={mcpServers}
                  symbolOptions={workspaceSymbols}
                  onImageFile={attachImageFile}
                  onChange={handleComposerChange}
                  onSubmit={() => void send()}
                />
                {(prompt.trim().length > 0 || composerBlocks.length > 0 || busy) && (
                  <div className="composer-status" role="status">
                    <span className="draft-token-chip" title="按字符粗估的草稿 tokens">
                      草稿 ≈ {draftTokens} tokens
                    </span>
                    {busy && <span className="draft-status-chip info">运行中 · Enter 将加入待发送队列</span>}
                    {composerInsights.map((chip) => (
                      <span key={chip.key} className={`draft-status-chip ${chip.tone}`}>
                        {chip.label}
                      </span>
                    ))}
                  </div>
                )}
                <div className="composer-bar">
                  <div className="composer-left">
                    <span className="context-chip" title="当前工作区上下文">
                      <span className="chip-dot accent" />
                      @workspace
                    </span>
                    <button
                      type="button"
                      className="icon-btn tiny composer-image-btn"
                      title={
                        info?.vision === false
                          ? '添加图片（当前模型不支持图像输入，仅作为附件记录）；也可直接粘贴截图'
                          : '添加图片（支持直接粘贴截图）'
                      }
                      onClick={() => imageInputRef.current?.click()}
                    >
                      <Icon name="file" size={12} />
                    </button>
                    <input
                      ref={imageInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      style={{ display: 'none' }}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file) void attachImageAndInsert(file);
                      }}
                    />
                    <div className="access-control">
                      <button
                        type="button"
                        className={`access-chip access-${accessMode}`}
                        onClick={() => setAccessMenuOpen((prev) => !prev)}
                        title="访问权限设置"
                        aria-haspopup="dialog"
                        aria-expanded={accessMenuOpen}
                        data-access-mode={accessMode}
                      >
                        <Icon name="shield" size={11} />
                        {accessModeLabel(accessMode)}
                        <Icon name="chevronDown" size={10} />
                      </button>
                    </div>
                    <button
                      type="button"
                      className="mode-chip"
                      disabled={busy}
                      title={selectedAgent.description || '选择智能体'}
                      onClick={(event) => {
                        const items: ContextMenuItem[] = agents.map((agent) => ({
                          id: `agent-${agent.id}`,
                          label: agent.id === selectedAgent.id ? `${agent.name} ✓` : agent.name,
                          onSelect: () => {
                            agentSelectionTouchedRef.current = true;
                            setSelectedAgentId(agent.id);
                          },
                        }));
                        items.push(
                          { sep: true },
                          {
                            id: 'manage-agents',
                            label: '管理智能体…',
                            icon: 'settings',
                            onSelect: () => setSettingsOpen(true),
                          },
                        );
                        openContextMenu(event, items);
                      }}
                    >
                      {selectedAgent.name}
                      <Icon name="chevronDown" size={10} />
                    </button>
                  </div>
                  <div className="composer-right">
                    {info?.canResume && !busy && (
                      <button type="button" className="ghost-sm" onClick={() => void resume()}>
                        <Icon name="refresh" size={11} />
                        恢复
                      </button>
                    )}
                    <button
                      type="button"
                      className={`usage-chip ${quotaTokenPct !== null && quotaTokenPct >= 85 ? 'warn' : ''}`}
                      onClick={() => setShowBudgetDetails((prev) => !prev)}
                      title="会话 Token 用量、费用估算与配额（点击查看详情）"
                    >
                      <span>{formatTokenCount(usageStats.totalTokens)} tok</span>
                      {usageStats.hasPricing && (
                        <>
                          <span className="usage-sep">·</span>
                          <span>{formatCost(usageStats.cost)}</span>
                        </>
                      )}
                      {quotaTokenPct !== null && (
                        <>
                          <span className="usage-sep">·</span>
                          <span>配额 {quotaTokenPct}%</span>
                        </>
                      )}
                    </button>
                    <TokenRing
                      used={budget.used}
                      limit={budget.limit}
                      onClick={() => setShowBudgetDetails((prev) => !prev)}
                    />
                    {busy ? (
                      <button
                        type="button"
                        className="send-btn stop"
                        data-state="running"
                        onClick={() => void stop()}
                        title="停止任务"
                        aria-label="停止任务"
                      >
                        <Icon name="stop" size={13} />
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`send-btn ${canSend ? 'ready' : 'idle'}`}
                        data-state={canSend ? 'ready' : 'default'}
                        onClick={() => void send()}
                        disabled={!canSend}
                        title={canSend ? '发送 (Enter)' : '输入内容后可发送'}
                        aria-label={canSend ? '发送消息' : '请输入内容后发送'}
                      >
                        <Icon name="send" size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <div className="composer-foot">{tr('composer.footer')}</div>
            </div>
          </aside>
          </>
        )}
      </div>

      <footer className="statusbar">
        <div className="status-left">
          <button
            type="button"
            className="status-item status-btn"
            title="切换到源代码管理"
            onClick={() => {
              setSidebarOpen(true);
              setSidebarTab('git');
              void refreshGit();
            }}
          >
            <Icon name="branch" size={12} />
            {gitStatus?.branch ?? '未检测分支'}
          </button>
          <span className="status-item" title={info?.workspaceRoot ?? ''}>
            <Icon name="folder" size={11} />
            {workspaceName}
          </span>
          {notice ? (
            <span className="status-item error" title={notice}>
              <Icon name="alert" size={11} />
              {notice}
            </span>
          ) : (
            <span className="status-item">{tr('app.bridgeConnected')}</span>
          )}
        </div>
        <div className="status-right">
          <span className="status-item" title="沙箱档位">
            {tr('app.sandbox')} {info?.sandbox ?? '-'}
          </span>
          <span className="status-item" title={`向量库 ${info?.search.vector ?? '-'}`}>
            <Icon name="database" size={11} />
            {shortVector(info?.search.vector)}
          </span>
          <span className="status-item" title={`rerank 模型 ${info?.search.rerank ?? 'off'}`}>
            rerank {info?.search.rerank ?? 'off'}
          </span>
          <span className="status-item" title={`embedding ${info?.search.embedding ?? '-'}`}>
            emb {info?.search.embedding ?? '-'}
          </span>
          <span className="status-item" title="摘要模型">
            摘要 {info?.summaryModel ?? 'off'}
          </span>
          {activeFile && (
            <span className="status-item" title={`当前文件类型：${fileLanguage(activeFile)}`}>
              {fileLanguage(activeFile)}
            </span>
          )}
          <button
            type="button"
            className="status-item status-btn"
            onClick={() => {
              setBottomOpen(true);
              setBottomTab('terminal');
            }}
          >
            <Icon name="terminal" size={11} />
            终端
          </button>
        </div>
      </footer>
      {settingsOpen && (
        <SettingsPanel
          uiPrefs={uiPrefs}
          onApplyUiPrefs={(next) => {
            applyTheme(next.theme, next.accentColor);
            setUiPrefs(next);
            saveUiPrefs(next);
          }}
          onSaved={() => {
            void loadAgentSettings();
            void loadBlockSources();
          }}
          onClose={() => {
            setSettingsOpen(false);
            void loadAgentSettings();
          }}
        />
      )}
      {governanceOpen && <GovernancePanel onClose={() => setGovernanceOpen(false)} />}
      <DirectoryPicker
        open={pickerOpen}
        current={info?.workspaceRoot}
        onClose={() => setPickerOpen(false)}
        onSelect={switchWorkspace}
      />
      {helpDialog && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setHelpDialog(null);
          }}
        >
          <div className="help-dialog" role="dialog" aria-modal="true" aria-label={helpDialog === 'shortcuts' ? '快捷键说明' : '关于 Loom'}>
            <div className="dir-picker-head">
              <span className="dir-picker-title">
                <Icon name={helpDialog === 'shortcuts' ? 'command' : 'sparkle'} size={14} />
                {helpDialog === 'shortcuts' ? '快捷键说明' : '关于 Loom'}
              </span>
              <button type="button" className="icon-btn tiny" onClick={() => setHelpDialog(null)} title="关闭">
                <Icon name="close" size={12} />
              </button>
            </div>
            {helpDialog === 'shortcuts' ? (
              <div className="help-body">
                {[
                  ['Ctrl + Shift + N', '新建会话'],
                  ['Ctrl + K', '检索代码'],
                  ['Ctrl + B', '切换侧栏'],
                  ['Ctrl + J', '切换底部面板'],
                  ['Ctrl + L', '聚焦输入框'],
                  ['Ctrl + S', '保存当前编辑文件'],
                  ['Ctrl + W', '关闭当前标签'],
                  ['Ctrl + Shift + Enter', '接受全部变更'],
                  ['F2', '重命名选中的文件/目录'],
                  ['Delete', '删除选中的文件/目录'],
                  ['F5', '刷新文件树与 Git 状态'],
                  ['Esc', '关闭菜单 / 停止运行中的任务'],
                  ['Enter / Shift + Enter', '发送消息 / 换行（输入框）'],
                  ['/ 或 @', '在输入框中插入文件、Skill、MCP 块'],
                ].map(([key, desc]) => (
                  <div key={key} className="help-row">
                    <kbd>{key}</kbd>
                    <span>{desc}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="help-body">
                <div className="help-about-title">Loom · Coding Agent</div>
                <p className="help-about-text">
                  本地优先的 AI 编码工作台：文件检索、受控编辑、审批门、终端、MCP 工具、Skill 预加载与可审计运行记录。
                </p>
                <div className="help-row">
                  <kbd>工作区</kbd>
                  <span>{info?.workspaceRoot ?? '-'}</span>
                </div>
                <div className="help-row">
                  <kbd>沙箱</kbd>
                  <span>{info?.sandbox ?? '-'}</span>
                </div>
                <div className="help-row">
                  <kbd>模型</kbd>
                  <span>{info?.provider ?? '-'}</span>
                </div>
                <div className="help-row">
                  <kbd>账号</kbd>
                  <span>{authStatus?.username ?? '-'}</span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      <ContextMenu
        menu={
          appMenu
            ? { x: appMenu.x, y: appMenu.y, items: appMenus.find((menu) => menu.id === appMenu.id)?.items ?? [] }
            : ctxMenu
        }
        onClose={() => {
          setAppMenu(null);
          setCtxMenu(null);
        }}
      />
      <AppDialogHost />
    </div>
  );
}
