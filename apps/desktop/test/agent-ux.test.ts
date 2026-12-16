import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-agent-ux-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function recordingProvider(captured: ModelRequest[]): ModelProvider {
  return {
    name: 'ux-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      captured.push(req);
      yield { type: 'text', delta: 'ok' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('补全数据源、引用缺失/截断提示与 /compact 接口', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'src', 'hello.ts'),
      'export function hello() {\n  return 1;\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(root, 'src', 'space name.ts'),
      'export const spaced = 7;\n',
      'utf8',
    );
    const bigLines = Array.from({ length: 460 }, (_, index) => `line ${index + 1}`).join('\n');
    await fs.writeFile(path.join(root, 'big.txt'), `${bigLines}\n`, 'utf8');
    const skillDir = path.join(root, '.trae', 'skills', 'big-skill');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: big-skill', 'description: 大技能正文', '---', '', 'A'.repeat(13_000)].join('\n'),
      'utf8',
    );
    const captured: ModelRequest[] = [];
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: recordingProvider(captured),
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
      const files = (await (await fetch(`${handle.url}/api/blocks/files?limit=100`)).json()) as {
        files: string[];
      };
      assert.ok(files.files.includes('src/hello.ts'));
      assert.ok(files.files.includes('src/space name.ts'));

      const symbols = (await (await fetch(`${handle.url}/api/blocks/symbols?limit=100`)).json()) as {
        symbols: Array<{ name: string; path: string }>;
      };
      assert.ok(symbols.symbols.some((item) => item.name === 'hello' && item.path === 'src/hello.ts'));

      // 缺失引用提示
      const missingTask = await post('/api/task', {
        wait: true,
        prompt: '请参考 @missing-file.ts 和 #MissingSymbol 说明用途',
      });
      assert.equal(missingTask.status, 200);
      const state1 = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, any> }>;
      };
      const missingNotice = [...state1.events]
        .reverse()
        .find((event) => event.type === 'context.notice');
      assert.ok(missingNotice);
      const missingItems = missingNotice!.data.items as Array<{ kind: string; label: string; detail: string }>;
      assert.ok(missingItems.some((item) => item.kind === 'missing' && item.label === '@missing-file.ts'));
      assert.ok(missingItems.some((item) => item.kind === 'missing' && item.label === '#MissingSymbol'));

      // 截断与缺失 Skill 提示
      const truncatedTask = await post('/api/task', {
        wait: true,
        prompt: '请阅读 @big.txt 和 [skill:big-skill] 以及 [skill:nonexistent]',
      });
      assert.equal(truncatedTask.status, 200);
      const state2 = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, any> }>;
      };
      const truncatedNotice = [...state2.events]
        .reverse()
        .find((event) => event.type === 'context.notice');
      assert.ok(truncatedNotice);
      const truncatedItems = truncatedNotice!.data.items as Array<{ kind: string; label: string; detail: string }>;
      assert.ok(truncatedItems.some((item) => item.kind === 'truncated' && item.label === '@big.txt'));
      assert.ok(truncatedItems.some((item) => item.kind === 'truncated' && item.label === 'Skill · big-skill'));
      assert.ok(truncatedItems.some((item) => item.kind === 'missing' && item.label === 'Skill · nonexistent'));
      const lastRequestText = (captured.at(-1)?.messages ?? [])
        .map((message) => String(message.content))
        .join('\n');
      assert.match(lastRequestText, /引用文件超过 400 行已截断/);
      assert.match(lastRequestText, /技能正文过长已截断/);

      // 含空格路径的文件块通过显式引用正常注入
      const spacedTask = await post('/api/task', {
        wait: true,
        prompt: '请读取附带的空格路径文件',
        segments: [
          { type: 'text', text: '请读取附带的空格路径文件 ' },
          { type: 'block', kind: 'file', value: 'src/space name.ts' },
        ],
      });
      assert.equal(spacedTask.status, 200);
      const spacedRequestText = (captured.at(-1)?.messages ?? [])
        .map((message) => String(message.content))
        .join('\n');
      assert.match(spacedRequestText, /spaced = 7/);

      // /compact 压缩接口：多轮历史压缩为摘要
      const compacted = await post('/api/compact', {});
      assert.equal(compacted.status, 200);
      assert.equal(compacted.data.compacted, true);
      assert.ok(compacted.data.budget);
    } finally {
      await handle.close();
    }
  });
});

test('异步任务模型：POST /api/task 立即返回 202 taskId，可查询任务并按会话停止', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const provider: ModelProvider = {
      name: 'async-test',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const last = req.messages.filter((message) => message.role === 'user').at(-1);
        if (last?.content.includes('阻塞异步')) {
          await new Promise<void>((resolve) => {
            const onAbort = (): void => resolve();
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', onAbort, { once: true });
            setTimeout(resolve, 5000);
          });
          return;
        }
        yield { type: 'text', delta: '立即完成' };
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
    try {
      const launched = await post('/api/task', { prompt: '阻塞异步任务' });
      assert.equal(launched.status, 202);
      assert.match(String(launched.data.taskId), /^task-/);
      assert.equal(typeof launched.data.sessionId, 'string');

      let busy = false;
      for (let i = 0; i < 100; i++) {
        const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
          busy: boolean;
          sessionId: string;
        };
        if (state.busy) {
          busy = true;
          assert.equal(state.sessionId, launched.data.sessionId);
          break;
        }
        await sleep(20);
      }
      assert.equal(busy, true);

      const duplicate = await post('/api/task', { prompt: '同会话重复' });
      assert.equal(duplicate.status, 409);

      const tasks = (await (await fetch(`${handle.url}/api/tasks`)).json()) as {
        tasks: Array<{ id: string; sessionId: string; status: string }>;
      };
      const running = tasks.tasks.find((task) => task.id === launched.data.taskId);
      assert.equal(running?.status, 'running');

      const stopped = await post('/api/stop', { sessionId: launched.data.sessionId });
      assert.equal(stopped.status, 200);
      let idle = false;
      for (let i = 0; i < 150; i++) {
        const state = (await (await fetch(`${handle.url}/api/state`)).json()) as { busy: boolean };
        if (!state.busy) {
          idle = true;
          break;
        }
        await sleep(20);
      }
      assert.equal(idle, true, '停止后任务应很快结束');
      const tasksAfter = (await (await fetch(`${handle.url}/api/tasks`)).json()) as {
        tasks: Array<{ id: string; status: string }>;
      };
      const finished = tasksAfter.tasks.find((task) => task.id === launched.data.taskId);
      assert.notEqual(finished?.status, 'running');
    } finally {
      await handle.close();
    }
  });
});
