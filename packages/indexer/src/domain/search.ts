export interface CodeChunk {
  path: string;
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  text: string;
  signature: string;
  calls: string[];
}

export interface SearchResult {
  path: string;
  symbol: string;
  kind: string;
  startLine: number;
  endLine: number;
  score: number;
  reason: string;
  text: string;
}

export interface SearchOptions {
  limit?: number;
  path?: string;
}

export type SearchReranker = (
  query: string,
  candidates: SearchResult[],
) => Promise<SearchResult[] | null>;

export function clip(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…[已截断]`;
}

export function tokenizeQuery(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0) return [];
  const tokens = new Set<string>();
  const add = (raw: string): void => {
    const value = raw.toLowerCase();
    if (value.length >= 2) tokens.add(value);
  };
  for (const word of trimmed.match(/[A-Za-z_$][\w$]*/g) ?? []) {
    add(word);
    for (const part of word.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[_\s]+/)) add(part);
  }
  for (const run of trimmed.match(/[\u4e00-\u9fff]+/g) ?? []) {
    add(run);
    for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i + 2));
    if (run.length >= 2 && run.length <= 6) add(run);
  }
  if (tokens.size === 0) add(trimmed);
  return [...tokens].slice(0, 32);
}

export function identifierSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const word of text.match(/[A-Za-z_$][\w$]*/g) ?? []) set.add(word.toLowerCase());
  return set;
}

export function chunkKey(chunk: CodeChunk): string {
  return `${chunk.path}:${chunk.symbol}:${chunk.startLine}`;
}
