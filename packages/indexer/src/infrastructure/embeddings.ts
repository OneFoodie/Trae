export interface EmbeddingProvider {
  readonly name: string;
  embed(texts: string[]): Promise<number[][]>;
}

function hashToken(token: string): number {
  let hash = 2166136261;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function harvestTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const word of text.match(/[A-Za-z_$][\w$]*/g) ?? []) {
    const lower = word.toLowerCase();
    tokens.push(lower);
    for (const part of lower.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[_\s]+/)) {
      if (part.length >= 2) tokens.push(part);
    }
    if (lower.length >= 3) {
      for (let n = 3; n <= Math.min(5, lower.length); n++) {
        for (let i = 0; i + n <= lower.length; i++) tokens.push(lower.slice(i, i + n));
      }
    }
  }
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    tokens.push(run);
    for (let i = 0; i < run.length - 1; i++) tokens.push(run.slice(i, i + 2));
  }
  return tokens;
}

function normalizeVector(vector: number[]): number[] {
  let norm = 0;
  for (const value of vector) norm += value * value;
  if (norm === 0) {
    const fallback = new Array<number>(vector.length).fill(0);
    fallback[0] = 1;
    return fallback;
  }
  const inv = 1 / Math.sqrt(norm);
  return vector.map((value) => value * inv);
}

/** 离线确定性哈希嵌入：无需外部服务，用于本地语义近似（字符/标识符 n-gram 特征哈希）。 */
export class HashingEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'hashing';
  private readonly dim: number;

  constructor(dim = 256) {
    this.dim = Math.max(16, dim);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.embedOne(text));
  }

  private embedOne(text: string): number[] {
    const vector = new Array<number>(this.dim).fill(0);
    for (const token of harvestTokens(text)) {
      const hash = hashToken(token);
      const index = hash % this.dim;
      const sign = (hash >>> 16) & 1 ? 1 : -1;
      vector[index] = (vector[index] ?? 0) + sign * (1 + Math.log1p(token.length));
    }
    return normalizeVector(vector);
  }
}

export interface OpenAiEmbeddingConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface EmbeddingsResponse {
  data?: Array<{ embedding?: number[]; index?: number }>;
}

/** OpenAI 兼容的 /embeddings 客户端，可接入私有化 embedding 服务。 */
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'openai-embedding';
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAiEmbeddingConfig) {
    if (!config.apiKey) throw new Error('OpenAiEmbeddingProvider 需要 apiKey');
    this.model = config.model ?? 'text-embedding-3-small';
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const signal = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal,
    });
    if (!response.ok) {
      if (response.body) await response.body.cancel().catch(() => undefined);
      throw new Error(`Embedding 请求失败: HTTP ${response.status}`);
    }
    const json = (await response.json()) as EmbeddingsResponse;
    const data = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (data.length !== texts.length || data.some((item) => !Array.isArray(item.embedding))) {
      throw new Error('Embedding 响应数量或格式无效');
    }
    return data.map((item) => item.embedding!);
  }
}
