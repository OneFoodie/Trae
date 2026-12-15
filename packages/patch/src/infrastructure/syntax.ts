import path from 'node:path';
import { createRequire } from 'node:module';
import { Language, Parser, type Node as TsNode } from 'web-tree-sitter';

const require = createRequire(import.meta.url);

const EXT_TO_WASM: Record<string, string> = {
  '.ts': 'tree-sitter-typescript.wasm',
  '.mts': 'tree-sitter-typescript.wasm',
  '.cts': 'tree-sitter-typescript.wasm',
  '.tsx': 'tree-sitter-tsx.wasm',
  '.js': 'tree-sitter-javascript.wasm',
  '.jsx': 'tree-sitter-javascript.wasm',
  '.mjs': 'tree-sitter-javascript.wasm',
  '.cjs': 'tree-sitter-javascript.wasm',
  '.json': 'tree-sitter-json.wasm',
  '.py': 'tree-sitter-python.wasm',
  '.go': 'tree-sitter-go.wasm',
  '.rs': 'tree-sitter-rust.wasm',
  '.c': 'tree-sitter-c.wasm',
  '.h': 'tree-sitter-c.wasm',
  '.cpp': 'tree-sitter-cpp.wasm',
  '.cc': 'tree-sitter-cpp.wasm',
  '.hpp': 'tree-sitter-cpp.wasm',
  '.java': 'tree-sitter-java.wasm',
  '.cs': 'tree-sitter-c_sharp.wasm',
  '.rb': 'tree-sitter-ruby.wasm',
  '.sh': 'tree-sitter-bash.wasm',
  '.yml': 'tree-sitter-yaml.wasm',
  '.yaml': 'tree-sitter-yaml.wasm',
  '.toml': 'tree-sitter-toml.wasm',
  '.html': 'tree-sitter-html.wasm',
  '.css': 'tree-sitter-css.wasm',
};

let initPromise: Promise<void> | undefined;

function findFirstError(node: TsNode): TsNode | null {
  if (node.isError || node.isMissing) return node;
  if (!node.hasError) return null;
  for (const child of node.children) {
    if (!child) continue;
    const found = findFirstError(child);
    if (found) return found;
  }
  return null;
}

/** 基于 tree-sitter 的语法校验；未知扩展名跳过（返回 null）。 */
export class SyntaxValidator {
  private readonly languages = new Map<string, Promise<Language>>();

  async validate(filePath: string, content: string): Promise<string | null> {
    const ext = path.extname(filePath).toLowerCase();
    const wasmName = EXT_TO_WASM[ext];
    if (!wasmName) return null;
    const language = await this.getLanguage(wasmName);
    const parser = new Parser();
    try {
      parser.setLanguage(language);
      const tree = parser.parse(content);
      if (!tree) return '语法解析失败';
      try {
        if (!tree.rootNode.hasError) return null;
        const bad = findFirstError(tree.rootNode);
        if (!bad) return `语法错误: ${filePath}`;
        const line = bad.startPosition.row + 1;
        const col = bad.startPosition.column + 1;
        const lineText = (content.split('\n')[bad.startPosition.row] ?? '').trim().slice(0, 80);
        return `语法错误: ${filePath}:${line}:${col}${lineText ? ` 附近: ${lineText}` : ''}`;
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  }

  private getLanguage(wasmName: string): Promise<Language> {
    let pending = this.languages.get(wasmName);
    if (!pending) {
      pending = (async () => {
        initPromise ??= Parser.init();
        await initPromise;
        const wasmPath = require.resolve(`tree-sitter-wasms/out/${wasmName}`);
        return Language.load(wasmPath);
      })();
      this.languages.set(wasmName, pending);
    }
    return pending;
  }
}
