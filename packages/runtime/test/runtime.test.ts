import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockModelProvider } from '@loom/gateway';
import { ModelRequestError, type AnyLoomEvent, type ModelMessage, type ModelProvider } from '@loom/protocol';
import { AgentRuntime, type ApprovalRequest } from '../src/index.ts';
import { ToolRegistry } from '@loom/tools';

async function withRepo(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-rt-'));
  try {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'export function answer() {\n  return 42;\n}\n', 'utf8');
    await fs.writeFile(path.join(root, '.env'), 'TOKEN=secret\n', 'utf8');
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('S2/S3 上下文注入：读取 .loom/rules 并自动注入检索片段', async () => {
  await withRepo(async (root) => {
    await fs.mkdir(path.join(root, '.loom'), { recursive: true });
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, '.loom', 'rules'), 'RULE: 必须使用显式类型标注\n', 'utf8');
    await fs.writeFile(
      path.join(root, 'src', 'auth.ts'),
      'export function verifyToken(token: string): boolean {\n  return token.length > 0;\n}\n',
      'utf8',
    );
    const seen: ModelMessage[][] = [];
    const provider: ModelProvider = {
      name: 'capture',
      async *infer(req) {
        seen.push(req.messages.map((m) => ({ ...m })));
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 1 });
    const result = await runtime.runTask('查找 verifyToken 的实现');
    assert.equal(result.outcome, 'completed');
    const messages = seen[0]!;
    assert.ok(messages.some((m) => m.role === 'system' && m.content.includes('项目规则（S2）') && m.content.includes('RULE: 必须使用显式类型标注')));
    const snippetMessage = messages.find((m) => m.role === 'system' && m.content.includes('检索片段（S3）'));
    assert.ok(snippetMessage, '应注入 S3 检索片段');
    assert.match(snippetMessage!.content, /src\/auth\.ts/);
    assert.match(snippetMessage!.content, /verifyToken/);
  });
});

