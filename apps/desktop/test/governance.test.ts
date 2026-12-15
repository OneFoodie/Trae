import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AnyLoomEvent } from '@loom/protocol';
import type { CapabilityReport } from '@loom/sandbox';
import type { AuditRecord } from '@loom/runtime';
import { buildGovernanceReport } from '../server/domain/governance.ts';
import { readAuditRecords } from '../server/infrastructure/audit-reader.ts';

const capability: CapabilityReport = {
  platform: 'win32',
  defaultTier: 'A',
  highestAvailable: 'A',
  untrustedTier: 'A',
  warnings: ['Windows 无 landlock 等价物，A 档仅做资源与工作区约束'],
  tiers: {
    A: { tier: 'A', available: true, backend: 'Job Object' },
    B: { tier: 'B', available: false, backend: 'WSL2/Docker container', reason: '未检测到 WSL2/Docker' },
    C: { tier: 'C', available: false, backend: 'Cloud Hypervisor / WHPX', reason: '需要虚拟化' },
  },
};

const events: AnyLoomEvent[] = [
  { seq: 1, sessionId: 's1', type: 'user.message', data: { text: '扫描仓库' }, ts: 1 },
  { seq: 2, sessionId: 's1', type: 'tool.call', data: { callId: 'c1', tool: 'read_file', input: { path: 'a.ts' }, risk: 'allow' }, ts: 2 },
  { seq: 3, sessionId: 's1', type: 'tool.result', data: { callId: 'c1', ok: true, summary: 'ok' }, ts: 3 },
  { seq: 4, sessionId: 's1', type: 'tool.call', data: { callId: 'c2', tool: 'run_command', input: { command: 'rm -rf .' }, risk: 'ask' }, ts: 4 },
  { seq: 5, sessionId: 's1', type: 'approval.request', data: { callId: 'c2', command: 'rm -rf .', reason: '破坏性命令' }, ts: 5 },
  { seq: 6, sessionId: 's1', type: 'tool.result', data: { callId: 'c2', ok: true, summary: '已执行' }, ts: 6 },
  { seq: 7, sessionId: 's1', type: 'tool.call', data: { callId: 'c3', tool: 'read_file', input: { path: '.env' }, risk: 'deny' }, ts: 7 },
  { seq: 8, sessionId: 's1', type: 'tool.result', data: { callId: 'c3', ok: false, summary: '禁止访问敏感文件' }, ts: 8 },
  { seq: 9, sessionId: 's1', type: 'tool.call', data: { callId: 'c4', tool: 'run_command', input: { command: 'git push -f' }, risk: 'ask' }, ts: 9 },
  { seq: 10, sessionId: 's1', type: 'approval.request', data: { callId: 'c4', command: 'git push -f', reason: '会修改远端' }, ts: 10 },
  { seq: 11, sessionId: 's1', type: 'tool.result', data: { callId: 'c4', ok: false, summary: '审批被拒绝' }, ts: 11 },
  { seq: 12, sessionId: 's1', type: 'edit.proposed', data: { callId: 'e1', file: 'src/a.ts', beforeHash: 'aaaaaaa1', afterHash: 'bbbbbbb2', hunks: [] }, ts: 12 },
  { seq: 13, sessionId: 's1', type: 'edit.undone', data: { restored: ['src/a.ts'], skipped: [], mode: 'last' }, ts: 13 },
  { seq: 14, sessionId: 's1', type: 'error', data: { code: 'E1', message: '示例错误', retryable: false }, ts: 14 },
  { seq: 15, sessionId: 's1', type: 'turn.finished', data: { usage: { inputTokens: 100, outputTokens: 50 }, durationMs: 12, outcome: 'completed' }, ts: 15 },
] as unknown as AnyLoomEvent[];

function auditFixture(): AuditRecord {
  return {
    version: 1,
    sessionId: 's1',
    runId: 'run-1',
    user: 'tester',
    model: 'mock',
    startedAt: 1000,
    durationMs: 120,
    outcome: 'completed',
    usage: { inputTokens: 30, outputTokens: 10 },
    toolCalls: [],
    toolResults: [],
    approvals: [],
    deniedActions: [{ callId: 'x', tool: 'read_file', reason: '策略拒绝' }],
    changedFiles: [{ file: 'src/a.ts', beforeHash: 'a', afterHash: 'b' }],
    undos: [],
    errors: [],
  };
}

