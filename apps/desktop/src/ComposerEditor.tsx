import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  buildComposerPayload,
  type ComposerPayload,
  type InputSegment,
  type UserBlockKind,
} from '../shared/input-blocks';

export type BlockKind = UserBlockKind;

export interface SkillOption {
  name: string;
  description?: string;
}

export interface McpOption {
  name: string;
  transport?: string;
  connected?: boolean;
  tools?: number;
  error?: string;
}

export interface SymbolOption {
  name: string;
  path?: string;
  kind?: string;
  startLine?: number;
}

export interface ComposerEditorHandle {
  focus: () => void;
  clear: () => void;
  setText: (text: string) => void;
  /** 在光标处插入不可编辑块（如上传完成的图片）。 */
  insertBlock: (kind: BlockKind, value: string, label: string) => void;
  /** 导出结构化输入（文本段 + 文件/Skill/MCP/图片块），用于提交任务。 */
  getPayload: () => ComposerPayload;
}

interface ComposerEditorProps {
  disabled?: boolean;
  placeholder: string;
  filePaths: string[];
  recentFiles?: string[];
  skills: SkillOption[];
  mcpServers: McpOption[];
  symbolOptions?: SymbolOption[];
  /** 粘贴/截图/拖拽附件上传回调；返回附件 ID、展示标签与块类型后插入对应块。 */
  onImageFile?: (
    file: File,
  ) => Promise<{ id: string; label: string; kind?: 'image' | 'attachment' } | null>;
  onChange: (text: string, payload: ComposerPayload) => void;
  onSubmit: () => void;
}

type TriggerChar = '/' | '@' | '#';

interface TriggerMatch {
  trigger: TriggerChar;
  query: string;
}

type SlashItemKind = BlockKind | 'command' | 'symbol';

interface SlashItem {
  key: string;
  kind: SlashItemKind;
  value: string;
  label: string;
  hint: string;
}

interface SlashSection {
  key: string;
  title: string;
  items: SlashItem[];
  empty: string;
}

const COMMAND_ITEMS: SlashItem[] = [
  { key: 'cmd:clear', kind: 'command', value: '/clear', label: '/clear', hint: '新建会话，清空当前对话上下文' },
  { key: 'cmd:compact', kind: 'command', value: '/compact', label: '/compact', hint: '压缩较早的上下文为结构化摘要' },
  { key: 'cmd:retry', kind: 'command', value: '/retry', label: '/retry', hint: '重新发送上一条用户消息' },
];

/** 模糊匹配：支持子序列、前缀与路径边界加分；不匹配返回 null。 */
function fuzzyScore(query: string, target: string): number | null {
  const q = query.trim().toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) return 0;
  const direct = t.indexOf(q);
  if (direct >= 0) {
    const base = t.split(/[\\/]/).pop() ?? t;
    let score = 100 - Math.min(40, direct);
    if (direct === 0) score += 20;
    if (base.startsWith(q)) score += 30;
    return score;
  }
  let qi = 0;
  let score = 0;
  let last = -1;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    score += 5;
    if (ti === last + 1) {
      streak++;
      score += Math.min(10, streak * 3);
    } else {
      streak = 0;
    }
    if (ti === 0 || /[\\/._-]/.test(t[ti - 1] ?? '')) score += 6;
    last = ti;
    qi++;
  }
  return qi === q.length ? score : null;
}

function collectSegments(root: HTMLElement): InputSegment[] {
  const raw: InputSegment[] = [];
  const pushText = (text: string): void => {
    if (text.length === 0) return;
    const last = raw.at(-1);
    if (last?.type === 'text') last.text += text;
    else raw.push({ type: 'text', text });
  };
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pushText((node.textContent ?? '').replace(/\u200b/g, ''));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const kind = el.dataset.blockKind as BlockKind | undefined;
    if (kind) {
      const value = el.dataset.blockValue ?? '';
      const label = el.dataset.blockLabel;
      raw.push({ type: 'block', kind, value, ...(label ? { label } : {}) });
      return;
    }
    if (el.tagName === 'BR') {
      pushText('\n');
      return;
    }
    el.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  const segments: InputSegment[] = [];
  for (const segment of raw) {
    if (segment.type === 'block') {
      segments.push(segment);
      continue;
    }
    const text = segment.text.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n');
    if (text.length === 0) continue;
    const last = segments.at(-1);
    if (last?.type === 'text') last.text += text;
    else segments.push({ type: 'text', text });
  }
  return segments;
}

