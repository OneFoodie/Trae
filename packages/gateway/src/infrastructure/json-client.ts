import type { ModelMessage, Usage } from '@loom/protocol';
import { assertEgressAllowed, parseEgressAllowlist } from '../domain/egress.ts';
import { tryParseJsonWithRepair } from '../domain/json-repair.ts';
import { Redactor } from '../domain/redaction.ts';
import { fetchWithRetry } from './fetch.ts';

export interface OpenAiJsonClientConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  temperature?: number;
  useJsonFormat?: boolean;
  fetchImpl?: typeof fetch;
  egressAllowlist?: string[];
  redactSecrets?: boolean;
}

export interface JsonCompletionRequest {
  messages: ModelMessage[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface JsonCompletionResult {
  text: string;
  usage: Usage;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** 非流式 OpenAI 兼容 JSON 补全客户端，用于小模型结构化摘要等旁路任务。 */
export class OpenAiJsonClient {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly temperature: number;
  private readonly useJsonFormat: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly egressAllowlist: string[];
  private readonly redactSecrets: boolean;

  constructor(config: OpenAiJsonClientConfig) {
    if (!config.apiKey) throw new Error('OpenAiJsonClient 需要 apiKey');
    if (!config.model) throw new Error('OpenAiJsonClient 需要 model');
    this.model = config.model;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.maxRetries = config.maxRetries ?? 1;
    this.retryDelayMs = config.retryDelayMs ?? 200;
    this.temperature = config.temperature ?? 0;
    this.useJsonFormat = config.useJsonFormat ?? true;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.egressAllowlist = config.egressAllowlist ?? parseEgressAllowlist();
    this.redactSecrets = config.redactSecrets ?? true;
  }

  private async requestJson(
    messages: ModelMessage[],
    maxTokens: number | undefined,
    signal: AbortSignal,
  ): Promise<{ text: string; usage: Usage }> {
    assertEgressAllowed(`${this.baseUrl}/chat/completions`, this.egressAllowlist);
    const body: Record<string, unknown> = {
      model: this.model,
      temperature: this.temperature,
      stream: false,
      messages: messages.map((msg) => ({ role: msg.role, content: msg.content })),
    };
    if (this.useJsonFormat) body.response_format = { type: 'json_object' };
    if (maxTokens !== undefined) body.max_tokens = maxTokens;

    const response = await fetchWithRetry(
      this.fetchImpl,
      `${this.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      },
      { maxRetries: this.maxRetries, retryDelayMs: this.retryDelayMs },
    );
    if (!response.ok) {
      if (response.body) await response.body.cancel().catch(() => undefined);
      const requestId = response.headers.get('x-request-id');
      const suffix = requestId ? ` (request-id: ${requestId})` : '';
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      throw new Error(`摘要模型请求失败: HTTP ${response.status}${statusText}${suffix}`);
    }
    const json = (await response.json()) as ChatCompletionResponse;
    const text = json.choices?.[0]?.message?.content ?? '';
    if (text.trim().length === 0) throw new Error('摘要模型返回空内容');
    return {
      text,
      usage: {
        inputTokens: json.usage?.prompt_tokens ?? 0,
        outputTokens: json.usage?.completion_tokens ?? 0,
      },
    };
  }

  /** 结构化输出容错链：JSON 抽取/修复 → 失败后带错误提示重试一次。 */
  async complete(req: JsonCompletionRequest): Promise<JsonCompletionResult> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
    const redactor = new Redactor();
    const safeMessages = this.redactSecrets
      ? req.messages.map((message) => ({ ...message, content: redactor.redact(message.content) }))
      : req.messages;

    let result = await this.requestJson(safeMessages, req.maxTokens, signal);
    let restored = this.redactSecrets ? redactor.restore(result.text) : result.text;
    const usage: Usage = { ...result.usage };
    if (this.useJsonFormat) {
      let parsed = tryParseJsonWithRepair(restored);
      if (!parsed.ok) {
        const repairMessages: ModelMessage[] = [
          ...safeMessages,
          { role: 'assistant', content: result.text.slice(0, 4000) },
          {
            role: 'user',
            content:
              '上一次输出不是合法 JSON。请仅输出修复后的合法 JSON，不要包含解释、注释或 Markdown 代码块。',
          },
        ];
        result = await this.requestJson(repairMessages, req.maxTokens, signal);
        usage.inputTokens += result.usage.inputTokens;
        usage.outputTokens += result.usage.outputTokens;
        restored = this.redactSecrets ? redactor.restore(result.text) : result.text;
        parsed = tryParseJsonWithRepair(restored);
        if (!parsed.ok) {
          throw new Error(`摘要模型返回非法 JSON（修复重试后仍失败）: ${parsed.error}`);
        }
      }
      restored = parsed.candidate;
    }
    return { text: restored, usage };
  }
}
