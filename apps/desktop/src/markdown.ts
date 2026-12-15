export interface MarkdownTextNode {
  type: 'text';
  text: string;
}

export interface MarkdownCodeInlineNode {
  type: 'code';
  text: string;
}

export interface MarkdownBreakNode {
  type: 'break';
}

export interface MarkdownStrongNode {
  type: 'strong';
  children: MarkdownInlineNode[];
}

export interface MarkdownEmNode {
  type: 'em';
  children: MarkdownInlineNode[];
}

export interface MarkdownDelNode {
  type: 'del';
  children: MarkdownInlineNode[];
}

export interface MarkdownLinkNode {
  type: 'link';
  href: string;
  children: MarkdownInlineNode[];
}

export type MarkdownInlineNode =
  | MarkdownTextNode
  | MarkdownCodeInlineNode
  | MarkdownBreakNode
  | MarkdownStrongNode
  | MarkdownEmNode
  | MarkdownDelNode
  | MarkdownLinkNode;

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null;

export interface MarkdownListItem {
  children: MarkdownInlineNode[];
  checked: boolean | null;
  sublists: MarkdownListBlock[];
}

export interface MarkdownParagraphBlock {
  type: 'paragraph';
  children: MarkdownInlineNode[];
}

export interface MarkdownHeadingBlock {
  type: 'heading';
  level: number;
  children: MarkdownInlineNode[];
}

export interface MarkdownCodeBlock {
  type: 'code';
  language: string;
  code: string;
}

export interface MarkdownListBlock {
  type: 'list';
  ordered: boolean;
  items: MarkdownListItem[];
}

export interface MarkdownBlockquoteBlock {
  type: 'blockquote';
  blocks: MarkdownBlock[];
}

export interface MarkdownHrBlock {
  type: 'hr';
}

export interface MarkdownTableBlock {
  type: 'table';
  align: MarkdownTableAlign[];
  headers: MarkdownInlineNode[][];
  rows: MarkdownInlineNode[][][];
}

export type MarkdownBlock =
  | MarkdownParagraphBlock
  | MarkdownHeadingBlock
  | MarkdownCodeBlock
  | MarkdownListBlock
  | MarkdownBlockquoteBlock
  | MarkdownHrBlock
  | MarkdownTableBlock;

