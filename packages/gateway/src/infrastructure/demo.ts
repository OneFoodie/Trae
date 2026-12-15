import type { ModelProvider, ModelRequest, ModelStreamEvent, Usage } from '@loom/protocol';

interface ObservationPayload {
  ok?: boolean;
  summary?: string;
  content?: Array<{ type: string; path?: string; startLine?: number; text?: string }>;
}

function parseObservation(content: string): ObservationPayload {
  const match = content.match(/<untrusted[^>]*>\s*([\s\S]*?)\s*<\/untrusted>\s*$/);
  const jsonText = match ? match[1]! : content;
  try {
    return JSON.parse(jsonText) as ObservationPayload;
  } catch {
    return { ok: false, summary: '无法解析工具结果' };
  }
}

function estimateUsage(req: ModelRequest, out: string): Usage {
  const input = req.messages.map((m) => m.content).join('\n');
  return { inputTokens: Math.ceil(input.length / 4), outputTokens: Math.ceil(out.length / 4) };
}

/** 确定性演示 Provider：读文件并按行号回答，用于离线 demo 与测试；不连接真实 LLM。 */
export class DemoProvider implements ModelProvider {
  readonly name = 'mock';

  async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const last = req.messages[req.messages.length - 1];
    if (!last) {
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
      return;
    }

    if (last.role === 'user') {
      const match = last.content.match(/@([A-Za-z0-9_./-]+)/);
      if (!match?.[1]) {
        const text =
          '当前是演示模式（mock Provider），仅支持按 @文件 做确定性示例分析。\n' +
          '请尝试：解释 @src/auth.ts 中的 verifyPassword 函数；\n' +
          '或在设置中配置模型 API Key 接入真实模型。';
        yield { type: 'thinking', delta: '演示模型：输入中没有 @文件 引用，给出演示模式使用说明。' };
        for (let i = 0; i < text.length; i += 24) {
          yield { type: 'text', delta: text.slice(i, i + 24) };
        }
        yield { type: 'done', stopReason: 'end_turn', usage: estimateUsage(req, text) };
        return;
      }
      const path = match[1];
      const thinking = `演示模型：先读取 ${path} 确认函数实现，再基于行号回答。`;
      yield { type: 'thinking', delta: thinking };
      yield {
        type: 'tool_use',
        call: { callId: `demo-${Date.now()}`, tool: 'read_file', input: { path } },
      };
      yield { type: 'done', stopReason: 'tool_use', usage: estimateUsage(req, path) };
      return;
    }

    if (last.role === 'tool') {
      const payload = parseObservation(last.content);
      if (payload.ok === false) {
        const text = `读取失败：${payload.summary ?? '未知错误'}`;
        yield { type: 'thinking', delta: '演示模型：工具返回失败，直接汇报原因。' };
        yield { type: 'text', delta: text };
        yield { type: 'done', stopReason: 'end_turn', usage: estimateUsage(req, text) };
        return;
      }
      const code = payload.content?.find((block) => block.type === 'code');
      const codeText = code?.text ?? '';
      const lines = codeText.split('\n');
      let targetIdx = lines.findIndex((line) =>
        /\bfunction\s+\w+|\bdef\s+\w+|\bconst\s+\w+\s*=\s*(async\s*)?\(/.test(line),
      );
      if (targetIdx < 0) targetIdx = 0;
      const rawLine = lines[targetIdx] ?? '';
      const signature = rawLine.replace(/^\d+:\s*/, '');
      const lineNo = (code?.startLine ?? 1) + targetIdx;
      const nameMatch = signature.match(/function\s+(\w+)|def\s+(\w+)|const\s+(\w+)/);
      const fnName = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '该函数';
      const filePath = code?.path ?? '未知文件';
      const answer =
        `结论：${filePath}:${lineNo} 的 ${fnName} 是核心函数，签名如下：\n\n  ${lineNo}: ${signature}\n\n` +
        `依据：已读取 ${filePath}（${payload.summary ?? '内容已返回'}）。\n` +
        '说明：当前是演示模型的确定性输出；接入真实模型请使用 --provider openai 并配置环境变量。';
      yield { type: 'thinking', delta: '演示模型：从 read_file 结果中提取函数签名与行号。' };
      for (let i = 0; i < answer.length; i += 24) {
        yield { type: 'text', delta: answer.slice(i, i + 24) };
      }
      yield { type: 'done', stopReason: 'end_turn', usage: estimateUsage(req, answer) };
      return;
    }

    const text = '演示模型：本轮没有待处理的用户输入。';
    yield { type: 'text', delta: text };
    yield { type: 'done', stopReason: 'end_turn', usage: estimateUsage(req, text) };
  }
}