function serializeEditor(root: HTMLElement): string {
  return buildComposerPayload(collectSegments(root)).text;
}

function buildPayload(root: HTMLElement): ComposerPayload {
  return buildComposerPayload(collectSegments(root));
}

function textBeforeCaret(root: HTMLElement): string {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return '';
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return '';
  const pre = range.cloneRange();
  pre.selectNodeContents(root);
  pre.setEnd(range.startContainer, range.startOffset);
  return pre.toString();
}

function detectTrigger(root: HTMLElement): TriggerMatch | null {
  const before = textBeforeCaret(root);
  // `#` 符号补全
  const hashMatch = /#([^\s#@]*)$/.exec(before);
  if (hashMatch) {
    const hashPrev = hashMatch.index > 0 ? (before[hashMatch.index - 1] ?? '') : '';
    if (!/[A-Za-z0-9_$]/.test(hashPrev)) {
      return { trigger: '#', query: hashMatch[1] ?? '' };
    }
  }
  // 支持含空格路径：@ 查询允许包含空格（当前行内、限制长度），由菜单过滤结果决定是否展示。
  const lineStart = before.lastIndexOf('\n') + 1;
  const linePrefix = before.slice(lineStart);
  const atIndex = linePrefix.lastIndexOf('@');
  if (atIndex >= 0) {
    const prev = atIndex > 0 ? (linePrefix[atIndex - 1] ?? '') : '';
    if (!/[A-Za-z0-9._%+-]/.test(prev)) {
      const rawQuery = linePrefix.slice(atIndex + 1);
      if (rawQuery.length <= 120 && !/[#\r\n]/.test(rawQuery)) {
        return { trigger: '@', query: rawQuery };
      }
    }
  }
  const slashMatch = /\/([^\s/@#]*)$/.exec(before);
  if (slashMatch) {
    const prev = slashMatch.index > 0 ? (before[slashMatch.index - 1] ?? '') : '';
    // 路径（src/auth）里的 / 不触发块菜单；中文或空白后可触发。
    if (!/[A-Za-z0-9._/\\-]/.test(prev)) {
      return { trigger: '/', query: slashMatch[1] ?? '' };
    }
  }
  return null;
}

function insertTextAtCaret(text: string): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  const after = document.createRange();
  after.setStartAfter(node);
  after.collapse(true);
  sel.removeAllRanges();
  sel.addRange(after);
}

function createBlockChip(kind: BlockKind, value: string, label: string): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = `inline-block-chip kind-${kind}`;
  chip.setAttribute('contenteditable', 'false');
  chip.dataset.blockKind = kind;
  chip.dataset.blockValue = value;
  chip.dataset.blockLabel = label;
  chip.textContent = label;
  return chip;
}

/** 删除光标前 marker（如 "/a" 或 "@auth"），用于把触发文本替换为块。 */
function deleteBeforeCaret(sel: Selection, root: HTMLElement, marker: string): void {
  const count = marker.length;
  const range = sel.getRangeAt(0);
  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    const text = range.startContainer.textContent ?? '';
    const startOffset = range.startOffset - count;
    if (startOffset >= 0 && text.slice(startOffset, range.startOffset) === marker) {
      const del = document.createRange();
      del.setStart(range.startContainer, startOffset);
      del.setEnd(range.startContainer, range.startOffset);
      del.deleteContents();
      const collapsed = document.createRange();
      collapsed.setStart(range.startContainer, startOffset);
      collapsed.collapse(true);
      sel.removeAllRanges();
      sel.addRange(collapsed);
      return;
    }
  }
  const modifiable = sel as unknown as { modify?: (alter: string, direction: string, granularity: string) => void };
  if (typeof modifiable.modify === 'function') {
    for (let i = 0; i < count; i++) modifiable.modify('extend', 'backward', 'character');
    sel.deleteFromDocument();
    return;
  }
  // 兜底：把整个编辑器内容尾部去掉 marker，避免残留触发字符。
  const text = serializeEditor(root);
  root.textContent = text.endsWith(marker) ? text.slice(0, -count) : text;
  const end = document.createRange();
  end.selectNodeContents(root);
  end.collapse(false);
  sel.removeAllRanges();
  sel.addRange(end);
}

