import {
  classifyModelError,
  ModelRequestError,
  modelErrorKindForStatus,
  type ModelCapabilities,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelToolSpec,
  type ToolCall,
  type Usage,
} from '@loom/protocol';
import { resolveModelCapabilities } from '../domain/capabilities.ts';
import { assertEgressAllowed, parseEgressAllowlist } from '../domain/egress.ts';
import { parseTextToolCalls, tryParseJsonWithRepair } from '../domain/json-repair.ts';
import { Redactor, redactMessages } from '../domain/redaction.ts';
import { fetchWithRetry } from './fetch.ts';

export interface OpenAiProviderConfig {
  baseUrl?: string;
  apiKey: string;
  model: string;
  name?: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
  egressAllowlist?: string[];
  redactSecrets?: boolean;
}

interface OpenAiToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: OpenAiToolDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function toOpenAiMessage(msg: ModelMessage): Record<string, unknown> {
  if (msg.role === 'user' && msg.images && msg.images.length > 0) {
    return {
      role: 'user',
      content: [
        ...(msg.content.length > 0 ? [{ type: 'text', text: msg.content }] : []),
        ...msg.images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
        })),
      ],
    };
  }
  if (msg.role === 'assistant') {
    const out: Record<string, unknown> = {
      role: 'assistant',
      content: msg.content.length > 0 ? msg.content : msg.toolCalls?.length ? null : msg.content,
    };
    if (msg.reasoning && msg.reasoning.length > 0) {
      // A-15：推理模型（如 DeepSeek reasoning）在多轮工具调用中需要回传 reasoning_content。
      out.reasoning_content = msg.reasoning;
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      out.tool_calls = msg.toolCalls.map((call) => ({
        id: call.callId,
        type: 'function',
        function: { name: call.tool, arguments: JSON.stringify(call.input) },
      }));
    }
    return out;
  }
  if (msg.role === 'tool') {
    return { role: 'tool', tool_call_id: msg.toolCallId, content: msg.content };
  }
  return { role: msg.role, content: msg.content };
}

function toOpenAiTools(tools: ModelToolSpec[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
}

function parseSseDataLines(buffer: string): { events: string[]; rest: string } {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  const events: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data.length > 0) events.push(data);
  }
  return { events, rest };
}

/** 解析单个 SSE data JSON，返回增量事件，并把 tool_call 累积到 accumulator。 */
export function handleOpenAiChunk(
  raw: string,
  accumulator: Map<number, { id: string; name: string; arguments: string }>,
): { events: ModelStreamEvent[]; finishReason?: string; usage?: Usage } {
  const events: ModelStreamEvent[] = [];
  const chunk = JSON.parse(raw) as OpenAiStreamChunk;
  const choice = chunk.choices?.[0];
  const delta = choice?.delta;
  if (delta) {
    const thinking = delta.reasoning_content ?? delta.reasoning;
    if (typeof thinking === 'string' && thinking.length > 0) events.push({ type: 'thinking', delta: thinking });
    if (typeof delta.content === 'string' && delta.content.length > 0) events.push({ type: 'text', delta: delta.content });
    for (const tc of delta.tool_calls ?? []) {
      const index = tc.index ?? 0;
      const current = accumulator.get(index) ?? { id: '', name: '', arguments: '' };
      if (tc.id) current.id = tc.id;
      if (tc.function?.name) current.name += tc.function.name;
      if (tc.function?.arguments) current.arguments += tc.function.arguments;
      accumulator.set(index, current);
    }
  }
  const usage = chunk.usage
    ? { inputTokens: chunk.usage.prompt_tokens ?? 0, outputTokens: chunk.usage.completion_tokens ?? 0 }
    : undefined;
  return { events, finishReason: choice?.finish_reason ?? undefined, usage };
}

function assembleToolCalls(
  accumulator: Map<number, { id: string; name: string; arguments: string }>,
): ToolCall[] {
  const calls: ToolCall[] = [];
  const keys = [...accumulator.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const item = accumulator.get(key)!;
    if (item.name.length === 0) continue;
    let input: Record<string, unknown> = {};
    if (item.arguments.trim().length > 0) {
      const parsed = tryParseJsonWithRepair(item.arguments);
      if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        throw new ModelRequestError(`工具 ${item.name} 的参数不是合法 JSON 对象`, {
          kind: 'tool_arguments',
        });
      }
      input = parsed.value as Record<string, unknown>;
    }
    calls.push({ callId: item.id || `call-${key + 1}`, tool: item.name, input });
  }
  return calls;
}

/** OpenAI 兼容的流式 Provider；协议归一后对外只暴露统一的 ModelStreamEvent。 */
export class OpenAiCompatibleProvider implements ModelProvider {
  readonly name: string;
  readonly capabilities: ModelCapabilities;
  private readonly config: Required<Pick<OpenAiProviderConfig, 'baseUrl' | 'model' | 'timeoutMs'>> & OpenAiProviderConfig;
  private readonly egressAllowlist: string[];
  private readonly redactSecrets: boolean;

