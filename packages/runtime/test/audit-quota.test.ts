import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelProvider } from '@loom/gateway';
import { AgentRuntime } from '../src/index.ts';
import type { AuditRecord } from '../src/domain/audit.ts';
import { quotaExceeded } from '../src/domain/quota.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-audit-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export function answer() {\n  return 42;\n}\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function readAudit(file: string): Promise<AuditRecord[]> {
  const raw = await fs.readFile(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as AuditRecord);
}

test('审计日志：记录工具调用、编辑哈希、用量与模型信息', async () => {
  await withRepo(async (root) => {
    const auditLogPath = path.join(root, '.loom', 'audit', 'session.jsonl');
    const provider = new MockModelProvider([
      {
        toolCalls: [
          {
            callId: 'e1',
            tool: 'edit_file',
            input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return 43;' },
          },
        ],
      },
      { text: '完成', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      sessionId: 'audit-s1',
      auditLogPath,
      auditUser: 'tester',
    });
    const result = await runtime.runTask('改 43');
    assert.equal(result.outcome, 'completed');
    const records = await readAudit(auditLogPath);
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.equal(record.version, 1);
    assert.equal(record.sessionId, 'audit-s1');
    assert.equal(record.user, 'tester');
    assert.equal(record.model, 'mock');
    assert.equal(record.outcome, 'completed');
    assert.equal(record.toolCalls[0]?.tool, 'edit_file');
    assert.equal(record.toolResults[0]?.ok, true);
    assert.equal(record.changedFiles[0]?.file, 'src/demo.ts');
    assert.notEqual(record.changedFiles[0]?.beforeHash, record.changedFiles[0]?.afterHash);
    assert.ok(record.usage.inputTokens > 0);
  });
});

test('审计日志：记录审批拒绝与被拒动作', async () => {
  await withRepo(async (root) => {
    const auditLogPath = path.join(root, '.loom', 'audit', 'deny.jsonl');
    const provider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'run_command', input: { command: 'node -p "1+1"' } }] },
      { text: '已取消', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      sessionId: 'audit-s2',
      auditLogPath,
      auditUser: 'tester',
      approval: async () => false,
    });
    await runtime.runTask('跑命令');
    const record = (await readAudit(auditLogPath))[0]!;
    assert.equal(record.approvals.length, 1);
    assert.equal(record.approvals[0]?.decision, 'rejected');
    assert.ok(record.deniedActions.some((action) => action.tool === 'run_command'));
    assert.match(record.toolResults[0]?.summary ?? '', /审批被拒绝/);
  });
});

test('配额工具函数：token / 工具次数 / 时长分别判定', () => {
  assert.equal(quotaExceeded(undefined, { tokens: 999, toolCalls: 9, durationMs: 9 }), null);
  assert.match(quotaExceeded({ maxTokens: 10 }, { tokens: 11, toolCalls: 0, durationMs: 0 }) ?? '', /token/);
  assert.match(
    quotaExceeded({ maxToolCalls: 1 }, { tokens: 0, toolCalls: 2, durationMs: 0 }) ?? '',
    /工具调用/,
  );
  assert.match(
    quotaExceeded({ maxDurationMs: 100 }, { tokens: 0, toolCalls: 0, durationMs: 101 }) ?? '',
    /运行时长/,
  );
});

test('Runtime 配额：token 超限与工具调用超限均以 QUOTA_EXCEEDED 收敛', async () => {
  await withRepo(async (root) => {
    const tokenRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([{ text: '回答', stopReason: 'end_turn' }]),
      quota: { maxTokens: 10 },
    });
    const tokenResult = await tokenRuntime.runTask('回答一下');
    assert.equal(tokenResult.outcome, 'error');
    assert.ok(tokenRuntime.events.some((e) => e.type === 'error' && e.data.code === 'QUOTA_EXCEEDED'));

    const toolRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([
        {
          toolCalls: [
            { callId: 't1', tool: 'read_file', input: { path: 'src/demo.ts' } },
            { callId: 't2', tool: 'read_file', input: { path: 'src/demo.ts' } },
          ],
        },
        { text: '不应到达', stopReason: 'end_turn' },
      ]),
      quota: { maxToolCalls: 1 },
    });
    const toolResult = await toolRuntime.runTask('读两次');
    assert.equal(toolResult.outcome, 'error');
    assert.ok(toolRuntime.events.some((e) => e.type === 'error' && e.data.code === 'QUOTA_EXCEEDED'));
    const results = toolRuntime.events.filter((e) => e.type === 'tool.result');
    assert.equal(results.length, 2);
    assert.ok(results.every((e) => e.type === 'tool.result' && !e.data.ok));
  });
});