test('项目技能：.trae/skills 目录渐进注入，skill 工具按需加载 SKILL.md 与参考文件', async () => {
  await withRepo(async (root) => {
    await fs.mkdir(path.join(root, '.trae', 'skills', 'code-review-standards', 'references'), { recursive: true });
    await fs.writeFile(
      path.join(root, '.trae', 'skills', 'code-review-standards', 'SKILL.md'),
      ['---', 'name: code-review-standards', 'description: 结构化代码评审规范', '---', '', '# 评审', '', '1. 先找真实缺陷', '2. 每条结论带文件:行号'].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(root, '.trae', 'skills', 'code-review-standards', 'references', 'checklist.md'),
      '# checklist\n',
      'utf8',
    );
    const seen: ModelMessage[][] = [];
    const provider: ModelProvider = {
      name: 'capture',
      async *infer(req) {
        seen.push(req.messages.map((m) => ({ ...m })));
        if (seen.length === 1) {
          yield { type: 'tool_use', call: { callId: 's1', tool: 'skill', input: { name: 'code-review-standards' } } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '已加载技能并按清单评审。' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 3 });
    const result = await runtime.runTask('按规范评审代码');
    assert.equal(result.outcome, 'completed');
    const catalog = seen[0]!.find((m) => m.role === 'system' && m.content.startsWith('## 可用技能（Skills）'));
    assert.ok(catalog, '上下文应注入可用技能目录');
    assert.match(catalog!.content, /- code-review-standards: 结构化代码评审规范/);
    const toolResult = runtime.events.find((event) => event.type === 'tool.result');
    assert.ok(toolResult, '应产生 skill 工具结果');
    const data = toolResult!.data as { ok?: boolean; summary?: string };
    assert.equal(data.ok, true);
    assert.match(String(data.summary ?? ''), /加载技能：code-review-standards/);
    const toolMsg = seen[1]!.find((m) => m.role === 'tool');
    assert.ok(toolMsg, '技能内容应回灌模型上下文');
    assert.match(toolMsg!.content, /先找真实缺陷/);
    assert.match(toolMsg!.content, /references\/checklist\.md/);
    assert.equal(runtime.events.some((event) => event.type === 'model.delta'), true);
  });
});

test('全局技能：globalSkillRoots 注入技能目录，skill 工具加载全局技能与参考文件', async () => {
  await withRepo(async (root) => {
    const globalRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-global-skills-'));
    try {
      await fs.mkdir(path.join(globalRoot, 'dev-standards', 'references'), { recursive: true });
      await fs.writeFile(
        path.join(globalRoot, 'dev-standards', 'SKILL.md'),
        ['---', 'name: dev-standards', 'description: 通用开发规范与证据链', '---', '', '# 开发规范', '', '先想再写，结论带证据。'].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        path.join(globalRoot, 'dev-standards', 'references', 'checklist.md'),
        '# 自查清单\n- 已运行测试\n',
        'utf8',
      );
      const seen: ModelMessage[][] = [];
      const provider: ModelProvider = {
        name: 'capture',
        async *infer(req) {
          seen.push(req.messages.map((m) => ({ ...m })));
          const toolCount = req.messages.filter((m) => m.role === 'tool').length;
          if (toolCount === 0) {
            yield { type: 'tool_use', call: { callId: 'g1', tool: 'skill', input: { name: 'dev-standards' } } };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
            return;
          }
          if (toolCount === 1) {
            yield {
              type: 'tool_use',
              call: { callId: 'g2', tool: 'skill', input: { name: 'dev-standards', reference: 'references/checklist.md' } },
            };
            yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
            return;
          }
          yield { type: 'text', delta: '已加载全局技能与参考文件。' };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const runtime = new AgentRuntime({
        workspaceRoot: root,
        provider,
        maxSteps: 4,
        globalSkillRoots: [globalRoot],
      });
      const result = await runtime.runTask('按开发规范实现功能');
      assert.equal(result.outcome, 'completed');
      const catalog = seen[0]!.find((m) => m.role === 'system' && m.content.startsWith('## 可用技能（Skills）'));
      assert.ok(catalog, '上下文应注入全局技能目录');
      assert.match(catalog!.content, /- dev-standards: 通用开发规范与证据链/);
      const toolMsgs = seen[2]!.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 2);
      assert.match(toolMsgs[0]!.content, /先想再写/);
      assert.match(toolMsgs[1]!.content, /已运行测试/);
    } finally {
      await fs.rm(globalRoot, { recursive: true, force: true });
    }
  });
});

test('delete_file：运行时删除文件发出编辑事件，undoLastEdit 可恢复', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    const original = await fs.readFile(demoFile, 'utf8');
    const provider = new MockModelProvider([
      {
        thinking: '删除废弃文件 src/demo.ts。',
        toolCalls: [{ callId: 'del-1', tool: 'delete_file', input: { path: 'src/demo.ts' } }],
      },
      { text: '已删除 src/demo.ts。', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('删除废弃文件');
    assert.equal(result.outcome, 'completed');
    assert.equal(await fs.readFile(demoFile, 'utf8').then(() => true).catch(() => false), false);
    const proposed = runtime.events.find((e) => e.type === 'edit.proposed');
    assert.ok(proposed, '删除应发出 edit.proposed 事件');
    assert.equal(proposed!.type === 'edit.proposed' ? proposed!.data.file : '', 'src/demo.ts');
    const undo = runtime.undoLastEdit();
    assert.deepEqual(undo.restored, ['src/demo.ts']);
    assert.equal(await fs.readFile(demoFile, 'utf8'), original);
  });
});

test('访问权限模式：完全访问与自动审批通过时跳过人工审批，自动审批询问时回退审批', async () => {
  await withRepo(async (root) => {
    const makeProvider = () =>
      new MockModelProvider([
        {
          thinking: '执行只读命令检查环境。',
          toolCalls: [
            { callId: 'cmd-1', tool: 'run_command', input: { command: 'node -e "console.log(1)"' } },
          ],
        },
        { text: '命令已执行', stopReason: 'end_turn' },
      ]);
    // full：完全访问，不触发人工审批
    let approvalCalls = 0;
    const fullRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: makeProvider(),
      getAccessMode: () => 'full',
      approval: async () => {
        approvalCalls++;
        return { approved: false };
      },
    });
    const fullResult = await fullRuntime.runTask('执行命令');
    assert.equal(fullResult.outcome, 'completed');
    assert.equal(approvalCalls, 0);
    assert.equal(fullRuntime.events.some((e) => e.type === 'approval.request'), false);
    const fullToolResult = fullRuntime.events.find((e) => e.type === 'tool.result');
    assert.equal(fullToolResult?.type === 'tool.result' ? fullToolResult.data.ok : false, true);

    // auto + AI 审核 approve：不触发人工审批
    let autoApprovalCalls = 0;
    const autoRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: makeProvider(),
      getAccessMode: () => 'auto',
      reviewApproval: async () => 'approve',
      approval: async () => {
        autoApprovalCalls++;
        return { approved: false };
      },
    });
    const autoResult = await autoRuntime.runTask('执行命令');
    assert.equal(autoResult.outcome, 'completed');
    assert.equal(autoApprovalCalls, 0);

    // auto + AI 审核 ask：回退人工审批，被拒绝时工具不执行
    let askApprovalCalls = 0;
    const askRuntime = new AgentRuntime({
      workspaceRoot: root,
      provider: makeProvider(),
      getAccessMode: () => 'auto',
      reviewApproval: async () => 'ask',
      approval: async () => {
        askApprovalCalls++;
        return { approved: false };
      },
    });
    const askResult = await askRuntime.runTask('执行命令');
    assert.equal(askResult.outcome, 'completed');
    assert.equal(askApprovalCalls, 1);
    const askToolResult = askRuntime.events.find((e) => e.type === 'tool.result');
    assert.equal(askToolResult?.type === 'tool.result' ? askToolResult.data.ok : true, false);
    assert.match(
      askToolResult?.type === 'tool.result' ? askToolResult.data.summary : '',
      /审批被拒绝/,
    );
    assert.equal(askRuntime.events.some((e) => e.type === 'approval.request'), true);
  });
});

