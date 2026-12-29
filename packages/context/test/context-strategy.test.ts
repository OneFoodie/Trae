import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from '@loom/protocol';
import {
  ContextEngine,
  SUMMARY_PREFIX,
  type ElidedObservationSink,
  type StructuredSummarizer,
  type StructuredSummary,
} from '../src/index.ts';

const LONG_CONTENT = 'A'.repeat(1600); // 约 400 tokens

function singleTurnToolHistory(): ModelMessage[] {
  return [
    { role: 'user', content: '任务' },
    { role: 'assistant', content: '读取文件' },
    { role: 'tool', toolCallId: 'c1', name: 'read_file', content: LONG_CONTENT },
    { role: 'tool', toolCallId: 'c2', name: 'read_file', content: 'short-2' },
    { role: 'tool', toolCallId: 'c3', name: 'read_file', content: 'short-3' },
    { role: 'tool', toolCallId: 'c4', name: 'read_file', content: 'short-4' },
  ];
}

function memorySink(): { sink: ElidedObservationSink; stored: Array<{ text: string; kind?: string }> } {
  const stored: Array<{ text: string; kind?: string }> = [];
  return {
    stored,
    sink: {
      put(text: string, kind?: string) {
        stored.push({ text, ...(kind !== undefined ? { kind } : {}) });
        return { id: 'art-9', bytes: text.length, summary: `tool · ${text.length} chars` };
      },
    },
  };
}

const mockSummary: StructuredSummary = {
  goal: '汇总旧历史',
  done: [],
  facts: ['fact-1'],
  open: [],
  files: {},
  avoid: [],
};

test('T1 elide：省略过期的长工具观察，保留最近工具观察且不修改输入历史', () => {
  const history = singleTurnToolHistory();
  const engine = new ContextEngine({
    limitTokens: 1000,
    compactAtRatio: 0.3,
    contract: 'contract',
    policy: { strategy: 'elide' },
  });
  const result = engine.assemble({ history });
  assert.equal(result.elision?.count, 1);
  assert.equal(result.elision?.rehydratable, false);
  assert.deepEqual(result.elision?.artifactIds, []);
  assert.ok((result.elision?.elidedTokens ?? 0) > 200);

  const toolMessages = result.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 4);
  assert.ok(toolMessages[0]!.content.startsWith('[工具输出已省略]'));
  assert.match(toolMessages[0]!.content, /read_file/);
  assert.match(toolMessages[0]!.content, /重新调用/);
  assert.equal(toolMessages[1]!.content, 'short-2');
  assert.equal(toolMessages[3]!.content, 'short-4');

  assert.equal(result.budget.compacted, true);
  assert.ok((result.budget.breakdown?.elidedTokens ?? 0) > 0);
  assert.equal(result.budget.breakdown?.rehydratable, 0);
  assert.equal(result.budget.elision?.count, 1);

  assert.ok(result.persistent.some((m) => m.content.startsWith('[工具输出已省略]')));
  assert.ok(!result.persistent.some((m) => m.content.includes(LONG_CONTENT)));
  assert.equal(history[2]!.content, LONG_CONTENT, '不应原地修改调用方历史对象');
});

test('T2 recoverable：省略的完整输出写入外置存储，占位符带 artifact id 提示回取', () => {
  const { sink, stored } = memorySink();
  const engine = new ContextEngine({
    limitTokens: 1000,
    compactAtRatio: 0.3,
    contract: 'contract',
    policy: { strategy: 'recoverable' },
    elisionSink: sink,
  });
  const result = engine.assemble({ history: singleTurnToolHistory() });
  assert.equal(result.elision?.count, 1);
  assert.equal(result.elision?.rehydratable, true);
  assert.deepEqual(result.elision?.artifactIds, ['art-9']);
  const firstTool = result.messages.find((m) => m.role === 'tool');
  assert.ok(firstTool?.content.includes('art-9'));
  assert.ok(firstTool?.content.includes('read_artifact'));
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.text, LONG_CONTENT);
  assert.equal(stored[0]!.kind, 'tool:read_file');
  assert.equal(result.budget.breakdown?.rehydratable, 1);
});

test('T4 staged：先省略并可回取，仍超水位再摘要；相比 T0 off 使用更少 token', async () => {
  const history: ModelMessage[] = [
    { role: 'user', content: 'first task' },
    { role: 'assistant', content: '读取文件' },
    { role: 'tool', toolCallId: 'c1', name: 'read_file', content: LONG_CONTENT },
    { role: 'user', content: 'B'.repeat(500) },
    { role: 'user', content: 'C'.repeat(500) },
  ];
  const stagedCalls: ModelMessage[][] = [];
  const stagedSummarizer: StructuredSummarizer = async (messages) => {
    stagedCalls.push(messages.map((m) => ({ ...m })));
    return mockSummary;
  };
  const stagedSink = memorySink();
  const staged = new ContextEngine({
    limitTokens: 500,
    compactAtRatio: 0.5,
    contract: 'contract',
    policy: { strategy: 'staged', keepRecentTurns: 0, keepRecentTools: 0, maxToolObservationTokens: 100 },
    summarizer: stagedSummarizer,
    elisionSink: stagedSink.sink,
  });
  const stagedResult = await staged.assembleAsync({ history });
  assert.equal(stagedResult.elision?.count, 1);
  assert.deepEqual(stagedResult.elision?.artifactIds, ['art-9']);
  assert.equal(stagedCalls.length, 1, '省略后仍超水位时应触发摘要');
  assert.ok(
    stagedResult.messages.some(
      (m) => m.role === 'system' && m.content.startsWith(SUMMARY_PREFIX),
    ),
    '应包含结构化摘要消息',
  );
  assert.ok(!stagedResult.messages.some((m) => m.content === 'first task'));
  assert.ok(stagedResult.messages.some((m) => m.content === 'C'.repeat(500)));
  assert.ok(stagedResult.budget.used <= 500);

  const offCalls: ModelMessage[][] = [];
  const off = new ContextEngine({
    limitTokens: 500,
    compactAtRatio: 0.5,
    contract: 'contract',
    policy: { strategy: 'off', keepRecentTurns: 0, keepRecentTools: 0, maxToolObservationTokens: 100 },
    summarizer: async (messages) => {
      offCalls.push(messages.map((m) => ({ ...m })));
      return mockSummary;
    },
  });
  const offResult = await off.assembleAsync({ history });
  assert.equal(offResult.elision, undefined);
  assert.equal(offCalls.length, 0, 'T0 不主动省略或摘要');
  assert.equal(offResult.budget.breakdown?.elidedTokens, undefined);
  assert.ok(offResult.budget.compacted, '超出硬上限时仍有截断兜底');
  assert.ok(
    stagedResult.budget.used < offResult.budget.used,
    `T4 used=${stagedResult.budget.used} 应低于 T0 used=${offResult.budget.used}`,
  );
});

test('策略水位以下不触发省略，保持原状', () => {
  const engine = new ContextEngine({
    limitTokens: 100_000,
    contract: 'contract',
    policy: { strategy: 'staged' },
  });
  const history = singleTurnToolHistory();
  const result = engine.assemble({ history });
  assert.equal(result.elision, undefined);
  assert.equal(result.budget.compacted, false);
  assert.ok(result.messages.some((m) => m.role === 'tool' && m.content === LONG_CONTENT));
});
