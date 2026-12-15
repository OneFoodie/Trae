import type { ContextReference } from '@loom/context';
import { isSensitivePath } from '@loom/protocol';
import { parsePromptReferences } from '../domain/prompt-references.ts';

const MAX_REFERENCE_CHARS = 6000;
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
}

/** 引用解析用例：把 @文件/@目录/@git:staged 与 #符号 解析为上下文引用块。 */
export async function resolvePromptReferences(
  prompt: string,
  deps: PromptReferenceDeps,
): Promise<ContextReference[]> {
  const { workspace, git, searchSymbol } = deps;
  const references: ContextReference[] = [];
  for (const token of parsePromptReferences(prompt)) {
    if (token.marker === '#') {
      try {
        const results = await searchSymbol(token.value);
        if (results.length === 0) continue;
        const content = results
          .map((item) => `${item.path}:${item.startLine}-${item.endLine} ${item.symbol}\n${item.text}`)
          .join('\n\n')
          .slice(0, MAX_REFERENCE_CHARS);
        references.push({ type: 'symbol', label: `#${token.value}`, content });
      } catch {
        // 符号检索失败时跳过该引用。
      }
      continue;
    }
    if (token.value === 'git:staged' || token.value === 'git:unstaged') {
      const staged = token.value === 'git:staged';
      try {
        const status = await git.status();
        if (!status.available) continue;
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
            label: `@${token.value}`,
            content: diffs.join('\n\n').slice(0, MAX_REFERENCE_CHARS),
          });
        }
      } catch {
        // 非 git 仓库或读取失败时跳过。
      }
      continue;
    }
    try {
      const rel = workspace.normalizeInput(token.value);
      if (rel.length === 0 || isSensitivePath(rel)) continue;
      try {
        const file = await workspace.readText(rel);
        const numbered = file.lines
          .slice(0, 400)
          .map((line, index) => `${index + 1}: ${line}`)
          .join('\n');
        const suffix = file.lines.length > 400 ? '\n…[引用文件超过 400 行已截断]' : '';
        references.push({
          type: 'file',
          label: `@${file.relPath}`,
          content: `${numbered}${suffix}`.slice(0, MAX_REFERENCE_CHARS),
        });
        continue;
      } catch {
        // 不是可读文件，尝试按目录引用。
      }
      const files: string[] = [];
      for await (const child of workspace.walkFiles(rel)) {
        files.push(child);
        if (files.length >= MAX_REFERENCE_FILES) break;
      }
      if (files.length > 0) {
        references.push({
          type: 'dir',
          label: `@${rel}`,
          content: files.join('\n'),
        });
      }
    } catch {
      // 不存在的引用静默跳过，由模型自行判断。
    }
  }
  return references;
}