  constructor(config: OpenAiProviderConfig) {
    if (!config.apiKey) throw new Error('OpenAiCompatibleProvider 需要 apiKey');
    if (!config.model) throw new Error('OpenAiCompatibleProvider 需要 model');
    this.name = config.name ?? 'openai-compatible';
    this.config = {
      ...config,
      baseUrl: (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: config.model,
      timeoutMs: config.timeoutMs ?? 120_000,
    };
    this.egressAllowlist = config.egressAllowlist ?? parseEgressAllowlist();
    this.redactSecrets = config.redactSecrets ?? true;
    this.capabilities = resolveModelCapabilities(config.model, 'openai');
  }

  async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    assertEgressAllowed(`${this.config.baseUrl}/chat/completions`, this.egressAllowlist);
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const redactor = new Redactor();
    const safeMessages = this.redactSecrets ? redactMessages(req.messages, redactor) : req.messages;
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetchWithRetry(
        fetchImpl,
        `${this.config.baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify({
            model: this.config.model,
            stream: true,
            stream_options: { include_usage: true },
            messages: safeMessages.map(toOpenAiMessage),
            tools: toOpenAiTools(req.tools),
          }),
          signal,
        },
        {
          ...(this.config.maxRetries !== undefined ? { maxRetries: this.config.maxRetries } : {}),
          ...(this.config.retryDelayMs !== undefined ? { retryDelayMs: this.config.retryDelayMs } : {}),
        },
      );
    } catch (err) {
      if (err instanceof ModelRequestError) throw err;
      const info = classifyModelError(err);
      throw new ModelRequestError(info.message, {
        kind: info.kind,
        retryable: info.retryable,
        ...(info.status !== undefined ? { status: info.status } : {}),
      });
    }
    if (!response.ok) {
      const requestId = response.headers.get('x-request-id');
      const suffix = requestId ? ` (request-id: ${requestId})` : '';
      const statusText = response.statusText ? ` ${response.statusText}` : '';
      const bodyText = await response.text().catch(() => '');
      const kind = /content[ -]?policy|safety|敏感内容|内容安全/i.test(bodyText)
        ? 'content_policy'
        : modelErrorKindForStatus(response.status);
      throw new ModelRequestError(`模型请求失败: HTTP ${response.status}${statusText}${suffix}`, {
        kind,
        status: response.status,
      });
    }
    if (!response.body) {
      throw new ModelRequestError('模型响应缺少响应体', { kind: 'server' });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const accumulator = new Map<number, { id: string; name: string; arguments: string }>();
    let buffer = '';
    let finishReason: string | undefined;
    let usage: Usage | undefined;
    let textChars = 0;
    let assistantText = '';
    let streamDone = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const { events: dataLines, rest } = parseSseDataLines(buffer);
        buffer = rest;
        for (const data of dataLines) {
          if (data === '[DONE]') continue;
          const parsed = handleOpenAiChunk(data, accumulator);
          for (const event of parsed.events) {
            if (event.type === 'text') {
              assistantText += event.delta;
              const delta = this.redactSecrets ? redactor.restore(event.delta) : event.delta;
              textChars += delta.length;
              yield { ...event, delta };
            } else if (event.type === 'thinking') {
              const delta = this.redactSecrets ? redactor.restore(event.delta) : event.delta;
              yield { ...event, delta };
            } else {
              yield event;
            }
          }
          if (parsed.finishReason) finishReason = parsed.finishReason;
          if (parsed.usage) usage = parsed.usage;
        }
      }
      // 处理末尾没有换行的残留行。
      for (const data of parseSseDataLines(buffer + '\n').events) {
        if (data === '[DONE]') continue;
        const parsed = handleOpenAiChunk(data, accumulator);
        for (const event of parsed.events) {
          if (event.type === 'text') {
            assistantText += event.delta;
            const delta = this.redactSecrets ? redactor.restore(event.delta) : event.delta;
            textChars += delta.length;
            yield { ...event, delta };
          } else if (event.type === 'thinking') {
            const delta = this.redactSecrets ? redactor.restore(event.delta) : event.delta;
            yield { ...event, delta };
          } else {
            yield event;
          }
        }
        if (parsed.finishReason) finishReason = parsed.finishReason;
        if (parsed.usage) usage = parsed.usage;
      }
    } finally {
      if (!streamDone) {
        await reader.cancel().catch(() => undefined);
      }
      reader.releaseLock();
    }

    const nativeCalls = assembleToolCalls(accumulator);
    const textCalls: ToolCall[] =
      nativeCalls.length === 0 && assistantText.trim().length > 0
        ? parseTextToolCalls(this.redactSecrets ? redactor.restore(assistantText) : assistantText).map((call, index) => ({
            callId: `text-${index + 1}`,
            tool: call.tool,
            input: call.input,
          }))
        : [];
    const toolCalls = [
      ...nativeCalls.map((call) => ({
        ...call,
        input: this.redactSecrets ? redactor.restoreValue(call.input) : call.input,
      })),
      ...textCalls,
    ];
    for (const call of toolCalls) yield { type: 'tool_use', call };

    const finalUsage: Usage = usage ?? {
      inputTokens: Math.ceil(JSON.stringify(safeMessages).length / 4),
      outputTokens: Math.ceil(textChars / 4),
    };
    yield {
      type: 'done',
      stopReason: toolCalls.length > 0 ? 'tool_use' : finishReason === 'length' ? 'max_tokens' : 'end_turn',
      usage: finalUsage,
    };
  }
}
