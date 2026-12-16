import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-model-routing-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function settingsPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'mock',
    modelBaseUrl: 'https://api.example.test/v1',
    modelName: 'model-a',
    modelApiKey: '',
    summaryBaseUrl: 'https://summary.example.test/v1',
    summaryModel: 'summary-a',
    summaryApiKey: '',
    rerankModel: '',
    embeddingBaseUrl: '',
    embeddingModel: 'embed-a',
    embeddingApiKey: '',
    terminalShell: '',
    clearKeys: [],
    ...overrides,
  };
}

test('F-20 按智能体/角色模型路由：模型覆盖、角色模型配置与按智能体用量事件', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const calls: Array<{ model: string; lastUser: string }> = [];
    const baseProvider: ModelProvider = {
      name: 'base-provider',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const lastUser = req.messages.filter((message) => message.role === 'user').at(-1);
        calls.push({ model: 'base-provider', lastUser: String(lastUser?.content ?? '') });
        yield { type: 'text', delta: '由默认模型回复' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3 } };
      },
    };
    const factory = (model: string): ModelProvider => ({
      name: `provider-${model}`,
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const lastUser = req.messages.filter((message) => message.role === 'user').at(-1);
        calls.push({ model, lastUser: String(lastUser?.content ?? '') });
        yield { type: 'text', delta: `由 ${model} 回复` };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 7 } };
      },
    });
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: baseProvider,
      providerFactory: factory,
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (
      url: string,
      body: unknown,
    ): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    try {
      const saved = await post(
        '/api/settings',
        settingsPayload({
          defaultAgent: 'development',
          classifierModel: 'cls-model',
          criticModel: 'crit-model',
          explorerModel: 'explorer-model',
          agents: [
            {
              id: 'development',
              name: '开发',
              description: '',
              instruction: '',
              model: '',
            },
            {
              id: 'review',
              name: '代码审查',
              description: '',
              instruction: '',
              model: 'review-model',
            },
          ],
        }),
      );
      assert.equal(saved.status, 200);
      const publicSettings = saved.data.settings as Record<string, any>;
      assert.equal(publicSettings.classifierModel, 'cls-model');
      assert.equal(publicSettings.criticModel, 'crit-model');
      assert.equal(publicSettings.explorerModel, 'explorer-model');
      assert.equal(publicSettings.agents[1].model, 'review-model');

      const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        roles: Record<string, string>;
      };
      assert.equal(state.roles.classifier, 'cls-model');
      assert.equal(state.roles.critic, 'crit-model');
      assert.equal(state.roles.explorer, 'explorer-model');
      assert.equal(state.roles.executor, 'model-a');

      // 选择配置了模型覆盖的智能体：任务路由到对应模型 Provider。
      const reviewTask = await post('/api/task', {
        prompt: '请审查这段改动',
        agentId: 'review',
        wait: true,
      });
      assert.equal(reviewTask.status, 200);
      assert.equal(reviewTask.data.outcome, 'completed');
      assert.equal(reviewTask.data.text, '由 review-model 回复');
      assert.equal(calls.at(-1)?.model, 'review-model');

      // 切回默认智能体：使用全局基础 Provider，支持动态切换。
      const devTask = await post('/api/task', {
        prompt: '继续开发',
        agentId: 'development',
        wait: true,
      });
      assert.equal(devTask.status, 200);
      assert.equal(devTask.data.text, '由默认模型回复');
      assert.equal(calls.at(-1)?.model, 'base-provider');

      const finalState = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, any> }>;
      };
      const userEvents = finalState.events.filter((event) => event.type === 'user.message');
      assert.equal(userEvents.at(-2)?.data.agentId, 'review');
      assert.equal(userEvents.at(-2)?.data.model, 'review-model');
      assert.equal(userEvents.at(-1)?.data.agentId, 'development');
      assert.equal(userEvents.at(-1)?.data.model, 'model-a');

      // 非法智能体模型名应被设置校验拒绝。
      const invalidModel = await post(
        '/api/settings',
        settingsPayload({
          agents: [{ id: 'bad', name: '坏模型', description: '', instruction: '', model: 123 }],
        }),
      );
      assert.equal(invalidModel.status, 400);
      const tooLongModel = await post(
        '/api/settings',
        settingsPayload({
          agents: [{ id: 'bad', name: '长模型', description: '', instruction: '', model: 'm'.repeat(200) }],
        }),
      );
      assert.equal(tooLongModel.status, 400);
    } finally {
      await handle.close();
    }
  });
});

