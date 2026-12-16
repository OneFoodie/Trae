import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';
import { SESSION_TTL_MS } from '../server/domain/auth.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-auth-ws-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function recordingProvider(captured: ModelRequest[]): ModelProvider {
  return {
    name: 'recording-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      captured.push(req);
      yield { type: 'text', delta: 'done' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

test('本地账号：首次注册、30 天会话、强制鉴权、登录/登出与无默认工作区', async () => {
  await withTempDir(async (outer) => {
    const proj = path.join(outer, 'my-project');
    await fs.mkdir(path.join(proj, 'src'), { recursive: true });
    await fs.writeFile(path.join(proj, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
    const authPath = path.join(outer, 'auth.json');
    const settingsPath = path.join(outer, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ provider: 'mock' }), 'utf8');

    const handle = await startUiServer({
      port: 0,
      authPath,
      workspaceHistoryPath: path.join(outer, 'workspaces.json'),
      settingsPath,
      indexDir: path.join(outer, 'index'),
      checkpointDir: path.join(outer, 'checkpoints'),
      sessionsDir: path.join(outer, 'sessions'),
      staticDir: path.join(outer, 'dist'),
    });
    try {
      const call = async (
        pathname: string,
        options: { method?: string; body?: unknown; token?: string } = {},
      ): Promise<{ status: number; data: Record<string, any> }> => {
        const headers: Record<string, string> = {};
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        if (options.token) headers.authorization = `Bearer ${options.token}`;
        const res = await fetch(`${handle.url}${pathname}`, {
          method: options.method ?? 'GET',
          headers,
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        });
        return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
      };

      // 未登录时受保护接口返回 401；status 公开。
      assert.equal(handle.workspaceRoot, null);
      assert.equal((await call('/api/state')).status, 401);
      const initialStatus = await call('/api/auth/status');
      assert.equal(initialStatus.status, 200);
      assert.deepEqual(initialStatus.data, { hasAccount: false, authenticated: false, username: null });

      // 注册校验与首次注册。
      assert.equal(
        (await call('/api/auth/register', { method: 'POST', body: { username: 'a', password: '123' } })).status,
        400,
      );
      const registered = await call('/api/auth/register', {
        method: 'POST',
        body: { username: 'tester', password: 'secret-pass' },
      });
      assert.equal(registered.status, 200);
      const token = String(registered.data.token);
      assert.ok(token.length >= 32);
      assert.equal(registered.data.username, 'tester');

      // 仅允许一个本地账号。
      const duplicate = await call('/api/auth/register', {
        method: 'POST',
        body: { username: 'other', password: 'secret-pass' },
      });
      assert.equal(duplicate.status, 409);

      // 密码不落明文，会话有效期为 30 天。
      const authRaw = await fs.readFile(authPath, 'utf8');
      assert.doesNotMatch(authRaw, /secret-pass/);
      const authDb = JSON.parse(authRaw) as { users: unknown[]; sessions: { createdAt: number; expiresAt: number }[] };
      assert.equal(authDb.users.length, 1);
      assert.equal(authDb.sessions[0]!.expiresAt - authDb.sessions[0]!.createdAt, SESSION_TTL_MS);

      // 已登录但未选择工程目录：state 返回 needsWorkspace，其余业务接口 409。
      const emptyState = await call('/api/state', { token });
      assert.equal(emptyState.status, 200);
      assert.equal(emptyState.data.needsWorkspace, true);
      assert.equal(emptyState.data.workspaceRoot, null);
      assert.equal((await call('/api/tree', { token })).status, 409);
      assert.equal((await call('/api/sessions', { token })).status, 409);

      // 选择工程目录后才开放工作区能力，并记录最近目录。
      const switched = await call('/api/workspace/switch', {
        method: 'POST',
        token,
        body: { path: proj },
      });
      assert.equal(switched.status, 200);
      assert.equal(switched.data.needsWorkspace, false);
      assert.equal(switched.data.workspaceRoot, await fs.realpath(proj));
      const tree = await call('/api/tree', { token });
      assert.equal(tree.status, 200);
      const recent = await call('/api/workspace/recent', { token });
      assert.equal(recent.status, 200);
      assert.equal(recent.data.items[0].path, await fs.realpath(proj));
      assert.equal(recent.data.items[0].exists, true);

      // 错误密码 401，正确密码可重新登录；登出后旧 token 失效。
      assert.equal(
        (await call('/api/auth/login', { method: 'POST', body: { username: 'tester', password: 'wrong' } })).status,
        401,
      );
      const login = await call('/api/auth/login', {
        method: 'POST',
        body: { username: 'tester', password: 'secret-pass' },
      });
      assert.equal(login.status, 200);
      const token2 = String(login.data.token);
      assert.ok(token2.length >= 32);
      assert.equal((await call('/api/auth/me', { token: token2 })).status, 200);
      assert.equal((await call('/api/auth/logout', { method: 'POST', token: token2 })).status, 200);
      assert.equal((await call('/api/state', { token: token2 })).status, 401);
    } finally {
      await handle.close();
    }
  });
});

test('智能体：所有智能体具备完整工具；默认开发模式不追加指令；自定义智能体按配置附加指令', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'repo');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n', 'utf8');
    const settingsPath = path.join(outer, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        provider: 'mock',
        defaultAgent: 'development',
        agents: [
          { id: 'development', name: '开发', description: '默认开发模式', instruction: '' },
          {
            id: 'custom-review',
            name: '自定义审查',
            description: '自定义说明',
            instruction: 'CUSTOM-AGENT-INSTRUCTION',
          },
        ],
      }),
      'utf8',
    );
    const captured: ModelRequest[] = [];
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, 'workspaces.json'),
      provider: recordingProvider(captured),
      indexDir: path.join(outer, 'index'),
      checkpointDir: path.join(outer, 'checkpoints'),
      settingsPath,
      sessionsDir: path.join(outer, 'sessions'),
    });
    try {
      const postTask = async (prompt: string, agentId?: string) => {
        const res = await fetch(`${handle.url}/api/task`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ wait: true, prompt, ...(agentId ? { agentId } : {}) }),
        });
        assert.equal(res.status, 200);
      };

      await postTask('直接实现功能', 'development');
      assert.equal(captured.length, 1);
      const devTools = (captured[0]!.tools ?? []).map((tool) => tool.name);
      assert.ok(devTools.includes('edit_file'), '开发模式应拥有写工具');
      assert.ok(devTools.includes('run_command'), '开发模式应拥有命令工具');
      const devMessages = JSON.stringify(captured[0]!.messages);
      assert.doesNotMatch(devMessages, /CUSTOM-AGENT-INSTRUCTION/);
      assert.doesNotMatch(devMessages, /运行模式/);

      await postTask('按自定义智能体执行', 'custom-review');
      assert.equal(captured.length, 2);
      const customTools = (captured[1]!.tools ?? []).map((tool) => tool.name);
      assert.ok(customTools.includes('edit_file'), '自定义智能体同样拥有完整工具');
      assert.ok(customTools.includes('run_command'), '自定义智能体同样拥有完整工具');
      const customMessages = JSON.stringify(captured[1]!.messages);
      assert.match(customMessages, /CUSTOM-AGENT-INSTRUCTION/);

      const stateRes = await fetch(`${handle.url}/api/state`);
      const state = (await stateRes.json()) as { events: Array<{ type: string; data: Record<string, any> }> };
      const userMessages = state.events.filter((event) => event.type === 'user.message');
      assert.equal(userMessages.length, 2);
      assert.equal(userMessages[0]!.data.agentId, 'development');
      assert.equal(userMessages[0]!.data.agentName, '开发');
      assert.equal(userMessages[1]!.data.agentId, 'custom-review');
      assert.equal(userMessages[1]!.data.agentName, '自定义审查');
    } finally {
      await handle.close();
    }
  });
});
