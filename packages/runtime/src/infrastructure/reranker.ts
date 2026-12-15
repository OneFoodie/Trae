import type { SearchResult, SearchReranker } from '@loom/indexer';
import type { SummaryCompletionClient } from './summarizer.ts';

export interface ModelRerankerOptions {
  maxCandidates?: number;
  snippetChars?: number;
  onError?: (err: unknown) => void;
}

const RERANK_SYSTEM_PROMPT = `你是代码检索重排器。请根据用户查询对候选代码块按相关性打分（0~10）。
只输出合法 json：{"scores":[{"index":0,"score":9,"reason":"简短理由"}]}
每个候选都必须给出 score；index 对应输入 candidates 的 index。`;

function parseScores(text: string, count: number): Map<number, { score: number; reason?: string }> | null {
  let body = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body);
  if (fence) body = fence[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    const first = body.indexOf('{');
    const last = body.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    try {
      parsed = JSON.parse(body.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const scores = (parsed as { scores?: unknown }).scores;
  if (!Array.isArray(scores)) return null;
  const result = new Map<number, { score: number; reason?: string }>();
  for (const item of scores) {
    if (item === null || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const index = obj.index;
    const score = obj.score;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count) continue;
    if (typeof score !== 'number' || Number.isNaN(score)) continue;
    result.set(index, {
      score: Math.max(0, Math.min(10, score)),
      ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
    });
  }
  return result.size > 0 ? result : null;
}

/** 用小模型 JSON 客户端对检索候选重排（默认 top-40）；失败时返回原排序不中断检索。 */
export function createModelReranker(
  client: SummaryCompletionClient,
  opts: ModelRerankerOptions = {},
): SearchReranker {
  const maxCandidates = opts.maxCandidates ?? 40;
  const snippetChars = opts.snippetChars ?? 500;
  const onError =
    opts.onError ??
    ((err: unknown) => {
      console.error('[loom] rerank 模型调用失败，保留原排序:', err instanceof Error ? err.message : err);
    });

  return async (query: string, candidates: SearchResult[]): Promise<SearchResult[] | null> => {
    if (candidates.length <= 1) return candidates;
    const pool = candidates.slice(0, maxCandidates);
    const rest = candidates.slice(maxCandidates);
    const payload = {
      query,
      candidates: pool.map((candidate, index) => ({
        index,
        path: candidate.path,
        symbol: candidate.symbol,
        kind: candidate.kind,
        lines: `${candidate.startLine}-${candidate.endLine}`,
        score: candidate.score,
        reason: candidate.reason,
        snippet: candidate.text.slice(0, snippetChars),
      })),
    };
    try {
      const result = await client.complete({
        messages: [
          { role: 'system', content: RERANK_SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(payload) },
        ],
      });
      const scores = parseScores(result.text, pool.length);
      if (!scores) throw new Error('rerank 输出缺少合法 scores');
      const ranked = pool
        .map((candidate, index) => {
          const rankedScore = scores.get(index);
          return {
            candidate: rankedScore
              ? {
                  ...candidate,
                  score: rankedScore.score,
                  reason: `${candidate.reason}+rerank`,
                }
              : candidate,
            sortScore: rankedScore?.score ?? 0,
            index,
          };
        })
        .sort((a, b) => b.sortScore - a.sortScore || a.index - b.index)
        .map((item) => item.candidate);
      return [...ranked, ...rest];
    } catch (err) {
      onError(err);
      return candidates;
    }
  };
}