test('ask_user：触发提问事件并挂起等待回答后继续任务', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider([
      {
        toolCalls: [
          {
            callId: 'ask-1',
            tool: 'ask_user',
            input: { question: '使用哪种方案？', options: ['方案 A', '方案 B'] },
          },
        ],
      },
      { text: '已按方案 B 继续。', stopReason: 'end_turn' },
    ]);
    let received = '';
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 3,
      askUser: async (req) => {
        received = `${req.callId}|${req.question}|${req.options.join(',')}`;
        return '方案 B';
      },
    });
    const result = await runtime.runTask('实现功能');
    assert.equal(result.outcome, 'completed');
    assert.equal(received, 'ask-1|使用哪种方案？|方案 A,方案 B');
    const questionEvents = runtime.events.filter((event) => event.type === 'question.request');
    assert.equal(questionEvents.length, 1);
    assert.deepEqual(questionEvents[0]!.data, {
      callId: 'ask-1',
      question: '使用哪种方案？',
      options: ['方案 A', '方案 B'],
    });
    const states = runtime.events
      .filter((event) => event.type === 'session.state')
      .map((event) => (event.data as { state: string }).state);
    assert.ok(states.includes('awaiting_user'));
    const toolResults = runtime.events.filter((event) => event.type === 'tool.result');
    assert.ok(toolResults.some((event) => (event.data as { summary: string }).summary.includes('方案 B')));
  });
});

test('项目记忆与 todo 注入模型上下文，budget.update 携带 breakdown', async () => {
  await withRepo(async (root) => {
    await fs.mkdir(path.join(root, '.loom'), { recursive: true });
    await fs.writeFile(path.join(root, '.loom', 'memory.md'), '- 测试命令: npm test\n', 'utf8');
    const seen: ModelMessage[][] = [];
    let step = 0;
    const provider: ModelProvider = {
      name: 'memory-test',
      async *infer(req) {
        seen.push(req.messages.map((m) => ({ ...m })));
        step++;
        if (step === 1) {
          yield {
            type: 'tool_use',
            call: {
              callId: 'todo-1',
              tool: 'task_todo',
              input: { items: [{ text: '编写测试', status: 'in_progress' }] },
            },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 3, retrieval: false });
    const result = await runtime.runTask('执行任务');
    assert.equal(result.outcome, 'completed');
    assert.ok(seen[0]!.some((m) => m.content.startsWith('## 项目记忆') && m.content.includes('npm test')));
    assert.ok(seen[1]!.some((m) => m.content.startsWith('## 当前计划（S6）') && m.content.includes('编写测试')));
    const budgetEvent = runtime.events.find((event) => event.type === 'budget.update');
    assert.ok(budgetEvent);
    const breakdown = (budgetEvent.data as { breakdown?: Record<string, number> }).breakdown;
    assert.ok((breakdown?.memory ?? 0) > 0);
    assert.ok((breakdown?.contract ?? 0) > 0);
  });
});

test('运行时写入 trace JSONL（session/task/turn/tool）', async () => {
  await withRepo(async (root) => {
    const traceFile = path.join(root, '.loom', 'traces', 's.jsonl');
    const provider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'src/demo.ts' } }] },
      { text: '完成', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      sessionId: 's',
      traceLogPath: traceFile,
      retrieval: false,
    });
    const result = await runtime.runTask('读取 demo');
    assert.equal(result.outcome, 'completed');
    const lines = (await fs.readFile(traceFile, 'utf8')).trim().split('\n');
    const spans = lines.map((line) => JSON.parse(line) as { name: string; parentSpanId?: string; attributes: Record<string, unknown> });
    assert.ok(spans.some((span) => span.name === 'session'));
    assert.ok(spans.some((span) => span.name === 'task'));
    assert.ok(spans.some((span) => span.name === 'turn'));
    const tool = spans.find((span) => span.name === 'tool');
    assert.ok(tool);
    assert.equal(tool.attributes['loom.tool.name'], 'read_file');
  });
});