const ESCAPABLE = new Set('\\`*_{}[]()#+-.!~|>'.split(''));
const SPECIAL_CHARS = /[\\`[*_~!<\[\n]/;

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) return false;
  if (/^(https?:|mailto:)/i.test(trimmed)) return true;
  return trimmed.startsWith('#') || trimmed.startsWith('/');
}

function normalizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isSafeHref(trimmed)) return null;
  return trimmed.replace(/\s+/g, '%20');
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function findClosingDelimiter(text: string, from: number, delimiter: string): number {
  const index = text.indexOf(delimiter, from);
  if (index <= from) return -1;
  return index;
}

function parseInlineAt(text: string, depth: number): MarkdownInlineNode[] {
  const nodes: MarkdownInlineNode[] = [];
  const pushText = (value: string): void => {
    if (value.length === 0) return;
    const last = nodes[nodes.length - 1];
    if (last && last.type === 'text') last.text += value;
    else nodes.push({ type: 'text', text: value });
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1]!)) {
      pushText(text[i + 1]!);
      i += 2;
      continue;
    }

    if (ch === '\n') {
      nodes.push({ type: 'break' });
      i++;
      continue;
    }

    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      const marker = '`'.repeat(run);
      const close = text.indexOf(marker, i + run);
      if (close > i + run) {
        let inner = text.slice(i + run, close);
        if (inner.length > 1 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
          inner = inner.slice(1, -1);
        }
        nodes.push({ type: 'code', text: inner });
        i = close + run;
        continue;
      }
      pushText(marker);
      i += run;
      continue;
    }

    if (ch === '!' && text[i + 1] === '[') {
      // 图片按链接文本降级渲染，避免在聊天面板加载任意外部资源。
      i++;
      continue;
    }

    if (ch === '[') {
      const closeLabel = text.indexOf(']', i + 1);
      if (closeLabel > i && text[closeLabel + 1] === '(') {
        let depthParen = 1;
        let j = closeLabel + 2;
        while (j < text.length && depthParen > 0) {
          if (text[j] === '(') depthParen++;
          else if (text[j] === ')') depthParen--;
          j++;
        }
        if (depthParen === 0) {
          const label = text.slice(i + 1, closeLabel);
          const rawTarget = text.slice(closeLabel + 2, j - 1).trim();
          const urlPart = rawTarget.split(/\s+/)[0] ?? '';
          const href = normalizeHref(urlPart);
          if (href) {
            nodes.push({
              type: 'link',
              href,
              children: depth < 4 ? parseInlineAt(label, depth + 1) : [{ type: 'text', text: label }],
            });
          } else {
            pushText(label);
          }
          i = j;
          continue;
        }
      }
      pushText('[');
      i++;
      continue;
    }

    if (ch === '<') {
      const close = text.indexOf('>', i + 1);
      if (close > i + 1) {
        const inner = text.slice(i + 1, close).trim();
        const href = normalizeHref(inner);
        if (href && /^(https?:|mailto:)/i.test(inner)) {
          nodes.push({ type: 'link', href, children: [{ type: 'text', text: inner }] });
          i = close + 1;
          continue;
        }
      }
    }

    if (depth < 4 && (text.startsWith('***', i) || text.startsWith('___', i))) {
      const marker = text.slice(i, i + 3);
      const close = findClosingDelimiter(text, i + 3, marker);
      if (close > i + 3) {
        nodes.push({
          type: 'strong',
          children: [{ type: 'em', children: parseInlineAt(text.slice(i + 3, close), depth + 1) }],
        });
        i = close + 3;
        continue;
      }
    }

    if (depth < 4 && (text.startsWith('**', i) || text.startsWith('__', i))) {
      const marker = text.slice(i, i + 2);
      if (marker === '__' && isWordChar(text[i - 1])) {
        pushText(marker);
        i += 2;
        continue;
      }
      const close = findClosingDelimiter(text, i + 2, marker);
      if (close > i + 2) {
        nodes.push({
          type: 'strong',
          children: parseInlineAt(text.slice(i + 2, close), depth + 1),
        });
        i = close + 2;
        continue;
      }
    }

    if (depth < 4 && text.startsWith('~~', i)) {
      const close = findClosingDelimiter(text, i + 2, '~~');
      if (close > i + 2) {
        nodes.push({ type: 'del', children: parseInlineAt(text.slice(i + 2, close), depth + 1) });
        i = close + 2;
        continue;
      }
    }

    if (depth < 4 && (ch === '*' || ch === '_')) {
      if (ch === '_' && (isWordChar(text[i - 1]) || isWordChar(text[i + 1]) || text[i + 1] === '_')) {
        pushText(ch);
        i++;
        continue;
      }
      if (text[i + 1] === ch) {
        pushText(ch);
        i++;
        continue;
      }
      const close = findClosingDelimiter(text, i + 1, ch);
      if (close > i + 1 && !/\s/.test(text[i + 1]!)) {
        nodes.push({ type: 'em', children: parseInlineAt(text.slice(i + 1, close), depth + 1) });
        i = close + 1;
        continue;
      }
    }

    if ((text.startsWith('https://', i) || text.startsWith('http://', i)) && !isWordChar(text[i - 1])) {
      const rest = text.slice(i);
      const match = /^https?:\/\/[^\s<>]+/i.exec(rest);
      if (match) {
        let rawUrl = match[0];
        let trailing = '';
        while (/[.,;:!?)]$/.test(rawUrl) && rawUrl.length > 0) {
          trailing = rawUrl.slice(-1) + trailing;
          rawUrl = rawUrl.slice(0, -1);
        }
        nodes.push({ type: 'link', href: rawUrl, children: [{ type: 'text', text: rawUrl }] });
        if (trailing.length > 0) pushText(trailing);
        i += match[0].length;
        continue;
      }
    }

    const rest = text.slice(i + 1);
    const nextSpecial = SPECIAL_CHARS.exec(rest);
    const nextUrl = /https?:\/\//i.exec(rest);
    const specialIndex = nextSpecial ? nextSpecial.index : Number.POSITIVE_INFINITY;
    const urlIndex = nextUrl ? nextUrl.index : Number.POSITIVE_INFINITY;
    const nextIndex = Math.min(specialIndex, urlIndex);
    if (Number.isFinite(nextIndex)) {
      const len = nextIndex + 1;
      pushText(text.slice(i, i + len));
      i += len;
    } else {
      pushText(text.slice(i));
      i = text.length;
    }
  }
  return nodes;
}

/** 解析行内 Markdown（粗体/斜体/删除线/行内代码/链接/换行），不生成 HTML 字符串。 */
export function parseInlineMarkdown(text: string): MarkdownInlineNode[] {
  return parseInlineAt(text.replace(/\r\n?/g, '\n'), 0);
}

