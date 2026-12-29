import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatWorkflowResult,
  parseWorkflowControlInput,
  parseWorkflowInputs,
} from '../src/workflow-cli.ts';

test('CLI 工作流参数解析：兼容 camelCase/snake_case 并校验动作与字段', () => {
  assert.deepEqual(
    parseWorkflowControlInput({
      run_id: 'wf-1',
      action: 'rewind',
      to_node: 'work',
      rerun_target: false,
      auto_resume: false,
      files: 'subtree',
      snapshot_seq: 2,
      overrides: { x: 1 },
      feedback: '重试',
    }),
    {
      runId: 'wf-1',
      action: 'rewind',
      toNode: 'work',
      rerunTarget: false,
      autoResume: false,
      files: 'subtree',
      snapshotSeq: 2,
      overrides: { x: 1 },
      feedback: '重试',
    },
  );
  assert.deepEqual(
    parseWorkflowControlInput({ runId: 'wf-1', action: 'fork', fromNode: 'a', newRunId: 'fork-1' }),
    { runId: 'wf-1', action: 'fork', fromNode: 'a', newRunId: 'fork-1' },
  );
  assert.throws(() => parseWorkflowControlInput({ action: 'pause' }), /缺少 runId/);
  assert.throws(() => parseWorkflowControlInput({ runId: 'wf-1' }), /缺少 action/);
  assert.throws(() => parseWorkflowControlInput({ runId: 'wf-1', action: 'explode' }), /不支持的控制动作/);
  assert.throws(
    () => parseWorkflowControlInput({ runId: 'wf-1', action: 'rewind', files: 'bad' }),
    /files 非法/,
  );
  assert.throws(
    () => parseWorkflowControlInput({ runId: 'wf-1', action: 'rewind', snapshotSeq: -1 }),
    /snapshotSeq/,
  );
  assert.deepEqual(parseWorkflowInputs('{"a":1}'), { a: 1 });
  assert.equal(parseWorkflowInputs(undefined), undefined);
  assert.throws(() => parseWorkflowInputs('[1]'), /JSON 对象/);
  assert.throws(() => parseWorkflowInputs('{bad'), /合法 JSON/);

  const formatted = formatWorkflowResult({
    ok: true,
    summary: '工作流 wf-1 成功',
    runId: 'wf-1',
    status: 'succeeded',
    output: '节点输出',
  });
  assert.match(formatted, /工作流 wf-1 成功/);
  assert.match(formatted, /runId=wf-1 · status=succeeded/);
  assert.match(formatted, /节点输出/);
});

test('CLI 子进程：--workflow 运行定义文件，--workflow-control 从事件存储恢复并控制', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const cliEntry = path.join(repoRoot, 'apps', 'cli', 'src', 'index.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-cli-wf-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export const v = 1;\n', 'utf8');
    const definitionFile = path.join(root, 'workflow.json');
    await fs.writeFile(
      definitionFile,
      JSON.stringify({
        id: 'cli-flow',
        nodes: [{ id: 'work', type: 'agent', task: '处理 {{inputs.topic}}' }],
      }),
      'utf8',
    );
    const run = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cliEntry,
        '--repo',
        root,
        '--provider',
        'mock',
        '--no-session-log',
        '--no-audit',
        '--workflow',
        definitionFile,
        '--workflow-input',
        '{"topic":"演示"}',
        '--workflow-run-id',
        'cli-wf-1',
      ],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(run.status, 0, `CLI 运行失败: ${run.stderr}`);
    assert.match(run.stdout, /\[工作流\] 开始 cli-wf-1/);
    assert.match(run.stdout, /工作流 cli-wf-1 成功/);
    assert.match(run.stdout, /runId=cli-wf-1/);
    assert.match(run.stdout, /status=succeeded/);
    const rawEvents = await fs.readFile(
      path.join(root, '.loom', 'runs', 'cli-wf-1', 'events.jsonl'),
      'utf8',
    );
    assert.match(rawEvents, /"type":"run\.finished"/);

    const control = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        cliEntry,
        '--repo',
        root,
        '--provider',
        'mock',
        '--no-session-log',
        '--no-audit',
        '--workflow-control',
        JSON.stringify({
          runId: 'cli-wf-1',
          action: 'rewind',
          toNode: 'work',
          files: 'none',
          autoResume: true,
        }),
      ],
      { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(control.status, 0, `CLI 控制失败: ${control.stderr}`);
    assert.match(control.stdout, /控制操作 rewind 成功/);
    assert.match(control.stdout, /status=succeeded/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
