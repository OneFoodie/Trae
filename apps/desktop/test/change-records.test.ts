import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDraftChangeRecords,
  collectAgentChangeRecords,
  recordsFromAgentHunks,
} from '../src/change-records.ts';

test('change-records：草稿差异按 hunk 生成多行记录与增删统计', () => {
  const before = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n');
  const after = before.replace('line 4', 'line 4 changed').replace('line 10', 'line 10\nline 10b');
  const records = buildDraftChangeRecords(before, after);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.line, 4);
  assert.equal(records[0]?.added, 1);
  assert.equal(records[0]?.deleted, 1);
  assert.match(records[0]?.preview ?? '', /line 4 changed/);
  assert.equal(records[1]?.line, 11);
  assert.equal(records[1]?.added, 1);
  assert.equal(records[1]?.deleted, 0);
  assert.deepEqual(buildDraftChangeRecords(before, before), []);
});

test('change-records：Agent 编辑 hunk 可转为跳转记录', () => {
  const records = recordsFromAgentHunks([
    {
      oldStart: 1,
      oldLines: 1,
      newStart: 3,
      newLines: 1,
      lines: [
        { kind: 'del', text: 'old' },
        { kind: 'add', text: 'new value' },
      ],
    },
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.line, 3);
  assert.equal(records[0]?.source, 'agent');
  assert.equal(records[0]?.preview, 'new value');
});

test('change-records：汇总会话中 Agent 编辑事件（最新在前、带文件路径）', () => {
  const events = [
    {
      type: 'edit.proposed',
      data: {
        file: 'src/a.ts',
        callId: 'c1',
        hunks: [
          {
            oldStart: 1,
            oldLines: 1,
            newStart: 2,
            newLines: 1,
            lines: [
              { kind: 'del', text: 'old' },
              { kind: 'add', text: 'new' },
            ],
          },
        ],
      },
    },
    {
      type: 'edit.proposed',
      data: {
        file: 'src/b.ts',
        callId: 'c2',
        hunks: [
          {
            oldStart: 4,
            oldLines: 0,
            newStart: 5,
            newLines: 1,
            lines: [{ kind: 'add', text: 'added line' }],
          },
        ],
      },
    },
  ];
  const records = collectAgentChangeRecords(events);
  assert.equal(records.length, 2);
  assert.equal(records[0]?.file, 'src/b.ts');
  assert.equal(records[0]?.line, 5);
  assert.equal(records[0]?.preview, 'added line');
  assert.equal(records[1]?.file, 'src/a.ts');
  assert.equal(records[1]?.line, 2);
  assert.equal(records[1]?.callId, 'c1');
  assert.deepEqual(collectAgentChangeRecords([]), []);
  // 已拒绝的 hunk 不再出现在记录中
  const rejected = collectAgentChangeRecords(events, { 'c2:0': 'rejected' });
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.file, 'src/a.ts');
  // 已同意的 hunk 也从待处理记录中移除
  assert.equal(collectAgentChangeRecords(events, { 'c2:0': 'accepted' }).length, 1);
  // 撤销后移除对应文件的记录
  const undone = collectAgentChangeRecords([
    ...events,
    { type: 'edit.undone', data: { mode: 'last', restored: ['src/a.ts'], skipped: [] } },
  ]);
  assert.equal(undone.length, 1);
  assert.equal(undone[0]?.file, 'src/b.ts');
});
