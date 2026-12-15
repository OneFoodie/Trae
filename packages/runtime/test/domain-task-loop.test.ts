import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnStallDetector } from '../src/domain/task-loop.ts';
import { parseSubagentConclusion } from '../src/domain/subagent-conclusion.ts';

test('TurnStallDetector：相同调用连续 3 次判定 loop，重规划后重置', () => {
  const detector = new TurnStallDetector();
  assert.equal(detector.recordRound('call-a=>ok', '').stalled, false);
  assert.equal(detector.recordRound('call-a=>ok', '').stalled, false);
  const stall = detector.recordRound('call-a=>ok', '');
  assert.equal(stall.stalled, true);
  assert.equal(stall.code, 'loop');

  detector.resetAfterReplan();
  assert.equal(detector.recordRound('call-a=>ok', '').stalled, false);
});

test('TurnStallDetector：同一失败连续 3 次判定 error_wall', () => {
  const detector = new TurnStallDetector();
  assert.equal(detector.recordRound('round-1', 'fail-a').stalled, false);
  assert.equal(detector.recordRound('round-2', 'fail-a').stalled, false);
  const stall = detector.recordRound('round-3', 'fail-a');
  assert.equal(stall.stalled, true);
  assert.equal(stall.code, 'error_wall');
});

test('parseSubagentConclusion：支持围栏、嵌入 JSON 与纯文本回退', () => {
  const fenced = parseSubagentConclusion(
    '```json\n{"summary":"完成","findings":[{"file":"a.ts","line":3,"note":"ok"}],"risks":["none"]}\n```',
  );
  assert.equal(fenced.summary, '完成');
  assert.equal(fenced.findings[0]?.file, 'a.ts');
  assert.deepEqual(fenced.risks, ['none']);

  const embedded = parseSubagentConclusion('结论如下 {"summary":"嵌入"} 以上');
  assert.equal(embedded.summary, '嵌入');

  const fallback = parseSubagentConclusion('没有结构化输出');
  assert.equal(fallback.summary, '没有结构化输出');
  assert.deepEqual(fallback.findings, []);
});
