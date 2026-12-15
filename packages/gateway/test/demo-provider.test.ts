import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelStreamEvent } from '@loom/protocol';
import { DemoProvider } from '../src/infrastructure/demo.ts';

async function collect(provider: DemoProvider, content: string): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.infer({
    messages: [{ role: 'user', content }],
    tools: [],
  })) {
    events.push(event);
  }
  return events;
}

test('DemoProvider：无 @文件引用时返回演示模式说明，不读取默认文件', async () => {
  const events = await collect(new DemoProvider(), '111');
  const toolUse = events.find((event) => event.type === 'tool_use');
  assert.equal(toolUse, undefined);
  const text = events
    .filter((event): event is Extract<ModelStreamEvent, { type: 'text' }> => event.type === 'text')
    .map((event) => event.delta)
    .join('');
  assert.match(text, /演示模式/);
  assert.match(text, /@文件/);
  assert.match(text, /配置模型 API Key/);
  assert.equal(events.at(-1)?.type, 'done');
});

test('DemoProvider：带 @文件引用时触发 read_file 并提取函数签名', async () => {
  const events = await collect(new DemoProvider(), '解释 @src/auth.ts 中的 verifyPassword');
  const toolUse = events.find((event) => event.type === 'tool_use');
  assert.ok(toolUse && toolUse.type === 'tool_use');
  assert.equal(toolUse.call.tool, 'read_file');
  assert.deepEqual(toolUse.call.input, { path: 'src/auth.ts' });

  const toolResult = JSON.stringify({
    ok: true,
    summary: '读取 src/auth.ts 第 1-30 行',
    content: [
      {
        type: 'code',
        path: 'src/auth.ts',
        startLine: 1,
        text: '1: // auth\n13: export async function verifyPassword(input: string): Promise<boolean> {',
      },
    ],
  });
  const answerEvents: ModelStreamEvent[] = [];
  for await (const event of new DemoProvider().infer({
    messages: [
      { role: 'user', content: '解释 @src/auth.ts' },
      { role: 'tool', toolCallId: toolUse.call.callId, name: 'read_file', content: toolResult },
    ],
    tools: [],
  })) {
    answerEvents.push(event);
  }
  const text = answerEvents
    .filter((event): event is Extract<ModelStreamEvent, { type: 'text' }> => event.type === 'text')
    .map((event) => event.delta)
    .join('');
  assert.match(text, /src\/auth\.ts/);
  assert.match(text, /verifyPassword/);
});