test('F-20 模型能力探测接口返回能力与降级建议', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: {
        name: 'caps',
        async *infer() {
          yield { type: 'text' as const, delta: 'ok' };
          yield { type: 'done' as const, stopReason: 'end_turn' as const, usage: { inputTokens: 0, outputTokens: 0 } };
        },
      },
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    try {
      const res = await fetch(`${handle.url}/api/model-capabilities?model=deepseek-flash`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        model: string;
        protocol: string;
        capabilities: { longContext?: boolean; vision?: boolean; thinking?: boolean; maxContextTokens?: number };
        degradations: string[];
      };
      assert.equal(data.model, 'deepseek-flash');
      assert.equal(data.protocol, 'openai');
      assert.equal(data.capabilities.longContext, true);
      assert.equal(data.capabilities.vision, true);
      assert.equal(data.capabilities.thinking, true);
      assert.equal(data.capabilities.maxContextTokens, 1_000_000);
      assert.ok(Array.isArray(data.degradations));
    } finally {
      await handle.close();
    }
  });
});

test('F-09 任务运行中保存设置延后到回合结束应用', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const provider: ModelProvider = {
      name: 'defer-provider',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const system = req.messages[0]?.content ?? '';
        if (system.includes('只读子代理')) {
          yield {
            type: 'text',
            delta: JSON.stringify({ summary: '子代理完成', findings: [], risks: [] }),
          };
          yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        const lastUserIndex = req.messages.map((message) => message.role).lastIndexOf('user');
        const hasTool =
          lastUserIndex >= 0 &&
          req.messages.slice(lastUserIndex + 1).some((message) => message.role === 'tool');
        if (!hasTool) {
          markStarted();
          await gate;
          yield {
            type: 'tool_use',
            call: {
              callId: 'spawn-1',
              tool: 'spawn_agent',
              input: { task: '延迟任务', type: 'explorer', max_steps: 5 },
            },
          };
          yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
          return;
        }
        yield { type: 'text', delta: '完成' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider,
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (
      url: string,
      body: unknown,
    ): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    const readState = async (): Promise<{
      busy: boolean;
      events: Array<{ type: string; data: Record<string, any> }>;
    }> => (await (await fetch(`${handle.url}/api/state`)).json()) as any;
    const waitIdle = async (): Promise<void> => {
      for (let i = 0; i < 200; i++) {
        const state = await readState();
        if (!state.busy) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('任务未在预期时间内结束');
    };
    try {
      const initialSave = await post('/api/settings', settingsPayload({ subagentMaxSteps: 2 }));
      assert.equal(initialSave.status, 200);

      const launched = await post('/api/task', { prompt: '开始延迟热更新测试' });
      assert.equal(launched.status, 202);
      await started;

      // 任务运行中保存新设置：子代理步数预算从 2 改为 1，应延后到当前回合结束。
      const savedDuringRun = await post('/api/settings', settingsPayload({ subagentMaxSteps: 1 }));
      assert.equal(savedDuringRun.status, 200);
      const publicDuringRun = (await (await fetch(`${handle.url}/api/settings`)).json()) as {
        subagentMaxSteps: number;
      };
      assert.equal(publicDuringRun.subagentMaxSteps, 1);
      releaseGate();
      await waitIdle();

      const firstState = await readState();
      const firstSubagentStart = firstState.events
        .filter((event) => event.type === 'subagent.start')
        .at(-1);
      assert.equal(
        firstSubagentStart?.data.maxSteps,
        2,
        '运行中任务应继续使用回合开始时的设置',
      );

      // 下一回合应使用新设置。
      const second = await post('/api/task', { prompt: '再次执行', wait: true });
      assert.equal(second.status, 200);
      const secondState = await readState();
      const secondSubagentStart = secondState.events
        .filter((event) => event.type === 'subagent.start')
        .at(-1);
      assert.equal(secondSubagentStart?.data.maxSteps, 1, '下一回合应应用新设置');
    } finally {
      await handle.close();
    }
  });
});
