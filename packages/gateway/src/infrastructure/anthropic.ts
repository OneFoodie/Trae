import {
  classifyModelError,
  ModelRequestError,
  modelErrorKindForStatus,
  type ModelCapabilities,
  type ModelMessage,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolCall,
  type Usage,
} from '@loom/protocol';
import { resolveModelCapabilities } from '../domain/capabilities.ts';
import { assertEgressAllowed, parseEgressAllowlist } from '../domain/egress.ts';
import { tryParseJsonWithRepair } from '../domain/json-repair.ts';
import { Redactor, redactMessages } from '../domain/redaction.ts';
import { fetchWithRetry } from './fetch.ts';

export interface AnthropicProviderConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  name?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  egressAllowlist?: string[];
  redactSecrets?: boolean;
}

interface AnthropicBlock {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: unknown;
  content?: unknown;
  tool_use_id?: string;
}

interface AnthropicStreamMessage {
  type?: string;
  index?: number;
  content_block?: AnthropicBlock;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
  usage?: { input_tokens?: number; output_tokens?: number };
}

function toAnthropicPayload(messages: ModelMessage[]): {
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
} {
  const systemParts: string[] = [];
  const out: Array<{ role: 'user' | 'assistant'; content: unknown[] }> = [];
  const pushBlocks = (role: 'user' | 'assistant', blocks: unknown[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content.trim().length > 0) systemParts.push(message.content);
      continue;
    }
    if (message.role === 'user') {
      const blocks: unknown[] = [];
      if (message.content.trim().length > 0) blocks.push({ type: 'text', text: message.content });
      for (const image of message.images ?? []) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: image.mimeType, data: image.dataBase64 },
        });
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
      pushBlocks('user', blocks);
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: unknown[] = [];
      if (message.content.trim().length > 0) blocks.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.callId, name: call.tool, input: call.input });
      }
      pushBlocks('assistant', blocks);
      continue;
    }
    if (message.role === 'tool') {
      pushBlocks('user', [
        {
          type: 'tool_result',
          tool_use_id: message.toolCallId ?? '',
          content: message.content,
        },
      ]);
    }
  }
  const normalized = out.map((entry) => ({
    role: entry.role,
    content:
      entry.content.length === 1 && (entry.content[0] as AnthropicBlock).type === 'text'
        ? (entry.content[0] as { text: string }).text
        : entry.content,
  }));
  const system = systemParts.join('\n\n');
  return { ...(system.length > 0 ? { system } : {}), messages: normalized };
}

function mapStopReason(raw: string | null | undefined, hasToolCalls: boolean): 'end_turn' | 'tool_use' | 'max_tokens' {
  if (hasToolCalls || raw === 'tool_use') return 'tool_use';
  if (raw === 'max_tokens') return 'max_tokens';
  return 'end_turn';
}

/** Anthropic Messages API 原生流式 Provider（协议归一为统一 ModelStreamEvent）。 */
export class AnthropicProvider implements ModelProvider {
  readonly name: string;
  readonly capabilities: ModelCapabilities;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly egressAllowlist: string[];
  private readonly redactSecrets: boolean;

  constructor(config: AnthropicProviderConfig) {
    if (!config.apiKey) throw new Error('AnthropicProvider 需要 apiKey');
    if (!config.model) throw new Error('AnthropicProvider 需要 model');
    this.name = config.name ?? 'anthropic';
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/+$/, '');
    this.maxTokens = config.maxTokens ?? 4096;
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.egressAllowlist = config.egressAllowlist ?? parseEgressAllowlist();
    this.redactSecrets = config.redactSecrets ?? true;
    this.capabilities = resolveModelCapabilities(this.model, 'anthropic');
  }

  async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    assertEgressAllowed(`${this.baseUrl}/messages`, this.egressAllowlist);
    const redactor = new Redactor();
    const safeMessages = this.redactSecrets ? redactMessages(req.messages, redactor) : req.messages;
    const payload = toAnthropicPayload(safeMessages);
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.maxTokens,
      stream: true,
      messages: payload.messages,
    };
    if (payload.system) body.system = payload.system;
    if (req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await fetchWithRetry(this.fetchImpl, `${this.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal,
      });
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
    const toolBlocks = new Map<number, { id: string; name: string; json: string }>();
    let buffer = '';
    let finishReason: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let textChars = 0;
    let streamDone = false;

    const handleEvent = (raw: string): ModelStreamEvent[] => {
      const events: ModelStreamEvent[] = [];
      let message: AnthropicStreamMessage;
      try {
        message = JSON.parse(raw) as AnthropicStreamMessage;
      } catch {
        return events;
      }
      switch (message.type) {
        case 'message_start':
          inputTokens = message.message?.usage?.input_tokens ?? inputTokens;
          outputTokens = message.message?.usage?.output_tokens ?? outputTokens;
          break;
        case 'content_block_start': {
          const block = message.content_block;
          const index = message.index ?? 0;
          if (block?.type === 'tool_use') {
            toolBlocks.set(index, { id: block.id ?? `tool-${index}`, name: block.name ?? '', json: '' });
          } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            const text = this.redactSecrets ? redactor.restore(block.text) : block.text;
            textChars += text.length;
            events.push({ type: 'text', delta: text });
          }
          break;
        }
        case 'content_block_delta': {
          const delta = message.delta;
          const index = message.index ?? 0;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            const text = this.redactSecrets ? redactor.restore(delta.text) : delta.text;
            textChars += text.length;
            events.push({ type: 'text', delta: text });
          } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            const thinking = this.redactSecrets ? redactor.restore(delta.thinking) : delta.thinking;
            events.push({ type: 'thinking', delta: thinking });
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const block = toolBlocks.get(index);
            if (block) block.json += delta.partial_json;
          }
          break;
        }
        case 'message_delta':
          if (message.delta?.stop_reason) finishReason = message.delta.stop_reason;
          if (typeof message.usage?.output_tokens === 'number') outputTokens = message.usage.output_tokens;
          break;
        default:
          break;
      }
      return events;
    };

    const consume = (chunk: string): ModelStreamEvent[] => {
      const events: ModelStreamEvent[] = [];
      buffer += chunk;
      while (true) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data.length === 0 || data === '[DONE]') continue;
        events.push(...handleEvent(data));
      }
      return events;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          break;
        }
        for (const event of consume(decoder.decode(value, { stream: true }))) yield event;
      }
      for (const event of consume(`${decoder.decode()} \n`)) yield event;
    } finally {
      if (!streamDone) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }

    const toolCalls: ToolCall[] = [...toolBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, block]) => block.name.length > 0)
      .map(([index, block]) => {
        let input: Record<string, unknown> = {};
        if (block.json.trim().length > 0) {
          const parsed = tryParseJsonWithRepair(block.json);
          if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
            input = parsed.value as Record<string, unknown>;
          }
        }
        return {
          callId: block.id || `call-${index + 1}`,
          tool: block.name,
          input: this.redactSecrets ? redactor.restoreValue(input) : input,
        };
      });
    for (const call of toolCalls) yield { type: 'tool_use', call };
    const usage: Usage = {
      inputTokens: inputTokens || Math.ceil(JSON.stringify(safeMessages).length / 4),
      outputTokens: outputTokens || Math.ceil(textChars / 4),
    };
    yield { type: 'done', stopReason: mapStopReason(finishReason, toolCalls.length > 0), usage };
  }
}
