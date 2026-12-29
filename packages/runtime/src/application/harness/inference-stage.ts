import {
  classifyModelError,
  type EventMap,
  type EventType,
  type ModelErrorInfo,
  type ModelMessage,
  type ModelProvider,
  type ModelToolSpec,
  type ProviderStatus,
  type SessionState,
  type ToolCall,
  type Usage,
} from '@loom/protocol';

export interface InferenceStageDeps {
  getProvider: () => ModelProvider;
  getState: () => SessionState;
  setState: (state: SessionState) => void;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
}

export interface InferenceStreamInput {
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  signal: AbortSignal;
}

export type InferenceStreamResult =
  | {
      ok: true;
      text: string;
      reasoning: string;
      calls: ToolCall[];
      stopReason: 'end_turn' | 'tool_use' | 'max_tokens';
      usage: Usage;
    }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; info: ModelErrorInfo; text: string; reasoning: string };

/**
 * 推理阶段：聚合单轮模型流式事件（thinking/text/tool_use/done），负责错误分类与 Provider 降级状态上报。
 * 不修改会话历史与循环结果，由调用方据此决定重试、中止或继续。
 */
export class InferenceStage {
  private providerStatusKey = '';

  constructor(private readonly deps: InferenceStageDeps) {}

  /** 切换 Provider 后重置状态去重缓存（下一条消息生效）。 */
  resetProviderStatus(): void {
    this.providerStatusKey = '';
  }

  emitProviderStatus(status: ProviderStatus): void {
    const key = JSON.stringify(status);
    if (key === this.providerStatusKey) return;
    this.providerStatusKey = key;
    this.deps.emit('provider.status', status);
  }

  syncProviderStatus(): void {
    const provider = this.deps.getProvider();
    const status = provider.getStatus?.();
    if (!status) return;
    if (!status.degraded && !status.offline && this.providerStatusKey === '') {
      this.providerStatusKey = JSON.stringify(status);
      return;
    }
    this.emitProviderStatus(status);
  }

  /** 模型调用失败时上报降级状态（先于 error 事件），返回是否进入离线模式。 */
  reportProviderFailure(info: ModelErrorInfo): boolean {
    const provider = this.deps.getProvider();
    const offlineKinds = new Set(['network', 'timeout', 'rate_limit', 'server', 'unknown']);
    const offline = offlineKinds.has(info.kind);
    const status = provider.getStatus?.() ?? {
      provider: provider.name,
      degraded: true,
      offline,
      message: info.message,
    };
    this.emitProviderStatus({
      provider: status.provider || provider.name,
      degraded: true,
      offline,
      message: offline
        ? `模型服务不可用，已进入离线模式：${info.message}`
        : `模型调用失败（${info.kind}）：${info.message}`,
    });
    return offline;
  }

  async run(input: InferenceStreamInput): Promise<InferenceStreamResult> {
    const provider = this.deps.getProvider();
    const calls: ToolCall[] = [];
    let text = '';
    let reasoning = '';
    let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn';
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    this.syncProviderStatus();
    let failure: unknown;
    try {
      for await (const event of provider.infer({
        messages: input.messages,
        tools: input.tools,
        signal: input.signal,
      })) {
        if (input.signal.aborted) break;
        if (event.type === 'thinking') {
          reasoning += event.delta;
          this.deps.emit('model.thinking', { delta: event.delta });
        } else if (event.type === 'text') {
          if (this.deps.getState() !== 'streaming') this.deps.setState('streaming');
          text += event.delta;
          this.deps.emit('model.delta', { text: event.delta });
        } else if (event.type === 'tool_use') {
          calls.push(event.call);
        } else if (event.type === 'done') {
          stopReason = event.stopReason;
          usage = event.usage;
        }
      }
    } catch (err) {
      failure = err;
    }
    if (failure) {
      const info = classifyModelError(failure);
      if (info.kind === 'aborted' || input.signal.aborted) return { ok: false, aborted: true };
      return { ok: false, aborted: false, info, text, reasoning };
    }
    return { ok: true, text, reasoning, calls, stopReason, usage };
  }
}