test('tool_search：长尾工具在激活后的下一轮进入模型工具表', async () => {
  await withRepo(async (root) => {
    const toolNamesPerCall: string[][] = [];
    let step = 0;
    const provider: ModelProvider = {
      name: 'tool-search-test',
      async *infer(req) {
        toolNamesPerCall.push(req.tools.map((tool) => tool.name));
        step++;
        if (step === 1) {
          yield {
            type: 'tool_use',
            call: { callId: 'ts1', tool: 'tool_search', input: { query: 'glob' } },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 3, retrieval: false });
    const result = await runtime.runTask('列出文件');
    assert.equal(result.outcome, 'completed');
    assert.equal(toolNamesPerCall[0]!.includes('glob'), false);
    assert.ok(toolNamesPerCall[0]!.includes('tool_search'));
    assert.ok(toolNamesPerCall[1]!.includes('glob'));
    const toolResult = runtime.events.find((event) => event.type === 'tool.result');
    assert.ok(toolResult);
    assert.match((toolResult.data as { summary: string }).summary, /找到 1 个长尾工具/);
  });
});

test('工具参数错误回传模型重试，不误判模型离线', async () => {
  await withRepo(async (root) => {
    let calls = 0;
    const requests: ModelMessage[][] = [];
    const provider: ModelProvider = {
      name: 'tool-arg-test',
      async *infer(req) {
        calls++;
        requests.push(req.messages.map((m) => ({ ...m })));
        if (calls === 1) {
          yield { type: 'text', delta: '尝试调用工具' };
          throw new ModelRequestError('工具 read_file 的参数不是合法 JSON 对象', { kind: 'tool_arguments' });
        }
        yield { type: 'text', delta: '修正后完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 3 });
    const result = await runtime.runTask('读取 src/demo.ts');
    assert.equal(result.outcome, 'completed');
    assert.equal(calls, 2);
    assert.match(result.text, /修正后完成/);
    assert.ok(
      runtime.events.some(
        (event) => event.type === 'error' && event.data.code === 'TOOL_ARGUMENTS_INVALID' && event.data.retryable === true,
      ),
    );
    assert.ok(!runtime.events.some((event) => event.type === 'provider.status' && event.data.offline === true));
    const secondRequest = requests[1] ?? [];
    assert.ok(secondRequest.some((m) => m.role === 'system' && m.content.includes('[工具调用错误]')));
    assert.ok(secondRequest.some((m) => m.role === 'assistant' && m.content.includes('尝试调用工具')));
  });
});

test('手动压缩上下文 compactHistory：早期回合压缩为摘要并保留最近回合', async () => {
  await withRepo(async (root) => {
    const requests: ModelMessage[][] = [];
    const provider: ModelProvider = {
      name: 'compact-test',
      async *infer(req) {
        requests.push(req.messages.map((m) => ({ ...m })));
        yield { type: 'text', delta: '收到' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 1 });
    await runtime.runTask('第一轮任务');
    await runtime.runTask('第二轮任务');
    const budget = await runtime.compactHistory();
    assert.equal(budget.compacted, true);
    assert.ok(runtime.events.some((event) => event.type === 'budget.update' && event.data.compacted === true));
    await runtime.runTask('第三轮任务');
    const thirdRequest = requests[2] ?? [];
    assert.ok(thirdRequest.some((m) => m.role === 'system' && m.content.includes('[历史摘要]')));
    const userContents = thirdRequest.filter((m) => m.role === 'user').map((m) => m.content);
    assert.ok(userContents.includes('第二轮任务'));
    assert.ok(userContents.includes('第三轮任务'));
    assert.ok(!userContents.includes('第一轮任务'));
  });
});

test('Provider 状态：不可用时发出离线事件，恢复后发健康状态', async () => {
  await withRepo(async (root) => {
    let failing = true;
    const provider: ModelProvider = {
      name: 'flaky-model',
      getStatus: () => ({
        provider: 'flaky-model',
        degraded: failing,
        offline: failing,
        message: failing ? '模型服务不可用，已进入离线模式' : '',
      }),
      async *infer() {
        if (failing) throw new Error('network down');
        yield { type: 'text', delta: '恢复了' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 1, retrieval: false });
    const first = await runtime.runTask('第一次');
    assert.equal(first.outcome, 'error');
    const offlineEvent = runtime.events.find(
      (event) => event.type === 'provider.status' && (event.data as { offline: boolean }).offline,
    );
    assert.ok(offlineEvent);
    const errorEvent = runtime.events.find((event) => event.type === 'error');
    assert.equal((errorEvent?.data as { code: string }).code, 'MODEL_UNAVAILABLE');

    failing = false;
    const second = await runtime.runTask('第二次');
    assert.equal(second.outcome, 'completed');
    const statusEvents = runtime.events.filter((event) => event.type === 'provider.status');
    const lastStatus = statusEvents[statusEvents.length - 1]!.data as { offline: boolean; degraded: boolean };
    assert.equal(lastStatus.offline, false);
    assert.equal(lastStatus.degraded, false);
  });
});

test('Critic 验证门：改动核心模块审阅未通过时回灌修复轮，轮次耗尽以 verification_failed 结束', async () => {
  await withRepo(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'auth.ts'), 'export function check() {\n  return true;\n}\n', 'utf8');
    const provider = new MockModelProvider([
      {
        toolCalls: [
          {
            callId: 'e1',
            tool: 'edit_file',
            input: { path: 'src/auth.ts', old_string: 'return true;', new_string: 'return false;' },
          },
        ],
      },
      { text: '已修改', stopReason: 'end_turn' },
    ]);
    let criticInput: { files: string[] } | undefined;
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 4,
      retrieval: false,
      critic: async (input) => {
        criticInput = input;
        return { ok: false, summary: '需关注', issues: ['改动核心鉴权逻辑'] };
      },
    });
    const result = await runtime.runTask('修改鉴权');
    assert.equal(result.outcome, 'verification_failed');
    assert.deepEqual(criticInput?.files, ['src/auth.ts']);
    const review = runtime.events.find((event) => event.type === 'critic.review');
    assert.ok(review);
    assert.deepEqual(review.data, {
      ok: false,
      summary: '需关注',
      issues: ['改动核心鉴权逻辑'],
      files: ['src/auth.ts'],
    });
    const verifyResults = runtime.events.filter((event) => event.type === 'verify.result');
    assert.equal(verifyResults.length, 3, '首次验证 + 2 轮修复回灌');
    assert.ok(verifyResults.every((event) => event.type === 'verify.result' && event.data.ok === false));
    assert.ok(
      runtime.events.some(
        (event) => event.type === 'task.replan' && event.data.reason === 'verification',
      ),
    );
    assert.ok(
      runtime.events.some(
        (event) => event.type === 'error' && event.data.code === 'VERIFICATION_FAILED',
      ),
    );
  });
});

test('能力协商：非长上下文模型自动收紧上下文预算上限', async () => {
  await withRepo(async (root) => {
    const provider: ModelProvider = {
      name: 'short-context',
      capabilities: {
        nativeTools: true,
        parallelTools: false,
        promptCache: false,
        longContext: false,
        vision: false,
        thinking: false,
        streaming: true,
        jsonMode: true,
        maxContextTokens: 400,
      },
      async *infer() {
        yield { type: 'text', delta: 'ok' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 1, retrieval: false });
    const result = await runtime.runTask('测试');
    assert.equal(result.outcome, 'completed');
    const budgetEvent = runtime.events.find((event) => event.type === 'budget.update');
    assert.ok(budgetEvent);
    assert.equal((budgetEvent.data as { limit: number }).limit, 400);
  });
});

test('完整闭环：读文件工具调用、状态流转、事件 seq 单调且以 turn.finished 结束', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider([
      {
        thinking: '先读取文件',
        toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'src/demo.ts' } }],
      },
      { text: '函数 answer 返回 42。', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, sessionId: 's-test' });
    const result = await runtime.runTask('解释 answer');

    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, '函数 answer 返回 42。');
    const events = runtime.events;
    const seqs = events.map((e) => e.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
    assert.equal(events.at(-1)?.type, 'turn.finished');
    assert.equal(runtime.currentState, 'idle');

    const states = events.filter((e) => e.type === 'session.state').map((e) => (e.data as { state: string }).state);
    assert.deepEqual(states, ['thinking', 'tool_running', 'thinking', 'streaming', 'idle']);

    const toolCall = events.find((e) => e.type === 'tool.call');
    assert.equal(toolCall?.type === 'tool.call' ? toolCall.data.risk : '', 'allow');
    const toolResult = events.find((e) => e.type === 'tool.result');
    assert.equal(toolResult?.type === 'tool.result' ? toolResult.data.ok : false, true);
    assert.ok(events.some((e) => e.type === 'model.delta'));
    assert.ok(events.some((e) => e.type === 'model.thinking'));
  });
});

