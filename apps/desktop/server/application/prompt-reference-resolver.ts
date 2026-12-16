import type { ContextReference } from '@loom/context';
import { isSensitivePath } from '@loom/protocol';
import { parsePromptReferences } from '../domain/prompt-references.ts';
import type { ContextNotice } from '../domain/context-notices.ts';

const MAX_REFERENCE_CHARS = 6000;
const MAX_REFERENCE_LINES = 400;
const MAX_REFERENCE_FILES = 80;

export interface PromptReferenceWorkspace {
  normalizeInput(input: string): string;
  readText(input: string): Promise<{ relPath: string; text: string; lines: string[] }>;
  walkFiles(rel: string): AsyncIterable<string>;
}

export interface PromptReferenceGitPort {
  status(): Promise<{
    available: boolean;
    files: Array<{ path: string; staged: boolean; unstaged: boolean }>;
  }>;
  diff(relPath: string, options: { staged: boolean }): Promise<{ diff: string }>;
}

export interface PromptReferenceDeps {
  workspace: PromptReferenceWorkspace;
  searchSymbol(query: string): Promise<
    Array<{ path: string; startLine: number; endLine: number; symbol: string; text: string }>
  >;
  git: PromptReferenceGitPort;
  /** 截断/缺失提示回调（用于界面可见）。 */
  onNotice?: (notice: ContextNotice) => void;
}

/** 引用解析用例：把 @文件/@目录/@git:staged 与 #符号 解析为上下文引用块。 */
export async function resolvePromptReferences(
  prompt: string,
  deps: PromptReferenceDeps,
  explicitFiles: readonly string[] = [],
): Promise<ContextReference[]> {
  const { workspace, git, searchSymbol, onNotice } = deps;
  const references: ContextReference[] = [];
  const resolvedAt = new Set<string>();
  const notice = (kind: ContextNotice['kind'], label: string, detail: string): void => {
    onNotice?.({ kind, label, detail });
  };

  const resolveAtReference = async (value: string, allowGitKeyword: boolean): Promise<void> => {
    if (resolvedAt.has(value)) return;
    resolvedAt.add(value);
    if (allowGitKeyword && (value === 'git:staged' || value === 'git:unstaged')) {
      const staged = value === 'git:staged';
      try {
        const status = await git.status();
        if (!status.available) return;
        const targets = status.files
          .filter((file) => (staged ? file.staged : file.unstaged))
          .slice(0, 5);
        const diffs: string[] = [];
        for (const file of targets) {
          try {
            const rel = workspace.normalizeInput(file.path);
            if (isSensitivePath(rel)) continue;
            const result = await git.diff(rel, { staged });
            if (result.diff.trim().length > 0) diffs.push(result.diff.trim());
          } catch {
            // 单个文件差异失败不影响其他引用。
          }
        }
        if (diffs.length > 0) {
          references.push({
            type: 'diff',
            label: `@${value}`,
            content: diffs.join('\n\n').slice(0, MAX_REFERENCE_CHARS),
          });
        }
      } catch {
        // 非 git 仓库或读取失败时跳过。
      }
      return;
    }
    try {
      const rel = workspace.normalizeInput(value);
      if (rel.length === 0 || isSensitivePath(rel)) {
        notice('missing', `@${value}`, '敏感或不合法路径，已跳过引用');
        return;
      }
      try {
        const file = await workspace.readText(rel);
        const linesTruncated = file.lines.length > MAX_REFERENCE_LINES;
        const numbered = file.lines
          .slice(0, MAX_REFERENCE_LINES)
          .map((line, index) => `${index + 1}: ${line}`)
          .join('\n');
        const suffix = linesTruncated ? `\n…[引用文件超过 ${MAX_REFERENCE_LINES} 行已截断]` : '';
        const full = `${numbered}${suffix}`;
        const content = full.slice(0, MAX_REFERENCE_CHARS);
        const charsTruncated = content.length < full.length;
        if (linesTruncated || charsTruncated) {
          notice(
            'truncated',
            `@${file.relPath}`,
            linesTruncated
              ? `文件共 ${file.lines.length} 行，仅注入前 ${MAX_REFERENCE_LINES} 行${
                  charsTruncated ? `（并截断至 ${MAX_REFERENCE_CHARS} 字符）` : ''
                }`
              : `内容较长（${full.length} 字符），已截断至 ${MAX_REFERENCE_CHARS} 字符`,
          );
        }
        references.push({
          type: 'file',
          label: `@${file.relPath}`,
          content,
        });
        return;
      } catch {
        // 不是可读文件，尝试按目录引用。
      }
      const files: string[] = [];
      let dirTruncated = false;
      for await (const child of workspace.walkFiles(rel)) {
        files.push(child);
        if (files.length >= MAX_REFERENCE_FILES) {
          dirTruncated = true;
          break;
        }
      }
      if (files.length > 0) {
        if (dirTruncated) {
          notice('truncated', `@${rel}`, `目录文件较多，仅注入前 ${MAX_REFERENCE_FILES} 个文件路径`);
        }
        references.push({
          type: 'dir',
          label: `@${rel}`,
          content: files.join('\n'),
        });
      } else {
        notice('missing', `@${value}`, '引用不存在或不可读取，已跳过');
      }
    } catch {
      notice('missing', `@${value}`, '引用不存在或不可读取，已跳过');
    }
  };

  for (const token of parsePromptReferences(prompt)) {
    if (token.marker === '#') {
      try {
        const results = await searchSymbol(token.value);
        if (results.length === 0) {
          notice('missing', `#${token.value}`, '未找到匹配符号，已跳过');
          continue;
        }
        const full = results
          .map((item) => `${item.path}:${item.startLine}-${item.endLine} ${item.symbol}\n${item.text}`)
          .join('\n\n');
        const content = full.slice(0, MAX_REFERENCE_CHARS);
        if (content.length < full.length) {
          notice('truncated', `#${token.value}`, `符号内容较长，已截断至 ${MAX_REFERENCE_CHARS} 字符`);
        }
        references.push({ type: 'symbol', label: `#${token.value}`, content });
      } catch {
        notice('missing', `#${token.value}`, '符号检索失败，已跳过');
      }
      continue;
    }
    await resolveAtReference(token.value, true);
  }
  for (const file of explicitFiles) {
    await resolveAtReference(file, false);
  }
  return references;
}
