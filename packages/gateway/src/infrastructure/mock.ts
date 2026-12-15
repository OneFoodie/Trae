import type {
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  ToolCall,
  Usage,
} from '@loom/protocol';

export interface MockTurn {
  thinking?: string;
  text?: string;
  toolCalls?: ToolCall[];
  stopReason?: 'end_turn' | 'tool_use' | 'max_tokens';
  usage?: Usage;
}

export type MockScript = MockTurn[] | ((req: ModelRequest, step: number) => MockTurn | Promise<MockTurn>);

/** 测试用确定性 Provider：按脚本产出流式事件。 */
export class MockModelProvider implements ModelProvider {
  readonly name = 'mock';
  private step = 0;

  constructor(private readonly script: MockScript) {}

  async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const turn =
      typeof this.script === 'function'
        ? await this.script(req, this.step)
        : (this.script[this.step] ?? { text: '（脚本结束）' });
    this.step++;

    if (turn.thinking) {
      yield { type: 'thinking', delta: turn.thinking };
    }
    if (turn.text) {
      yield { type: 'text', delta: turn.text };
    }
    for (const call of turn.toolCalls ?? []) {
      yield { type: 'tool_use', call };
    }
    const hasCalls = (turn.toolCalls?.length ?? 0) > 0;
    const inputText = req.messages.map((m) => m.content).join('\n');
    yield {
      type: 'done',
      stopReason: turn.stopReason ?? (hasCalls ? 'tool_use' : 'end_turn'),
      usage: turn.usage ?? {
        inputTokens: Math.ceil(inputText.length / 4),
        outputTokens: Math.ceil(((turn.thinking ?? '') + (turn.text ?? '')).length / 4),
      },
    };
  }
}
