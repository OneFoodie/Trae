import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelMessage } from '@loom/protocol';
import { MockModelProvider } from '@loom/gateway';
import { AgentRuntime } from '../src/index.ts';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-m3-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'auth.ts'),
      [
        'export function verifyPassword(input: string, storedHash: string): boolean {',
        '  if (!input) return false;',
        '  return input === storedHash;',
        '}',
        'export function logout(): void {}',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'session.ts'),
      [
        "import { verifyPassword } from './auth.ts';",
        'export function login(password: string, hash: string): boolean {',
        '  return verifyPassword(password, hash);',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'demo.ts'),
      'export function answer() {\n  return 42;\n}\n',
      'utf8',
    );
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('search_code 工具：Runtime 接入代码索引并返回符号定位结果', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider([
      {
        toolCalls: [
          { callId: 'c1', tool: 'search_code', input: { query: 'verifyPassword 登录校验', limit: 5 } },
        ],
      },
      { text: '已找到实现', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('找密码校验函数');
    assert.equal(result.outcome, 'completed');
    const toolResult = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(toolResult?.type === 'tool.result' ? toolResult.data.ok : false, true);
    assert.match(
      toolResult?.type === 'tool.result' ? toolResult.data.summary : '',
      /检索到 \d+ 个相关代码块/,
    );
  });
});

test('spawn_agent：只读子代理返回结构化结论并回灌主代理', async () => {
  await withRepo(async (root) => {
    const mainSeen: ModelMessage[] = [];
    const provider = new MockModelProvider((req) => {
      const isSub = (req.messages[0]?.content ?? '').includes('只读子代理');
      if (isSub) {
        const hasTool = req.messages.some((m) => m.role === 'tool');
        if (!hasTool) {
          return { toolCalls: [{ callId: 'sub-1', tool: 'read_file', input: { path: 'src/auth.ts' } }] };
        }
        return {
          text: JSON.stringify({
            summary: '找到 verifyPassword',
            findings: [{ file: 'src/auth.ts', line: 1, note: '校验密码' }],
            risks: [],
          }),
          stopReason: 'end_turn',
        };
      }
      const hasTool = req.messages.some((m) => m.role === 'tool');
      if (!hasTool) {
        return {
          toolCalls: [
            { callId: 's1', tool: 'spawn_agent', input: { task: '定位密码校验函数', paths: ['src'], mode: 'readonly' } },
          ],
        };
      }
      mainSeen.push(...req.messages);
      return { text: '主代理收到结论', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('探索密码校验实现');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '主代理收到结论');
    const toolResult = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(toolResult?.type === 'tool.result' ? toolResult.data.ok : false, true);
    assert.match(toolResult?.type === 'tool.result' ? toolResult.data.summary : '', /找到 verifyPassword/);
    const toolMsg = mainSeen.find((m) => m.role === 'tool' && m.name === 'spawn_agent');
    assert.ok(toolMsg?.content.includes('<untrusted source="tool:spawn_agent">'));
    assert.ok(toolMsg?.content.includes('findings'));
    assert.ok(toolMsg?.content.includes('src/auth.ts'));
  });
});

test('spawn_agent：同一步多个子代理并行执行', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider((req) => {
      const isSub = (req.messages[0]?.content ?? '').includes('只读子代理');
      if (isSub) {
        const task = (req.messages[1]?.content ?? '').split('\n')[0] ?? '';
        return {
          text: JSON.stringify({ summary: `完成:${task}`, findings: [], risks: [] }),
          stopReason: 'end_turn',
        };
      }
      const hasTool = req.messages.some((m) => m.role === 'tool');
      if (!hasTool) {
        return {
          toolCalls: [
            { callId: 'p1', tool: 'spawn_agent', input: { task: '模块A', mode: 'readonly' } },
            { callId: 'p2', tool: 'spawn_agent', input: { task: '模块B', mode: 'readonly' } },
          ],
        };
      }
      return { text: '并行完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('并行探索两个模块');
    assert.equal(result.outcome, 'completed');
    const results = runtime.events.filter((e) => e.type === 'tool.result');
    assert.equal(results.length, 2);
    const summaries = results.map((e) => (e.type === 'tool.result' ? e.data.summary : ''));
    assert.ok(summaries.some((s) => s.includes('模块A')));
    assert.ok(summaries.some((s) => s.includes('模块B')));
  });
});

test('spawn_agent：general 模式通用任务代理可修改文件并返回结论', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    let subExecutedEdit = false;
    const provider = new MockModelProvider((req) => {
      const isSub = (req.messages[0]?.content ?? '').includes('通用并行任务子代理');
      if (isSub) {
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        if (!toolMsg) {
          return {
            thinking: '子任务：把 answer 改为 99。使用 edit_file。',
            toolCalls: [
              {
                callId: 'edit-1',
                tool: 'edit_file',
                input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return 99;' },
              },
            ],
          };
        }
        subExecutedEdit = toolMsg.content.includes('"ok":true');
        return {
          text: JSON.stringify({
            summary: '已将 demo.ts 的返回值改为 99',
            findings: [{ file: 'src/demo.ts', line: 2, note: '改为 99' }],
            risks: [],
          }),
          stopReason: 'end_turn',
        };
      }
      const hasTool = req.messages.some((m) => m.role === 'tool');
      if (!hasTool) {
        return {
          toolCalls: [
            { callId: 's1', tool: 'spawn_agent', input: { task: '把 src/demo.ts 的返回值改为 99' } },
          ],
        };
      }
      return { text: '已完成修改', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('把 answer 改为 99');
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '已完成修改');
    assert.equal(subExecutedEdit, true);
    assert.match(await fs.readFile(demoFile, 'utf8'), /return 99;/);
    const toolResult = runtime.events.find((e) => e.type === 'tool.result');
    assert.match(toolResult?.type === 'tool.result' ? toolResult.data.summary : '', /改为 99/);
  });
});

test('spawn_agent：子代理尝试写操作被拒绝且文件不变', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    const original = await fs.readFile(demoFile, 'utf8');
    let subSawRejection = false;
    const provider = new MockModelProvider((req) => {
      const isSub = (req.messages[0]?.content ?? '').includes('只读子代理');
      if (isSub) {
        const toolMsg = req.messages.find((m) => m.role === 'tool');
        if (!toolMsg) {
          return {
            toolCalls: [
              {
                callId: 'bad-edit',
                tool: 'edit_file',
                input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return 99;' },
              },
            ],
          };
        }
        subSawRejection = toolMsg.content.includes('只读工具');
        return {
          text: JSON.stringify({ summary: '写操作被拒绝', findings: [], risks: ['只读'] }),
          stopReason: 'end_turn',
        };
      }
      const hasTool = req.messages.some((m) => m.role === 'tool');
      if (!hasTool) {
        return { toolCalls: [{ callId: 's1', tool: 'spawn_agent', input: { task: '改代码', mode: 'readonly' } }] };
      }
      return { text: '完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('尝试让子代理改文件');
    assert.equal(result.outcome, 'completed');
    assert.equal(subSawRejection, true);
    assert.equal(await fs.readFile(demoFile, 'utf8'), original);
  });
});
