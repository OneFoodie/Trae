import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-attach-files-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('F-18 文本文件附件：上传/读取、发送时注入正文并标注不可信来源，超长截断提示', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const captured: ModelRequest[] = [];
    const provider: ModelProvider = {
      name: 'attachment-test',
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        captured.push(req);
        yield { type: 'text', delta: '已阅读附件' };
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
      const content = '# 项目笔记\n重要约定：统一使用 pnpm 安装依赖。\n';
      const dataUrl = `data:text/markdown;base64,${Buffer.from(content, 'utf8').toString('base64')}`;
      const uploaded = await post('/api/attachments', { dataUrl, name: 'notes.md' });
      assert.equal(uploaded.status, 200);
      const attachment = uploaded.data.attachment as { id: string; kind: string; name: string; ext?: string };
      assert.equal(attachment.kind, 'file');
      assert.equal(attachment.name, 'notes.md');
      assert.equal(attachment.ext, '.md');

      const readRes = await fetch(`${handle.url}/api/attachments/${attachment.id}`);
      assert.equal(readRes.status, 200);
      assert.equal(await readRes.text(), content);

      const task = await post('/api/task', {
        wait: true,
        prompt: '请参考附件',
        segments: [
          { type: 'text', text: '请参考附件 ' },
          { type: 'block', kind: 'attachment', value: attachment.id, label: '附件 · notes.md' },
        ],
      });
      assert.equal(task.status, 200);
      assert.equal(task.data.outcome, 'completed');
      const sentText = captured.at(-1)!.messages.map((message) => String(message.content)).join('\n');
      assert.match(sentText, /<attachment name="notes\.md">/);
      assert.match(sentText, /<untrusted source="attachment:notes\.md">/);
      assert.match(sentText, /重要约定：统一使用 pnpm 安装依赖/);

      // 不支持的文件类型被拒绝。
      const rejected = await post('/api/attachments', {
        dataUrl: `data:application/octet-stream;base64,${Buffer.from('MZ').toString('base64')}`,
        name: 'tool.exe',
      });
      assert.equal(rejected.status, 400);
      assert.match(String(rejected.data.error), /不支持的文件类型/);

      // 超长文本附件按预算截断并产生可见提示。
      const bigContent = 'A'.repeat(13_000);
      const bigUpload = await post('/api/attachments', {
        dataUrl: `data:text/plain;base64,${Buffer.from(bigContent, 'utf8').toString('base64')}`,
        name: 'big.txt',
      });
      assert.equal(bigUpload.status, 200);
      const bigTask = await post('/api/task', {
        wait: true,
        prompt: '读取大附件',
        segments: [
          { type: 'text', text: '读取大附件 ' },
          { type: 'block', kind: 'attachment', value: bigUpload.data.attachment.id, label: '附件 · big.txt' },
        ],
      });
      assert.equal(bigTask.status, 200);
      const bigSent = captured.at(-1)!.messages.map((message) => String(message.content)).join('\n');
      assert.match(bigSent, /附件内容过长已截断/);
      assert.match(bigSent, /\[文件摘要\] big\.txt/);
      assert.match(bigSent, /总字符数：13000/);
      assert.match(bigSent, /已生成文件摘要/);
      const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, any> }>;
      };
      const noticeEvent = state.events
        .filter((event) => event.type === 'context.notice')
        .at(-1);
      assert.ok(noticeEvent);
      assert.ok(
        (noticeEvent!.data.items as Array<{ kind: string; label: string }>).some(
          (item) => item.kind === 'truncated' && item.label.includes('big.txt'),
        ),
      );
    } finally {
      await handle.close();
    }
  });
});
