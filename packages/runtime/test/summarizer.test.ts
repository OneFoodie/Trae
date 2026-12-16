import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from '@loom/protocol';
import { createStructuredSummarizer, type SummaryCompletionClient } from '../src/infrastructure/summarizer.ts';

test('createStructuredSummarizer 解析模型 JSON、合并 previous 并携带上下文', async () => {
  let captured: ModelMessage[] | undefined;
  const client: SummaryCompletionClient = {
    async complete(req) {
      captured = req.messages;
      return {
        text: '```json\n{"goal":"新目标","done":["步骤2"],"facts":["事实2"],"open":["待办2"],"files":{"b.ts":"h2"},"avoid":["坑2"]}\n```',
      };
    },
  };
  const summarizer = createStructuredSummarizer(client, {
    onError: () => {
      throw new Error('不应触发错误');
    },
  });
  const result = await summarizer(
    [
      { role: 'user', content: '请修复登录' },
      { role: 'assistant', content: '', toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'a.ts' } }] },
    ],
    {
      goal: '旧目标',
      done: ['步骤1'],
      facts: ['事实1'],
      open: [],
      files: { 'a.ts': 'h1' },
      avoid: ['坑1'],
    },
  );
  assert.ok(result);
  assert.equal(result.goal, '新目标');
  assert.deepEqual(result.done, ['步骤1', '步骤2']);
  assert.deepEqual(result.facts, ['事实1', '事实2']);
  assert.deepEqual(result.files, { 'a.ts': 'h1', 'b.ts': 'h2' });
  assert.equal(captured?.length, 2);
  assert.equal(captured?.[0]?.role, 'system');
  assert.match(captured?.[0]?.content ?? '', /json/i);
  const userPayload = JSON.parse(captured?.[1]?.content ?? '{}') as {
    previous?: { goal?: string };
    transcript?: string;
  };
  assert.equal(userPayload.previous?.goal, '旧目标');
  assert.match(userPayload.transcript ?? '', /请修复登录/);
  assert.match(userPayload.transcript ?? '', /tool_calls: read_file/);
});

test('createStructuredSummarizer 在调用失败或输出非法时返回 null 并回调 onError', async () => {
  const errors: unknown[] = [];
  const failing = createStructuredSummarizer(
    {
      async complete() {
        throw new Error('network down');
      },
    },
    { onError: (err) => errors.push(err) },
  );
  assert.equal(await failing([{ role: 'user', content: 'x' }], undefined), null);
  assert.equal(errors.length, 1);

  const invalid = createStructuredSummarizer(
    {
      async complete() {
        return { text: 'not json at all' };
      },
    },
    { onError: (err) => errors.push(err) },
  );
  assert.equal(await invalid([{ role: 'user', content: 'x' }], undefined), null);
  assert.equal(errors.length, 2);
});

test('F-13 结构化摘要模板固定包含目标/已完成/文件/命令/失败/待验证/下一步并合并', async () => {
  let systemPrompt = '';
  const client: SummaryCompletionClient = {
    async complete(req) {
      systemPrompt = req.messages[0]?.content ?? '';
      return {
        text: JSON.stringify({
          goal: '实现 F-13',
          done: ['升级摘要模板'],
          files: { 'summary.ts': 'h1' },
          commands: ['npm test → 通过'],
          failures: ['首次类型错误'],
          open: ['补充回归测试'],
          nextSteps: ['运行完整测试'],
          facts: ['保持旧字段兼容'],
          avoid: ['不要丢弃失败原因'],
        }),
      };
    },
  };
  const summarizer = createStructuredSummarizer(client);
  const result = await summarizer([{ role: 'user', content: '实现 F-13' }], undefined);
  assert.ok(result);
  const prompt = systemPrompt;
  for (const keyword of ['goal', 'done', 'files', 'commands', 'failures', 'open', 'nextSteps', '避免']) {
    assert.match(prompt, new RegExp(keyword));
  }
  assert.deepEqual(result.commands, ['npm test → 通过']);
  assert.deepEqual(result.failures, ['首次类型错误']);
  assert.deepEqual(result.nextSteps, ['运行完整测试']);

  const merged = await summarizer([{ role: 'user', content: '继续' }], {
    ...result,
    commands: ['npm test → 通过', 'npm run build → 通过'],
    nextSteps: ['提交评审'],
  });
  assert.ok(merged);
  assert.deepEqual(merged.commands, ['npm test → 通过', 'npm run build → 通过']);
  assert.deepEqual(merged.nextSteps, ['提交评审', '运行完整测试']);
  assert.ok(merged.facts?.includes('保持旧字段兼容'));
});
