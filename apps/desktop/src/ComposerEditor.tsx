import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

export type BlockKind = 'file' | 'skill' | 'mcp';

export interface SkillOption {
  name: string;
  description?: string;
}

export interface McpOption {
  name: string;
  transport?: string;
}

export interface ComposerEditorHandle {
  focus: () => void;
  clear: () => void;
  setText: (text: string) => void;
}

interface ComposerEditorProps {
  disabled?: boolean;
  placeholder: string;
  filePaths: string[];
  skills: SkillOption[];
  mcpServers: McpOption[];
  onChange: (text: string) => void;
  onSubmit: () => void;
}

type TriggerChar = '/' | '@';

interface TriggerMatch {
  trigger: TriggerChar;
  query: string;
}

interface SlashItem {
  key: string;
  kind: BlockKind;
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

const TRIGGER_RE = /([/@])([^\s/@]*)$/;

function serializeEditor(root: HTMLElement): string {
  let out = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? '').replace(/\u200b/g, '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const kind = el.dataset.blockKind as BlockKind | undefined;
    if (kind) {
      const value = el.dataset.blockValue ?? '';
      if (kind === 'file') out += `@${value}`;
      else if (kind === 'skill') out += `[skill:${value}]`;
      else if (kind === 'mcp') out += `[mcp:${value}]`;
      return;
    }
    if (el.tagName === 'BR') {
      out += '\n';
      return;
    }
    el.childNodes.forEach(walk);
  };
  root.childNodes.forEach(walk);
  return out.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n');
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
  const match = TRIGGER_RE.exec(before);
  if (!match) return null;
  const trigger = match[1] as TriggerChar;
  const prev = match.index > 0 ? (before[match.index - 1] ?? '') : '';
  // 路径（src/auth）里的 / 与邮箱里的 @ 不触发块菜单；中文或空白后可触发。
  if (trigger === '/' && /[A-Za-z0-9._/\\-]/.test(prev)) return null;
  if (trigger === '@' && /[A-Za-z0-9._%+-]/.test(prev)) return null;
  return { trigger, query: match[2] ?? '' };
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
  { disabled = false, placeholder, filePaths, skills, mcpServers, onChange, onSubmit },
  ref,
) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);
  const dismissedRef = useRef<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [trigger, setTrigger] = useState<TriggerChar>('/');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const sections = useMemo<SlashSection[]>(() => {
    const q = query.trim().toLowerCase();
    const match = (value: string): boolean => q.length === 0 || value.toLowerCase().includes(q);
    const fileLimit = q.length === 0 ? 6 : 20;
    const fileItems: SlashItem[] = filePaths
      .filter(match)
      .slice(0, fileLimit)
      .map((filePath) => ({
        key: `file:${filePath}`,
        kind: 'file',
        value: filePath,
        label: filePath,
        hint: '文件',
      }));
    const result: SlashSection[] = [
      { key: 'file', title: '文件', items: fileItems, empty: '没有可插入的文件' },
    ];
    if (trigger === '/') {
      const skillItems: SlashItem[] = skills
        .filter((skill) => match(skill.name) || match(skill.description ?? ''))
        .map((skill) => ({
          key: `skill:${skill.name}`,
          kind: 'skill',
          value: skill.name,
          label: skill.name,
          hint: skill.description || 'Skill',
        }));
      const mcpItems: SlashItem[] = mcpServers
        .filter((server) => match(server.name))
        .map((server) => ({
          key: `mcp:${server.name}`,
          kind: 'mcp',
          value: server.name,
          label: server.name,
          hint: server.transport ?? 'mcp',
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
  }, [trigger, query, filePaths, skills, mcpServers]);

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
    const text = serializeEditor(el);
    el.dataset.empty = text.length === 0 ? 'true' : 'false';
    onChange(text);
    return text;
  }, [onChange]);

  const handleInput = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    emit();
    if (composingRef.current) return;
    syncTrigger(el);
  }, [emit, syncTrigger]);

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
      const label =
        item.kind === 'file' ? `@${item.value}` : item.kind === 'skill' ? `Skill · ${item.value}` : `MCP · ${item.value}`;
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
    },
    [emit, query, trigger],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || composingRef.current) return;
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
    [menuOpen, trigger, query, allItems, activeIndex, applyItem, onSubmit, handleInput],
  );

  const handlePaste = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      event.preventDefault();
      const text = event.clipboardData.getData('text/plain');
      if (!text) return;
      insertTextAtCaret(text);
      handleInput();
    },
    [handleInput],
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
        onChange('');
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
        onChange(text);
      },
    }),
    [onChange],
  );

  let flatIndex = -1;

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
      {menuOpen && (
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
                        {item.kind === 'file' ? '文件' : item.kind === 'skill' ? 'Skill' : 'MCP'}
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