const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([^\s`~]*)\s*(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

interface ParsedListItem extends MarkdownListItem {
  rawLines: string[];
}

interface ListMatch {
  indent: number;
  ordered: boolean;
  text: string;
}

function matchListItem(line: string): ListMatch | null {
  const match = LIST_RE.exec(line);
  if (!match) return null;
  const indent = (match[1] ?? '').replace(/\t/g, '  ').length;
  const marker = match[2] ?? '-';
  return {
    indent,
    ordered: /\d/.test(marker),
    text: match[3] ?? '',
  };
}

function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && text[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  if (!line.includes('-')) return false;
  if (!line.includes('|')) return false;
  const cells = splitTableRow(line);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function parseAlign(cell: string): MarkdownTableAlign {
  const trimmed = cell.trim();
  const left = trimmed.startsWith(':');
  const right = trimmed.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (line.trim().length === 0) return true;
  if (FENCE_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1] ?? '')) return true;
  return false;
}

function parseList(lines: string[], start: number): { block: MarkdownListBlock; next: number } | null {
  const first = matchListItem(lines[start] ?? '');
  if (!first) return null;
  const ordered = first.ordered;
  const baseIndent = first.indent;
  const items: ParsedListItem[] = [];
  let i = start;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      let probe = i + 1;
      while (probe < lines.length && (lines[probe] ?? '').trim().length === 0) probe++;
      const nextMatch = probe < lines.length ? matchListItem(lines[probe] ?? '') : null;
      if (nextMatch && nextMatch.indent >= baseIndent && nextMatch.ordered === ordered) {
        i = probe;
        continue;
      }
      break;
    }
    const match = matchListItem(line);
    if (!match) {
      const indent = (line.match(/^\s*/)?.[0] ?? '').replace(/\t/g, '  ').length;
      const last = items[items.length - 1];
      if (last && indent > baseIndent) {
        last.rawLines.push(line.trim());
        i++;
        continue;
      }
      break;
    }
    if (match.indent < baseIndent) break;
    if (match.indent > baseIndent) {
      const last = items[items.length - 1];
      if (!last) break;
      const nested = parseList(lines, i);
      if (!nested) break;
      last.sublists.push(nested.block);
      i = nested.next;
      continue;
    }
    if (match.ordered !== ordered) break;
    let text = match.text;
    let checked: boolean | null = null;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
    if (task) {
      checked = (task[1] ?? '').toLowerCase() === 'x';
      text = task[2] ?? '';
    }
    items.push({
      rawLines: [text],
      children: [],
      checked,
      sublists: [],
    });
    i++;
  }

  if (items.length === 0) return null;
  const finished: MarkdownListItem[] = items.map((item) => ({
    children: parseInlineMarkdown(item.rawLines.join('\n')),
    checked: item.checked,
    sublists: item.sublists,
  }));
  return { block: { type: 'list', ordered, items: finished }, next: i };
}

function parseBlocks(lines: string[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) {
      i++;
      continue;
    }
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[2] ?? '```';
      const markerChar = marker[0] ?? '`';
      const language = (fence[3] ?? '').trim();
      const closeRe = new RegExp(`^\\s*${markerChar === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', language, code: codeLines.join('\n') });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: (heading[1] ?? '#').length,
        children: parseInlineMarkdown(heading[2] ?? ''),
      });
      i++;
      continue;
    }
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? '';
        const quote = QUOTE_RE.exec(current);
        if (quote) {
          quoteLines.push(quote[1] ?? '');
          i++;
          continue;
        }
        if (current.trim().length === 0) {
          const next = lines[i + 1];
          if (next !== undefined && QUOTE_RE.test(next)) {
            quoteLines.push('');
            i++;
            continue;
          }
        }
        break;
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoteLines) });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
      const headers = splitTableRow(line);
      const separatorCells = splitTableRow(lines[i + 1] ?? '');
      if (separatorCells.length === headers.length) {
        const align = separatorCells.map(parseAlign);
        i += 2;
        const rows: MarkdownInlineNode[][][] = [];
        while (i < lines.length) {
          const rowLine = lines[i] ?? '';
          if (rowLine.trim().length === 0 || !rowLine.includes('|')) break;
          const cells = splitTableRow(rowLine);
          const normalized = headers.map((_header, index) => cells[index] ?? '');
          rows.push(normalized.map((cell) => parseInlineMarkdown(cell)));
          i++;
        }
        blocks.push({
          type: 'table',
          align,
          headers: headers.map((cell) => parseInlineMarkdown(cell)),
          rows,
        });
        continue;
      }
    }
    if (LIST_RE.test(line)) {
      const parsed = parseList(lines, i);
      if (parsed) {
        blocks.push(parsed.block);
        i = parsed.next;
        continue;
      }
    }
    const paragraphLines: string[] = [line];
    i++;
    while (i < lines.length) {
      const current = lines[i] ?? '';
      if (current.trim().length === 0) break;
      if (isBlockStart(lines, i)) break;
      paragraphLines.push(current);
      i++;
    }
    blocks.push({ type: 'paragraph', children: parseInlineMarkdown(paragraphLines.join('\n')) });
  }
  return blocks;
}

/** 解析聊天消息 Markdown 为安全 AST（不渲染原始 HTML）。 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  if (source.length === 0) return [];
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  return parseBlocks(lines);
}