test('策略拒绝敏感文件访问并回灌失败 Observation', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: '.env' } }] },
      { text: '被拒绝，无法读取敏感文件。' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('读取 .env');
    assert.equal(result.outcome, 'completed');
    const call = runtime.events.find((e) => e.type === 'tool.call');
    assert.equal(call?.type === 'tool.call' ? call.data.risk : '', 'deny');
    const observation = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(observation?.type === 'tool.result' ? observation.data.ok : true, false);
    assert.match(observation?.type === 'tool.result' ? observation.data.summary : '', /策略拒绝/);
  });
});

test('审批门：ask 动作经批准后执行，拒绝则不执行', async () => {
  await withRepo(async (root) => {
    const requests: ApprovalRequest[] = [];
    let approve = true;
    const provider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'run_command', input: { command: 'node -p "1+1"' } }] },
      { text: '完成' },
    ]);
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      approval: async (req) => {
        requests.push(req);
        return approve;
      },
    });
    await runtime.runTask('算一下');
    assert.equal(requests.length, 1);
    assert.ok(runtime.events.some((e) => e.type === 'approval.request'));
    const first = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(first?.type === 'tool.result' ? first.data.ok : false, true);

    approve = false;
    const runtime2 = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([
        { toolCalls: [{ callId: 'c2', tool: 'run_command', input: { command: 'node -p "2+2"' } }] },
        { text: '已取消' },
      ]),
      approval: async () => false,
    });
    await runtime2.runTask('算一下');
    const denied = runtime2.events.find((e) => e.type === 'tool.result');
    assert.equal(denied?.type === 'tool.result' ? denied.data.ok : true, false);
    assert.match(denied?.type === 'tool.result' ? denied.data.summary : '', /审批被拒绝/);
  });
});