/** 输入框块编辑器：文件 / Skill / MCP 以不可编辑行内块呈现，输入 / 或 @ 触发下拉菜单。 */
export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(
  {
    disabled = false,
    placeholder,
    filePaths,
    recentFiles,
    skills,
    mcpServers,
    symbolOptions,
    onImageFile,
    onChange,
    onSubmit,
  },
  ref,
) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const dismissedRef = useRef<string | null>(null);
  // I-08 自定义撤销/重做栈：以 DOM 快照避免块插入与浏览器原生撤销冲突。
  const historyRef = useRef<{ stack: string[]; index: number; timer: number | null; restoring: boolean }>({
    stack: [],
    index: -1,
    timer: null,
    restoring: false,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  const [trigger, setTrigger] = useState<TriggerChar>('/');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const sections = useMemo<SlashSection[]>(() => {
    const q = query.trim();
    const result: SlashSection[] = [];
    const recentRank = new Map<string, number>();
    (recentFiles ?? []).forEach((file, index) => recentRank.set(file, index));
    const rankFiles = (limitEmpty: number, limitTyped: number): SlashItem[] => {
      const scored: Array<{ file: string; score: number }> = [];
      for (const filePath of filePaths) {
        const score = q.length === 0 ? 0 : fuzzyScore(q, filePath);
        if (score === null) continue;
        const boost = recentRank.has(filePath) ? 60 - Math.min(40, recentRank.get(filePath) ?? 0) : 0;
        scored.push({ file: filePath, score: score + boost });
      }
      scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
      const limit = q.length === 0 ? limitEmpty : limitTyped;
      return scored.slice(0, limit).map(({ file }) => ({
        key: `file:${file}`,
        kind: 'file',
        value: file,
        label: file,
        hint: recentRank.has(file) ? '文件 · 最近使用' : '文件',
      }));
    };
    if (trigger === '#') {
      const ranked = (symbolOptions ?? [])
        .map((symbol) => {
          if (q.length === 0) return { symbol, score: 0 };
          const nameScore = fuzzyScore(q, symbol.name);
          const pathScore = symbol.path ? fuzzyScore(q, symbol.path) : null;
          if (nameScore === null && pathScore === null) return null;
          return { symbol, score: (nameScore ?? 0) + (pathScore ?? 0) * 0.1 };
        })
        .filter((item): item is { symbol: SymbolOption; score: number } => item !== null)
        .sort((a, b) => b.score - a.score || a.symbol.name.localeCompare(b.symbol.name));
      const items: SlashItem[] = ranked
        .slice(0, q.length === 0 ? 12 : 20)
        .map(({ symbol }) => ({
          key: `symbol:${symbol.name}`,
          kind: 'symbol',
          value: symbol.name,
          label: `#${symbol.name}`,
          hint: `${symbol.kind ?? 'symbol'}${symbol.path ? ` · ${symbol.path}:${symbol.startLine ?? 1}` : ''}`,
        }));
      result.push({
        key: 'symbol',
        title: '符号',
        items,
        empty: '未找到匹配符号（输入 # 可按名称补全）',
      });
      return result;
    }
    if (trigger === '/') {
      const commandItems = COMMAND_ITEMS.filter((item) => {
        if (q.length === 0) return true;
        return fuzzyScore(q, item.value.slice(1)) !== null || fuzzyScore(q, item.hint) !== null;
      });
      if (commandItems.length > 0) {
        result.push({ key: 'command', title: '快捷命令', items: commandItems, empty: '' });
      }
    }
    result.push({
      key: 'file',
      title: '文件',
      items: rankFiles(trigger === '@' ? 8 : 6, 20),
      empty: '没有可插入的文件',
    });
    if (trigger === '/') {
      const scoredSkills = skills
        .map((skill) => {
          if (q.length === 0) return { skill, score: 0 };
          const nameScore = fuzzyScore(q, skill.name);
          const descScore = fuzzyScore(q, skill.description ?? '');
          if (nameScore === null && descScore === null) return null;
          return { skill, score: (nameScore ?? 0) + (descScore ?? 0) * 0.2 };
        })
        .filter((item): item is { skill: SkillOption; score: number } => item !== null)
        .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
      const skillItems: SlashItem[] = scoredSkills.map(({ skill }) => ({
        key: `skill:${skill.name}`,
        kind: 'skill',
        value: skill.name,
        label: skill.name,
        hint: skill.description || 'Skill',
      }));
      const scoredMcp = mcpServers
        .map((server) => {
          if (q.length === 0) return { server, score: 0 };
          const score = fuzzyScore(q, server.name);
          return score === null ? null : { server, score };
        })
        .filter((item): item is { server: McpOption; score: number } => item !== null)
        .sort((a, b) => b.score - a.score || a.server.name.localeCompare(b.server.name));
      const mcpItems: SlashItem[] = scoredMcp.map(({ server }) => ({
        key: `mcp:${server.name}`,
        kind: 'mcp',
        value: server.name,
        label: server.name,
        hint:
          server.connected === true
            ? `${server.transport ?? 'mcp'} · ${server.tools ?? 0} 个工具`
            : server.error
              ? `未连接 · ${server.error}`
              : server.transport ?? 'mcp',
      }));
      result.push({
        key: 'skill',
        title: 'Skill',
        items: skillItems,
        empty: '未发现 Skill（在工作区 .trae/skills 下创建 SKILL.md）',
      });
      result.push({
        key: 'mcp',
        title: 'MCP',
        items: mcpItems,
        empty: '未配置 MCP 服务器（可在设置中配置 mcpServers）',
      });
    }
    return result;
  }, [trigger, query, filePaths, recentFiles, skills, mcpServers, symbolOptions]);

  const allItems = useMemo<SlashItem[]>(
    () => sections.flatMap((section) => section.items),
    [sections],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, trigger, menuOpen]);

  const syncTrigger = useCallback((root: HTMLElement) => {
    const detected = detectTrigger(root);
    if (!detected) {
      dismissedRef.current = null;
      setMenuOpen(false);
      setQuery('');
      return;
    }
    const token = `${detected.trigger}${detected.query}`;
    if (dismissedRef.current === token) return;
    setTrigger(detected.trigger);
    setQuery(detected.query);
    setMenuOpen(true);
  }, []);

  const emit = useCallback(() => {
    const el = editorRef.current;
    if (!el) return '';
    const payload = buildPayload(el);
    el.dataset.empty = payload.text.length === 0 ? 'true' : 'false';
    onChange(payload.text, payload);
    return payload.text;
  }, [onChange]);

  const pushSnapshot = useCallback((rawHtml: string) => {
    const history = historyRef.current;
    if (history.restoring) return;
    const html = rawHtml;
    if (history.index >= 0 && history.stack[history.index] === html) return;
    if (history.index < history.stack.length - 1) {
      history.stack = history.stack.slice(0, history.index + 1);
    }
    history.stack.push(html);
    if (history.stack.length > 80) history.stack.shift();
    history.index = history.stack.length - 1;
  }, []);

  const flushHistory = useCallback(() => {
    const history = historyRef.current;
    if (history.timer !== null) {
      window.clearTimeout(history.timer);
      history.timer = null;
    }
    const el = editorRef.current;
    if (el) pushSnapshot(el.innerHTML);
  }, [pushSnapshot]);

  const scheduleHistory = useCallback(() => {
    const history = historyRef.current;
    if (history.restoring) return;
    if (history.timer !== null) window.clearTimeout(history.timer);
    history.timer = window.setTimeout(() => {
      history.timer = null;
      const el = editorRef.current;
      if (el) pushSnapshot(el.innerHTML);
    }, 200);
  }, [pushSnapshot]);

  const applyHistory = useCallback(
    (direction: -1 | 1) => {
      const el = editorRef.current;
      if (!el) return false;
      const history = historyRef.current;
      if (direction === -1) flushHistory();
      const nextIndex = history.index + direction;
      if (nextIndex < 0 || nextIndex >= history.stack.length) return false;
      history.index = nextIndex;
      history.restoring = true;
      try {
        el.innerHTML = history.stack[nextIndex] ?? '';
        emit();
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        el.dataset.empty = (buildPayload(el).text.length === 0 ? 'true' : 'false');
      } finally {
        history.restoring = false;
      }
      return true;
    },
    [emit, flushHistory],
  );

  useEffect(() => {
    const el = editorRef.current;
    historyRef.current.stack = [el ? el.innerHTML : ''];
    historyRef.current.index = 0;
    return () => {
      if (historyRef.current.timer !== null) window.clearTimeout(historyRef.current.timer);
    };
  }, []);

  const handleInput = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    emit();
    if (composingRef.current) return;
    scheduleHistory();
    syncTrigger(el);
  }, [emit, scheduleHistory, syncTrigger]);

  const applyItem = useCallback(
    (item: SlashItem) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const detected = detectTrigger(el);
      const activeTrigger = detected?.trigger ?? trigger;
      const activeQuery = detected?.query ?? query;
      deleteBeforeCaret(sel, el, `${activeTrigger}${activeQuery}`);
      if (item.kind === 'command' || item.kind === 'symbol') {
        insertTextAtCaret(item.kind === 'command' ? `${item.value} ` : `#${item.value} `);
        dismissedRef.current = null;
        setMenuOpen(false);
        setQuery('');
        emit();
        flushHistory();
        return;
      }
      const label =
        item.kind === 'file'
          ? `@${item.value}`
          : item.kind === 'skill'
            ? `Skill · ${item.value}`
            : item.kind === 'mcp'
              ? `MCP · ${item.value}`
              : `图片 · ${item.value}`;
      const chip = createBlockChip(item.kind, item.value, label);
      const space = document.createTextNode('\u00a0');
      const insertRange = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      if (!insertRange) return;
      insertRange.collapse(true);
      insertRange.insertNode(space);
      insertRange.insertNode(chip);
      const after = document.createRange();
      after.setStartAfter(space);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
      dismissedRef.current = null;
      setMenuOpen(false);
      setQuery('');
      emit();
      flushHistory();
    },
    [emit, flushHistory, query, trigger],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || composingRef.current) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        applyHistory(event.shiftKey ? 1 : -1);
        return;
      }
      if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault();
        applyHistory(1);
        return;
      }
      if (menuOpen) {
        if (event.key === 'Escape') {
          event.preventDefault();
          dismissedRef.current = `${trigger}${query}`;
          setMenuOpen(false);
          return;
        }
        if (allItems.length > 0) {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setActiveIndex((index) => (index + 1) % allItems.length);
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((index) => (index - 1 + allItems.length) % allItems.length);
            return;
          }
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            const item = allItems[activeIndex] ?? allItems[0];
            if (item) applyItem(item);
            return;
          }
        }
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        onSubmit();
        return;
      }
      if (event.key === 'Enter' && event.shiftKey) {
        event.preventDefault();
        insertTextAtCaret('\n');
        handleInput();
      }
    },
    [menuOpen, trigger, query, allItems, activeIndex, applyItem, applyHistory, onSubmit, handleInput],
  );

  const insertBlockAtCaret = useCallback(
    (kind: BlockKind, value: string, label: string) => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      const chip = createBlockChip(kind, value, label);
      const space = document.createTextNode('\u00a0');
      let range: Range | null = null;
      if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)) {
        range = sel.getRangeAt(0);
        range.deleteContents();
        range.collapse(true);
        range.insertNode(space);
        range.insertNode(chip);
      } else {
        el.appendChild(chip);
        el.appendChild(space);
      }
      const after = document.createRange();
      after.setStartAfter(space);
      after.collapse(true);
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(after);
      }
      dismissedRef.current = null;
      setMenuOpen(false);
      emit();
      flushHistory();
    },
    [emit, flushHistory],
  );

  const uploadFiles = useCallback(
    async (files: File[]): Promise<void> => {
      const upload = onImageFile;
      if (!upload) return;
      for (const file of files) {
        const uploaded = await upload(file);
        if (!uploaded) continue;
        insertBlockAtCaret(
          uploaded.kind === 'attachment' ? 'attachment' : 'image',
          uploaded.id,
          uploaded.label,
        );
      }
    },
    [insertBlockAtCaret, onImageFile],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      const items = event.clipboardData?.items;
      if (items) {
        const files: File[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item || item.kind !== 'file') continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
        if (files.length > 0) {
          event.preventDefault();
          void uploadFiles(files);
          return;
        }
      }
      event.preventDefault();
      const text = event.clipboardData.getData('text/plain');
      if (!text) return;
      insertTextAtCaret(text);
      handleInput();
    },
    [handleInput, insertTextAtCaret, uploadFiles],
  );

  const handleDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      const files = event.dataTransfer?.files;
      if (!files || files.length === 0) return;
      event.preventDefault();
      void uploadFiles(Array.from(files));
    },
    [uploadFiles],
  );

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        editorRef.current?.focus();
      },
      clear: () => {
        const el = editorRef.current;
        if (!el) return;
        el.innerHTML = '';
        el.dataset.empty = 'true';
        dismissedRef.current = null;
        setMenuOpen(false);
        setQuery('');
        onChange('', buildComposerPayload([]));
        flushHistory();
      },
      setText: (text: string) => {
        const el = editorRef.current;
        if (!el) return;
        el.textContent = text;
        el.dataset.empty = text.length === 0 ? 'true' : 'false';
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        onChange(text, buildComposerPayload([{ type: 'text', text }]));
        flushHistory();
      },
      insertBlock: (kind: BlockKind, value: string, label: string) => {
        insertBlockAtCaret(kind, value, label);
      },
      getPayload: () => {
        const el = editorRef.current;
        if (!el) return buildComposerPayload([]);
        return buildPayload(el);
      },
    }),
    [onChange, flushHistory],
  );

  let flatIndex = -1;
  const showMenu = menuOpen && !(trigger === '@' && query.includes(' ') && allItems.length === 0);

  return (
    <div className="composer-editor-wrap">
      <div
        ref={editorRef}
        className={`composer-editor ${disabled ? 'disabled' : ''}`}
        contentEditable={!disabled}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="输入消息"
        data-empty="true"
        data-placeholder={placeholder}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onDragOver={(event) => {
          if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          handleInput();
        }}
        onBlur={() => {
          window.setTimeout(() => setMenuOpen(false), 120);
        }}
      />
      {showMenu && (
        <div className="slash-menu" role="listbox" aria-label="插入块">
          {sections.map((section) => (
            <div key={section.key} className="slash-section">
              <div className="slash-group">{section.title}</div>
              {section.items.length === 0 ? (
                <div className="slash-empty">{section.empty}</div>
              ) : (
                section.items.map((item) => {
                  flatIndex += 1;
                  const index = flatIndex;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={index === activeIndex}
                      className={`slash-item ${index === activeIndex ? 'active' : ''}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        applyItem(item);
                      }}
                      onMouseEnter={() => setActiveIndex(index)}
                    >
                      <span className={`slash-kind kind-${item.kind}`}>
                        {item.kind === 'file'
                          ? '文件'
                          : item.kind === 'skill'
                            ? 'Skill'
                            : item.kind === 'mcp'
                              ? 'MCP'
                              : item.kind === 'command'
                                ? '命令'
                                : '符号'}
                      </span>
                      <span className="slash-label">{item.label}</span>
                      <span className="slash-hint">{item.hint}</span>
                    </button>
                  );
                })
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});