test('buildGovernanceReport 汇总沙箱、策略审批、用量变更与审计', () => {
  const report = buildGovernanceReport({
    sessionId: 's1',
    tier: 'A',
    capability,
    events,
    auditRecords: [auditFixture()],
    auditFile: '/tmp/audit/s1.jsonl',
    generatedAt: 9999,
  });
  assert.equal(report.sessionId, 's1');
  assert.equal(report.generatedAt, 9999);
  assert.equal(report.sandbox.tier, 'A');
  assert.equal(report.sandbox.backend, 'Job Object');
  assert.match(report.sandbox.isolation, /本地受限进程/);
  assert.equal(report.sandbox.warnings.length, 1);
  assert.deepEqual(
    report.sandbox.tiers.map((item) => [item.tier, item.available]),
    [
      ['A', true],
      ['B', false],
      ['C', false],
    ],
  );
  assert.equal(report.sandbox.tiers[1]?.reason, '未检测到 WSL2/Docker');

  assert.equal(report.policy.toolCalls, 4);
  assert.deepEqual(report.policy.risks, { allow: 1, ask: 2, deny: 1, other: 0 });
  assert.equal(report.policy.approvals.total, 2);
  assert.equal(report.policy.approvals.approved, 1);
  assert.equal(report.policy.approvals.rejected, 1);
  assert.equal(report.policy.approvals.pending, 0);
  assert.deepEqual(
    report.policy.approvals.history.map((item) => [item.callId, item.decision]),
    [
      ['c2', 'approved'],
      ['c4', 'rejected'],
    ],
  );
  assert.equal(report.policy.deniedActions.length, 2);
  assert.ok(report.policy.deniedActions.some((item) => item.callId === 'c3' && item.reason === '策略拒绝'));
  assert.ok(report.policy.deniedActions.some((item) => item.callId === 'c4' && item.reason === '审批被拒绝'));

  assert.deepEqual(report.usage, {
    turns: 1,
    inputTokens: 100,
    outputTokens: 50,
    toolCalls: 4,
    edits: 1,
    undos: 1,
    errors: 1,
  });
  assert.deepEqual(report.changes.editedFiles, [
    { file: 'src/a.ts', beforeHash: 'aaaaaaa1', afterHash: 'bbbbbbb2' },
  ]);
  assert.equal(report.changes.undoneCount, 1);
  assert.deepEqual(report.errors, [{ code: 'E1', message: '示例错误' }]);

  assert.equal(report.audit.file, '/tmp/audit/s1.jsonl');
  assert.equal(report.audit.recordCount, 1);
  assert.deepEqual(report.audit.recent, [
    {
      runId: 'run-1',
      startedAt: 1000,
      durationMs: 120,
      outcome: 'completed',
      inputTokens: 30,
      outputTokens: 10,
      changedFiles: 1,
      approvals: 0,
      denied: 1,
      errors: 0,
    },
  ]);
});

test('buildGovernanceReport 标记待审批请求并处理无事件场景', () => {
  const pendingEvents = [
    { seq: 1, sessionId: 's2', type: 'tool.call', data: { callId: 'p1', tool: 'run_command', input: {}, risk: 'ask' }, ts: 1 },
    { seq: 2, sessionId: 's2', type: 'approval.request', data: { callId: 'p1', command: 'npm publish', reason: '出网' }, ts: 2 },
  ] as unknown as AnyLoomEvent[];
  const report = buildGovernanceReport({
    sessionId: 's2',
    tier: 'A',
    capability,
    events: pendingEvents,
    auditRecords: [],
  });
  assert.equal(report.policy.approvals.pending, 1);
  assert.equal(report.policy.approvals.history[0]?.decision, 'pending');
  assert.equal(report.audit.file, null);
  assert.equal(report.audit.recordCount, 0);

  const empty = buildGovernanceReport({
    sessionId: 's3',
    tier: 'A',
    capability,
    events: [],
    auditRecords: [],
  });
  assert.equal(empty.policy.toolCalls, 0);
  assert.equal(empty.usage.turns, 0);
  assert.equal(empty.changes.editedFiles.length, 0);
});

test('readAuditRecords 容错读取 JSONL 审计记录', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-gov-audit-'));
  try {
    const file = path.join(root, 'audit.jsonl');
    assert.deepEqual(await readAuditRecords(file), []);
    const valid = JSON.stringify(auditFixture());
    await fs.writeFile(
      file,
      [valid, '', '{broken', JSON.stringify({ version: 2, runId: 'bad' }), valid].join('\n'),
      'utf8',
    );
    const records = await readAuditRecords(file);
    assert.equal(records.length, 2);
    assert.equal(records[0]?.runId, 'run-1');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
