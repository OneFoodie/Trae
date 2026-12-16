import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-session-ops-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface SessionEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

test('F-15 会话级操作：编辑重发、重新生成、重试失败回合与分支会话', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const captured: string[] = [];
    let failedOnce = false;
    const provider: ModelProvider = {
      name: 'session-ops-test',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        const lastUser = req.messages.filter((message) => message.role === 'user').at(-1);
        const text = String(lastUser?.content ?? '');
        captured.push(text);
        if (text.includes('触发失败') && !failedOnce) {
          failedOnce = true;
          throw new Error('模拟模型失败');
        }
        yield { type: 'text', delta: `回答:${text}` };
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
      body: unknown = {},
    ): Promise<{ status: number; data: Record<string, any> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    const state = async (): Promise<{
      sessionId: string;
      events: SessionEvent[];
      busy: boolean;
    }> => (await (await fetch(`${handle.url}/api/state`)).json()) as any;

    try {
      const first = await post('/api/task', { prompt: '第一问', wait: true });
      assert.equal(first.status, 200);
      const second = await post('/api/task', { prompt: '第二问', wait: true });
      assert.equal(second.status, 200);

      const before = await state();
      const userEvents = before.events.filter((event) => event.type === 'user.message');
      assert.equal(userEvents.length, 2);
      const firstSeq = userEvents[0]!.seq;

      // 编辑第一条用户消息并重发：截断其后的对话。
      const edited = await post('/api/sessions/edit', {
        seq: firstSeq,
        text: '修改后的第一问',
        wait: true,
      });
      assert.equal(edited.status, 200);
      assert.equal(edited.data.outcome, 'completed');
      assert.equal(captured.at(-1), '修改后的第一问');
      const afterEdit = await state();
      const editUsers = afterEdit.events.filter((event) => event.type === 'user.message');
      assert.equal(editUsers.length, 1);
      assert.equal(editUsers[0]!.data.text, '修改后的第一问');
      assert.equal(
        afterEdit.events.some((event) => JSON.stringify(event).includes('第二问')),
        false,
        '被编辑消息之后的历史应被截断',
      );

      // 重新生成上一条回复：保留更早历史，重跑最后一条用户消息。
      const regenerated = await post('/api/sessions/regenerate', { wait: true });
      assert.equal(regenerated.status, 200);
      assert.equal(regenerated.data.outcome, 'completed');
      assert.equal(captured.at(-1), '修改后的第一问');
      const afterRegenerate = await state();
      assert.equal(
        afterRegenerate.events.filter((event) => event.type === 'user.message').length,
        1,
      );
      assert.ok(
        afterRegenerate.events.some(
          (event) => event.type === 'model.delta' && String(event.data.text ?? '').includes('修改后的第一问'),
        ),
      );

      // 失败回合：先触发失败，再一键重试，重试前截断失败回合。
      const failed = await post('/api/task', { prompt: '触发失败', wait: true });
      assert.equal(failed.status, 200);
      assert.equal(failed.data.outcome, 'error');
      const retried = await post('/api/sessions/retry', { wait: true });
      assert.equal(retried.status, 200);
      assert.equal(retried.data.outcome, 'completed');
      assert.equal(captured.at(-1), '触发失败');
      const afterRetry = await state();
      const retryUsers = afterRetry.events.filter((event) => event.type === 'user.message');
      assert.equal(retryUsers.filter((event) => event.data.text === '触发失败').length, 1);
      const outcomes = afterRetry.events
        .filter((event) => event.type === 'turn.finished')
        .map((event) => event.data.outcome);
      assert.equal(outcomes.at(-1), 'completed');

      // 最近回合已完成时再次重试应返回 409。
      const redundantRetry = await post('/api/sessions/retry', { wait: true });
      assert.equal(redundantRetry.status, 409);

      // 错误参数校验。
      const badSeq = await post('/api/sessions/edit', { seq: 999999, text: '无目标' });
      assert.equal(badSeq.status, 404);
      const missingSeq = await post('/api/sessions/edit', { text: '缺少 seq' });
      assert.equal(missingSeq.status, 400);

      // 分支当前会话：新会话独立，事件流完整复制，原会话保持不变。
      const originalState = await state();
      const forked = await post('/api/sessions/fork', {});
      assert.equal(forked.status, 200);
      const forkedSession = forked.data.session as { id: string; title: string };
      assert.notEqual(forkedSession.id, originalState.sessionId);
      assert.match(forkedSession.title, /分支/);
      const forkedState = (forked.data.state as { sessionId: string; events: SessionEvent[]; busy: boolean });
      assert.equal(forkedState.sessionId, forkedSession.id);
      assert.equal(forkedState.events.length, originalState.events.length);
      const sessionsRes = (await (await fetch(`${handle.url}/api/sessions`)).json()) as {
        sessions: Array<{ id: string }>;
      };
      const sessionIds = sessionsRes.sessions.map((item) => item.id);
      assert.ok(sessionIds.includes(originalState.sessionId));
      assert.ok(sessionIds.includes(forkedSession.id));

      // 从指定事件 seq 分支：只保留截止该事件的历史。
      const switched = await post('/api/sessions/switch', { id: originalState.sessionId });
      assert.equal(switched.status, 200);
      const partialFork = await post('/api/sessions/fork', { fromSeq: firstSeq });
      assert.equal(partialFork.status, 200);
      const partialState = partialFork.data.state as { events: SessionEvent[] };
      assert.equal(partialState.events.length, 1);
      assert.equal(partialState.events[0]?.seq, firstSeq);
      assert.equal(partialState.events[0]?.type, 'user.message');
    } finally {
      await handle.close();
    }
  });
});