test('工具参数校验失败以 Observation 返回，不中断任务', async () => {
  await withRepo(async (root) => {
    const provider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'read_file', input: {} }] },
      { text: '已修正参数' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('读取');
    assert.equal(result.outcome, 'completed');
    const obs = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(obs?.type === 'tool.result' ? obs.data.ok : true, false);
    assert.match(obs?.type === 'tool.result' ? obs.data.summary : '', /缺少必填字段/);
  });
});

test('事件日志落盘，两个 Runtime 实例按 seq 续写', async () => {
  await withRepo(async (root) => {
    const logPath = path.join(root, '.loom', 'events.jsonl');
    const rt1 = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([{ text: '第一次' }]),
      eventLogPath: logPath,
      sessionId: 's-log',
    });
    await rt1.runTask('a');
    await rt1.close();

    const rt2 = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([{ text: '第二次' }]),
      eventLogPath: logPath,
      sessionId: 's-log',
    });
    await rt2.runTask('b');
    await rt2.close();

    const raw = await fs.readFile(logPath, 'utf8');
    const events = raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as AnyLoomEvent);
    const seqs = events.map((e) => e.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
    assert.ok(seqs.length >= 8);
    assert.equal(events.at(-1)?.type, 'turn.finished');
  });
});

test('编辑闭环：edit_file 落盘并发出 edit.proposed，undoLastEdit 可撤销', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    const original = await fs.readFile(demoFile, 'utf8');
    const provider = new MockModelProvider([
      {
        toolCalls: [
          {
            callId: 'edit-1',
            tool: 'edit_file',
            input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return 43;' },
          },
        ],
      },
      { text: '已改为 43。', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('把 42 改成 43');
    assert.equal(result.outcome, 'completed');
    assert.match(await fs.readFile(demoFile, 'utf8'), /return 43;/);

    const call = runtime.events.find((e) => e.type === 'tool.call');
    assert.equal(call?.type === 'tool.call' ? call.data.risk : '', 'allow');
    const editEvent = runtime.events.find((e) => e.type === 'edit.proposed');
    assert.ok(editEvent?.type === 'edit.proposed');
    assert.equal(editEvent.data.file, 'src/demo.ts');
    assert.ok(editEvent.data.hunks.length > 0);

    const undone = runtime.undoLastEdit();
    assert.deepEqual(undone.restored, ['src/demo.ts']);
    assert.equal(await fs.readFile(demoFile, 'utf8'), original);
    const undoEvent = runtime.events.find((e) => e.type === 'edit.undone');
    assert.equal(undoEvent?.type === 'edit.undone' ? undoEvent.data.mode : '', 'last');

    const again = runtime.undoLastEdit();
    assert.deepEqual(again.restored, []);
    assert.equal(again.checkpointId, undefined);
  });
});

