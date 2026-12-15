import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const LANGUAGES = {
  bash,
  c,
  cpp,
  csharp,
  css,
  go,
  java,
  javascript,
  json,
  markdown,
  powershell,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
} as const;

type RegisteredLanguage = keyof typeof LANGUAGES;

for (const [name, definition] of Object.entries(LANGUAGES)) {
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, definition);
}

const EXT_LANGUAGE: Record<string, RegisteredLanguage> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  json: 'json',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  py: 'python',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  go: 'go',
  rs: 'rust',
  java: 'java',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  md: 'markdown',
  markdown: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  toml: 'yaml',
};

function extOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function languageForPath(path: string): RegisteredLanguage | undefined {
  return EXT_LANGUAGE[extOf(path)];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/** 将 highlight.js 的 HTML 按行切分，并跨行保持未闭合的 token span。 */
export function splitHighlightedHtml(html: string): string[] {
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = '';
  const tokenRe = /<span[^>]*>|<\/span>|\n/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    current += html.slice(last, match.index);
    const token = match[0];
    if (token === '\n') {
      if (openTags.length > 0) current += '</span>'.repeat(openTags.length);
      lines.push(current);
      current = openTags.join('');
    } else if (token === '</span>') {
      if (openTags.length > 0) openTags.pop();
      current += token;
    } else {
      openTags.push(token);
      current += token;
    }
    last = tokenRe.lastIndex;
  }
  current += html.slice(last);
  if (openTags.length > 0) current += '</span>'.repeat(openTags.length);
  lines.push(current);
  return lines;
}

/** 使用 highlight.js 对整段代码高亮并返回逐行 HTML（已转义，可安全注入）。 */
export function highlightCodeLines(code: string, language: RegisteredLanguage | undefined): string[] {
  if (!language) return code.split('\n').map(escapeHtml);
  try {
    const highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    return splitHighlightedHtml(highlighted);
  } catch {
    return code.split('\n').map(escapeHtml);
  }
}
