import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelProvider } from '@loom/gateway';
import { AgentRuntime } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-w4-int-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export const value = 1;\n', 'utf8');
    await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('运行时集成：run_workflow 启动工作流，workflow_control 回退重跑节点并发出协议事件', async () => {
  await withRepo(async (root) => {
    let subagentCalls = 0;
    const provider = new MockModelProvider((req) => {
      if ((req.messages[0]?.content ?? '').includes('子代理')) {
        subagentCalls++;
        return {
          text: JSON.stringify({
            summary: `子代理第${subagentCalls}次完成`,
            findings: [],
            risks: [],
          }),
          stopReason: 'end_turn',
        };
      }
      const toolMessages = req.messages.filter((message) => message.role === 'tool');
      if (toolMessages.length === 0) {
        return {
          toolCalls: [
            {
              callId: 'wf-run',
              tool: 'run_workflow',
              input: {
                run_id: 'wf-int',
                inputs: { topic: '演示' },
                definition: {
                  id: 'int-flow',
                  nodes: [{ id: 'work', type: 'agent', task: '处理 {{inputs.topic}}' }],
                },
              },
            },
          ],
        };
      }
      if (toolMessages.length === 1) {
        return {
          toolCalls: [
            {
              callId: 'wf-ctl',
              tool: 'workflow_control',
              input: {
                run_id: 'wf-int',
                action: 'rewind',
                to_node: 'work',
                files: 'none',
                auto_resume: true,
              },
            },
          ],
        };
      }
      return { text: '工作流执行完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      getAccessMode: () => 'full',
      retrieval: false,
      maxSteps: 6,
    });
    const result = await runtime.runTask('运行演示工作流并回退重跑');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '工作流执行完成');
    assert.equal(subagentCalls, 2);

    const types = runtime.events.map((event) => event.type);
    assert.ok(types.includes('workflow.started'));
    assert.ok(types.includes('workflow.node'));
    assert.ok(types.includes('workflow.control'));
    assert.ok(types.includes('workflow.finished'));
    const started = runtime.events.find((event) => event.type === 'workflow.started');
    assert.equal(started?.type === 'workflow.started' ? started.data.runId : '', 'wf-int');
    const control = runtime.events.find(
      (event) => event.type === 'workflow.control' && event.data.action === 'rewind',
    );
    assert.equal(control?.type === 'workflow.control' ? control.data.ok : false, true);
    const finished = runtime.events
      .filter((event) => event.type === 'workflow.finished')
      .at(-1);
    assert.equal(finished?.type === 'workflow.finished' ? finished.data.status : '', 'succeeded');
    assert.match(finished?.type === 'workflow.finished' ? finished.data.output : '', /子代理第2次完成/);

    const workflowToolResults = runtime.events.filter((event) => event.type === 'tool.result');
    assert.ok(workflowToolResults.every((event) => event.type === 'tool.result' && event.data.ok));
    const eventsFile = path.join(root, '.loom', 'runs', 'wf-int', 'events.jsonl');
    const raw = await fs.readFile(eventsFile, 'utf8');
    assert.match(raw, /"type":"control\.prepared"/);
    assert.match(raw, /"type":"control\.applied"/);
    assert.match(raw, /"type":"run\.finished"/);
  });
});

test('运行时公开工作流 API：runWorkflow / controlWorkflow / listWorkflows / getWorkflowRun 直调', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider((req) => {
      if ((req.messages[0]?.content ?? '').includes('子代理')) {
        return {
          text: JSON.stringify({ summary: '直调节点完成', findings: [], risks: [] }),
          stopReason: 'end_turn',
        };
      }
      return { text: '主代理完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      getAccessMode: () => 'full',
      retrieval: false,
    });
    const result = await runtime.runWorkflow({
      runId: 'wf-api',
      inputs: { topic: '直调' },
      definition: {
        id: 'api-flow',
        nodes: [{ id: 'work', type: 'agent', task: '执行 {{inputs.topic}}' }],
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.runId, 'wf-api');
    assert.equal(result.status, 'succeeded');
    assert.match(result.output ?? '', /直调节点完成/);

    const runs = runtime.listWorkflows();
    assert.ok(runs.some((run) => run.runId === 'wf-api' && run.status === 'succeeded'));
    const summary = runtime.getWorkflowRun('wf-api');
    assert.equal(summary?.nodes.work?.status, 'succeeded');
    assert.equal(runtime.getWorkflowRun('missing-run'), undefined);

    const control = await runtime.controlWorkflow({
      runId: 'wf-api',
      action: 'rewind',
      toNode: 'work',
      files: 'none',
      autoResume: true,
    });
    assert.equal(control.ok, true);
    assert.equal(control.status, 'succeeded');
    const after = runtime.getWorkflowRun('wf-api');
    assert.equal(after?.nodes.work?.generation, 1);
    assert.equal(after?.rollbacks, 0);
  });
});

test('运行时集成：工作流节点子代理的文件修改带节点归因标签，可按节点查找与回退', async () => {
  await withRepo(async (root) => {
    let subStep = 0;
    const provider = new MockModelProvider((req) => {
      if ((req.messages[0]?.content ?? '').includes('子代理')) {
        subStep++;
        const hasTool = req.messages.some((message) => message.role === 'tool');
        if (!hasTool) {
          return {
            toolCalls: [
              {
                callId: `edit-${subStep}`,
                tool: 'edit_file',
                input: {
                  path: 'src/demo.ts',
                  old_string: 'value = 1',
                  new_string: 'value = 2',
                },
              },
            ],
          };
        }
        return {
          text: JSON.stringify({ summary: '已修改文件', findings: [], risks: [] }),
          stopReason: 'end_turn',
        };
      }
      const hasTool = req.messages.some((message) => message.role === 'tool');
      if (!hasTool) {
        return {
          toolCalls: [
            {
              callId: 'wf-file',
              tool: 'run_workflow',
              input: {
                run_id: 'wf-tag',
                definition: {
                  id: 'tag-flow',
                  nodes: [
                    { id: 'edit', type: 'agent', task: '修改 demo 文件', mode: 'general' },
                    {
                      id: 'verify',
                      type: 'agent',
                      task: '确认修改',
                      mode: 'readonly',
                      profile: 'reviewer',
                    },
                  ],
                  edges: [{ from: 'edit', to: 'verify' }],
                },
              },
            },
          ],
        };
      }
      return { text: '已修改', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      getAccessMode: () => 'full',
      retrieval: false,
    });
    const result = await runtime.runTask('运行文件修改工作流');
    assert.equal(result.outcome, 'completed');
    assert.equal(await fs.readFile(path.join(root, 'src', 'demo.ts'), 'utf8'), 'export const value = 2;\n');
    const nodeIds = runtime.patch.findByTag('wf-tag:edit');
    assert.equal(nodeIds.length, 1);
    assert.deepEqual(runtime.patch.findByTag('wf-tag:verify'), []);

    const preview = runtime.patch.previewUndo(nodeIds);
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.files, ['src/demo.ts']);
    const undone = runtime.patch.undoSet(nodeIds);
    assert.equal(undone.ok, true);
    assert.equal(await fs.readFile(path.join(root, 'src', 'demo.ts'), 'utf8'), 'export const value = 1;\n');
    assert.ok(runtime.events.some((event) => event.type === 'workflow.finished'));
  });
});