test('编辑语法错误不落盘，错误作为 Observation 回灌', async () => {
  await withRepo(async (root) => {
    const demoFile = path.join(root, 'src', 'demo.ts');
    const original = await fs.readFile(demoFile, 'utf8');
    const provider = new MockModelProvider([
      {
        toolCalls: [
          {
            callId: 'edit-bad',
            tool: 'edit_file',
            input: { path: 'src/demo.ts', old_string: 'return 42;', new_string: 'return ; {' },
          },
        ],
      },
      { text: '已修正', stopReason: 'end_turn' },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider });
    const result = await runtime.runTask('故意写坏');
    assert.equal(result.outcome, 'completed');
    const obs = runtime.events.find((e) => e.type === 'tool.result');
    assert.equal(obs?.type === 'tool.result' ? obs.data.ok : true, false);
    assert.match(obs?.type === 'tool.result' ? obs.data.summary : '', /语法错误/);
    assert.equal(await fs.readFile(demoFile, 'utf8'), original);
  });
});

test('工具输出包裹 untrusted、超阈值外置 artifact 并可用 read_artifact 回取', async () => {
  await withRepo(async (root) => {
    const observed: string[] = [];
    const provider = new MockModelProvider((req, step) => {
      const last = req.messages.at(-1);
      if (step === 0) {
        return { toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'src/demo.ts' } }] };
      }
      observed.push(last?.content ?? '');
      if (step === 1) {
        const id = /art-\d+/.exec(last?.content ?? '')?.[0];
        assert.ok(id, 'compact 观察中应包含 artifact 引用');
        return { toolCalls: [{ callId: 'c2', tool: 'read_artifact', input: { id } }] };
      }
      return { text: '完成', stopReason: 'end_turn' };
    });
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      artifactThresholdBytes: 80,
    });
    const result = await runtime.runTask('读文件');
    assert.equal(result.outcome, 'completed');
    assert.equal(observed.length, 2);
    assert.match(observed[0]!, /^<untrusted source="tool:read_file">/);
    assert.match(observed[0]!, /truncatedToArtifact/);
    assert.doesNotMatch(observed[0]!, /export function answer/);
    assert.match(observed[1]!, /^<untrusted source="tool:read_artifact">/);
    assert.match(observed[1]!, /export function answer/);

    const firstResult = runtime.events.find((e) => e.type === 'tool.result' && e.data.callId === 'c1');
    assert.ok(firstResult?.type === 'tool.result');
    assert.ok((firstResult.data.artifacts?.length ?? 0) > 0);
    const secondResult = runtime.events.find((e) => e.type === 'tool.result' && e.data.callId === 'c2');
    assert.equal(secondResult?.type === 'tool.result' ? secondResult.data.ok : false, true);
  });
});

test('超步数、预中断与错误路径均可收敛', async () => {
  await withRepo(async (root) => {
    const loopProvider = new MockModelProvider([
      { toolCalls: [{ callId: 'c1', tool: 'read_file', input: { path: 'src/demo.ts' } }] },
      { toolCalls: [{ callId: 'c2', tool: 'read_file', input: { path: 'src/demo.ts' } }] },
    ]);
    const runtime = new AgentRuntime({ workspaceRoot: root, provider: loopProvider });
    const loopResult = await runtime.runTask('一直读', { maxSteps: 2 });
    assert.equal(loopResult.outcome, 'max_steps');

    const controller = new AbortController();
    controller.abort();
    const aborted = new AgentRuntime({
      workspaceRoot: root,
      provider: new MockModelProvider([{ text: '不应到达' }]),
    });
    const abortedResult = await aborted.runTask('停止', { signal: controller.signal });
    assert.equal(abortedResult.outcome, 'aborted');
    assert.equal(aborted.currentState, 'idle');

    const failingProvider = {
      name: 'failing',
      async *infer() {
        throw new Error('模型不可用');
        yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 0, outputTokens: 0 } };
      },
    };
    const errored = new AgentRuntime({ workspaceRoot: root, provider: failingProvider });
    const errorResult = await errored.runTask('会失败');
    assert.equal(errorResult.outcome, 'error');
    assert.ok(errored.events.some((e) => e.type === 'error'));
    assert.equal(errored.currentState, 'idle');
  });
});

