import { createRequire } from 'node:module';
import path from 'node:path';
import { Language, Parser, type Node as TsNode } from 'web-tree-sitter';
import { clip, type CodeChunk } from '../domain/search.ts';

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
};

const DECL_TYPES = new Set([
  'function_declaration',
  'function_definition',
  'function_item',
  'method_definition',
  'method_declaration',
  'class_declaration',
  'class_definition',
  'class_specifier',
  'interface_declaration',
  'struct_item',
  'enum_declaration',
  'type_alias_declaration',
  'impl_item',
  'variable_declarator',
]);

function kindOf(type: string): string {
  if (type.includes('class')) return 'class';
  if (type.includes('interface')) return 'interface';
  if (type.includes('method')) return 'method';
  if (type.includes('function') || type === 'variable_declarator') return 'function';
  if (type.includes('struct')) return 'struct';
  if (type.includes('enum')) return 'enum';
  if (type.includes('type')) return 'type';
  if (type.includes('impl')) return 'impl';
  return 'symbol';
}

function isDeclarationNode(node: TsNode): boolean {
  if (!DECL_TYPES.has(node.type)) return false;
  if (node.type !== 'variable_declarator') return true;
  const value = node.childForFieldName('value');
  return (
    value?.type === 'arrow_function' ||
    value?.type === 'function_expression' ||
    value?.type === 'function'
  );
}

function extractName(node: TsNode): string {
  const named = node.childForFieldName('name')?.text?.trim();
  if (named) return named;
  const match =
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|struct|enum|def)\s+([A-Za-z_$][\w$]*)/.exec(
      node.text,
    );
  return match?.[1] ?? '';
}

function collectCalls(root: TsNode): string[] {
  const calls = new Set<string>();
  const stack: TsNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === 'call_expression' ||
      node.type === 'call' ||
      node.type === 'method_invocation' ||
      node.type === 'new_expression'
    ) {
      const fn =
        node.childForFieldName('function') ??
        node.childForFieldName('constructor') ??
        node.childForFieldName('name');
      const text = fn?.text ?? node.text;
      const match = /([A-Za-z_$][\w$]*)\s*$/.exec(text);
      if (match) calls.add(match[1]!);
    }
    for (const child of node.children) if (child) stack.push(child);
  }
  return [...calls];
}

function fallbackChunk(filePath: string, text: string): CodeChunk[] {
  const lines = text.split('\n');
  return [
    {
      path: filePath,
      symbol: path.basename(filePath),
      kind: 'file',
      startLine: 1,
      endLine: Math.max(1, lines.length),
      text: clip(text, 6000),
      signature: (lines[0] ?? '').trim().slice(0, 200),
      calls: [],
    },
  ];
}

function extractChunks(filePath: string, text: string, tree: ReturnType<Parser['parse']> & object): CodeChunk[] {
  const chunks: CodeChunk[] = [];
  const visit = (node: TsNode): void => {
    if (isDeclarationNode(node)) {
      const name = extractName(node);
      if (name) {
        const kind = kindOf(node.type);
        chunks.push({
          path: filePath,
          symbol: name,
          kind,
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          text: clip(node.text, 6000),
          signature: (node.text.split('\n')[0] ?? '').trim().slice(0, 200),
          calls: collectCalls(node),
        });
        if (kind === 'class' || kind === 'interface' || kind === 'impl') {
          for (const child of node.children) if (child) visit(child);
        }
        return;
      }
    }
    for (const child of node.children) if (child) visit(child);
  };
  visit(tree.rootNode);
  return chunks.length > 0 ? chunks : fallbackChunk(filePath, text);
}

let parserInit: Promise<void> | undefined;

class ParserCache {
  private readonly languages = new Map<string, Promise<Language>>();

  async parse(filePath: string, text: string): Promise<CodeChunk[]> {
    const wasmName = EXT_TO_WASM[path.extname(filePath).toLowerCase()];
    if (!wasmName) return fallbackChunk(filePath, text);
    try {
      const language = await this.getLanguage(wasmName);
      const parser = new Parser();
      try {
        parser.setLanguage(language);
        const tree = parser.parse(text);
        if (!tree) return fallbackChunk(filePath, text);
        try {
          return extractChunks(filePath, text, tree);
        } finally {
          tree.delete();
        }
      } finally {
        parser.delete();
      }
    } catch {
      return fallbackChunk(filePath, text);
    }
  }

  private getLanguage(wasmName: string): Promise<Language> {
    let pending = this.languages.get(wasmName);
    if (!pending) {
      pending = (async () => {
        parserInit ??= Parser.init();
        await parserInit;
        return Language.load(require.resolve(`tree-sitter-wasms/out/${wasmName}`));
      })();
      this.languages.set(wasmName, pending);
    }
    return pending;
  }
}

const defaultParser = new ParserCache();

export function parseCode(filePath: string, text: string): Promise<CodeChunk[]> {
  return defaultParser.parse(filePath, text);
}
