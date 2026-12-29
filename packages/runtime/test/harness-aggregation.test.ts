import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateSubagentOutcomes,
  groupFindingsByFile,
  parseSubagentPayload,
} from '../src/domain/harness/aggregation.ts';

test('parseSubagentPayload：解析标准结论 JSON 并忽略非法 findings 项', () => {
  const parsed = parseSubagentPayload(
    JSON.stringify({
      summary: '  探索完成  ',
      findings: [{ file: 'src/a.ts', line: 3, note: '缺失校验' }, null],
      risks: ['存在不确定项'],
    }),
  );
  assert.equal(parsed.summary, '探索完成');
  assert.deepEqual(parsed.findings, [{ file: 'src/a.ts', line: 3, note: '缺失校验' }]);
  assert.deepEqual(parsed.risks, ['存在不确定项']);
});

test('parseSubagentPayload：非法 JSON 或空 summary 降级为无摘要空结论', () => {
  assert.deepEqual(parseSubagentPayload('not-json'), { findings: [], risks: [] });
  assert.deepEqual(parseSubagentPayload(undefined), { findings: [], risks: [] });
  assert.equal(parseSubagentPayload(JSON.stringify({ summary: '   ' })).summary, undefined);
});

test('groupFindingsByFile：按文件归并结论并忽略空路径', () => {
  const files = groupFindingsByFile([
    { file: 'src/a.ts', note: '缺失校验' },
    { file: '', note: '无效路径' },
    { file: 'src/a.ts', note: '未发现问题' },
  ]);
  assert.equal(files.size, 1);
  assert.deepEqual([...(files.get('src/a.ts') ?? [])], ['缺失校验', '未发现问题']);
});

test('aggregateSubagentOutcomes：同一文件结论不一致时标记 manual_review 冲突', () => {
  const result = aggregateSubagentOutcomes([
    { summary: '探索完成:任务A', files: new Map([['src/a.ts', new Set(['发现缺失校验'])]]) },
    { summary: '审阅完成:任务B', files: new Map([['src/a.ts', new Set(['未发现问题'])]]) },
  ]);
  assert.equal(result.count, 2);
  assert.equal(result.resolution, 'manual_review');
  assert.deepEqual(result.conflicts, ['src/a.ts: 2 个子代理结论不一致']);
  assert.equal(result.summary, '探索完成:任务A；审阅完成:任务B');
});

test('aggregateSubagentOutcomes：结论一致或无共同文件时标记 consistent', () => {
  const consistent = aggregateSubagentOutcomes([
    { summary: 'A', files: new Map([['src/a.ts', new Set(['同一结论'])]]) },
    { summary: 'B', files: new Map([['src/a.ts', new Set(['同一结论'])]]) },
  ]);
  assert.equal(consistent.resolution, 'consistent');
  assert.deepEqual(consistent.conflicts, []);

  const disjoint = aggregateSubagentOutcomes([
    { summary: 'A', files: new Map([['src/a.ts', new Set(['结论1'])]]) },
    { summary: 'B', files: new Map([['src/b.ts', new Set(['结论2'])]]) },
  ]);
  assert.equal(disjoint.resolution, 'consistent');
  assert.deepEqual(disjoint.conflicts, []);
});