test('F-11 工具超时与轮次预算返回结构化错误并回传模型', async () => {
  await withRepo(async (root) => {
    const registry = new ToolRegistry()
      .register({
        name: 'slow_probe',
        title: '慢探测',
        description: '模拟超时',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'read',
        parallelSafe: false,
        approval: 'never',
        timeoutMs: 20,
        maxOutputBytes: 1024,
        execute: () =>
          new Promise((resolve) => {
            setTimeout(
              () =>
                resolve({
                  ok: true,
                  summary: 'ok',
                  content: [],
                  metrics: { ms: 0, bytes: 0, truncated: false },
                }),
              200,
            );
          }),
      })
      .register({
        name: 'step_a',
        title: '步骤A',
        description: '耗时步骤',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'read',
        parallelSafe: false,
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { ok: true, summary: 'a', content: [], metrics: { ms: 0, bytes: 0, truncated: false } };
        },
      })
      .register({
        name: 'step_b',
        title: '步骤B',
        description: '预算耗尽后不应执行',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'read',
        parallelSafe: false,
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        execute: async () => ({ ok: true, summary: 'b', content: [], metrics: { ms: 0, bytes: 0, truncated: false } }),
      });
    const seen: ModelMessage[][] = [];
    let round = 0;
    const provider: ModelProvider = {
      name: 'capture',
      async *infer(req) {
        seen.push(req.messages.map((m) => ({ ...m })));
        round++;
        if (round === 1) {
          yield { type: 'tool_use', call: { callId: 't1', tool: 'slow_probe', input: {} } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        if (round === 2) {
          yield { type: 'tool_use', call: { callId: 'a1', tool: 'step_a', input: {} } };
          yield { type: 'tool_use', call: { callId: 'b1', tool: 'step_b', input: {} } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, registry, maxSteps: 4, toolRoundBudgetMs: 20 });
    const result = await runtime.runTask('探测');
    assert.equal(result.outcome, 'completed');
    const timeoutEvent = runtime.events.find(
      (event) => event.type === 'tool.result' && (event.data as { callId?: string }).callId === 't1',
    );
    assert.ok(timeoutEvent);
    const timeoutData = timeoutEvent!.data as { ok: boolean; error?: { code: string; retryable: boolean } };
    assert.equal(timeoutData.ok, false);
    assert.equal(timeoutData.error?.code, 'TOOL_TIMEOUT');
    assert.equal(timeoutData.error?.retryable, true);

    const budgetEvent = runtime.events.find(
      (event) => event.type === 'tool.result' && (event.data as { callId?: string }).callId === 'b1',
    );
    assert.ok(budgetEvent, '第二个串行工具应命中轮次预算');
    const budgetData = budgetEvent!.data as { ok: boolean; error?: { code: string } };
    assert.equal(budgetData.ok, false);
    assert.equal(budgetData.error?.code, 'TOOL_BUDGET_EXCEEDED');

    const toolMessages = seen[seen.length - 1]!.filter((m) => m.role === 'tool');
    assert.ok(toolMessages.some((m) => m.content.includes('TOOL_TIMEOUT')));
    assert.ok(toolMessages.some((m) => m.content.includes('TOOL_BUDGET_EXCEEDED')));
  });
});

test('F-16 自动审批失败回退人工确认并发出 approval.fallback 提示', async () => {
  await withRepo(async (root) => {
    let round = 0;
    const provider: ModelProvider = {
      name: 'capture',
      async *infer() {
        round++;
        if (round === 1) {
          yield { type: 'tool_use', call: { callId: 'c1', tool: 'run_command', input: { command: 'whoami' } } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({
      workspaceRoot: root,
      provider,
      maxSteps: 3,
      getAccessMode: () => 'auto',
      reviewApproval: async () => {
        throw new Error('审核模型超时');
      },
      approval: async () => ({ approved: true }),
    });
    const result = await runtime.runTask('运行命令');
    assert.equal(result.outcome, 'completed');
    const fallback = runtime.events.find((event) => event.type === 'approval.fallback');
    assert.ok(fallback, '自动审批失败应发出回退提示事件');
    const fallbackData = fallback!.data as { reason: string; detail: string };
    assert.equal(fallbackData.reason, 'review_error');
    assert.match(fallbackData.detail, /审核模型超时/);
    assert.ok(runtime.events.some((event) => event.type === 'approval.request'), '应回退为人工审批请求');
  });
});

test('A-15 运行时在助手历史中保留推理内容并随下一轮发送', async () => {
  await withRepo(async (root) => {
    const seen: ModelMessage[][] = [];
    let round = 0;
    const provider: ModelProvider = {
      name: 'reasoning-capture',
      async *infer(req) {
        seen.push(req.messages.map((message) => ({ ...message })));
        round++;
        if (round === 1) {
          yield { type: 'thinking', delta: '先读取 demo.ts' };
          yield { type: 'text', delta: '我来读取文件' };
          yield { type: 'tool_use', call: { callId: 'r1', tool: 'read_file', input: { path: 'src/demo.ts' } } };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '读取完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const runtime = new AgentRuntime({ workspaceRoot: root, provider, maxSteps: 3 });
    const result = await runtime.runTask('读文件');
    assert.equal(result.outcome, 'completed');
    const secondMessages = seen[1] ?? [];
    const assistant = secondMessages.find((message) => message.role === 'assistant' && message.toolCalls?.length);
    assert.ok(assistant, '第二轮应包含带工具调用的助手历史');
    assert.equal(assistant?.reasoning, '先读取 demo.ts');
    assert.ok(assistant?.content.includes('我来读取文件'));
  });
});
