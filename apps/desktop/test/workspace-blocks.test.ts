import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';
import { listDirectories } from '../server/infrastructure/fs-browser.ts';
import { FsAccessError } from '../server/domain/fs-browser.ts';
import { extractBlockMarkers } from '../server/domain/blocks.ts';
import { composePromptWithBlocks } from '../server/infrastructure/block-sources.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ws-blocks-'));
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
      yield { type: 'text', delta: 'ok' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

test('fs-browser：只列出目录、禁止越出允许根', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'root');
    const inside = path.join(root, 'demo');
    const outside = path.join(outer, 'outside');
    await fs.mkdir(inside, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, 'file.txt'), 'x', 'utf8');

    const empty = await listDirectories(undefined, [root]);
    assert.deepEqual(empty.roots, [root]);
    assert.equal(empty.path, null);
    assert.equal(empty.entries.length, 1);

    const listing = await listDirectories(root, [root]);
    assert.equal(listing.path, root);
    assert.equal(listing.parent, null);
    assert.deepEqual(
      listing.entries.map((entry) => entry.name),
      ['demo'],
    );

    const nested = await listDirectories(inside, [root]);
    assert.equal(nested.parent, root);

    await assert.rejects(() => listDirectories(outside, [root]), FsAccessError);
  });
});

test('composePromptWithBlocks：提取 [skill]/[mcp] 标记并预加载内容', async () => {
  await withTempDir(async (dir) => {
    const skillDir = path.join(dir, '.trae', 'skills', 'code-review-standards');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: code-review-standards', 'description: 代码审查规范', '---', '', '# 正文内容', '', '检查可读性。'].join('\n'),
      'utf8',
    );

    const markers = extractBlockMarkers('请审查 [skill:code-review-standards] 并参考 [mcp:gh]');
    assert.deepEqual(markers.skills, ['code-review-standards']);
    assert.deepEqual(markers.mcp, ['gh']);
    assert.equal(markers.text, '请审查 并参考');

    const settings = {
      mcpServers: [{ name: 'gh', transport: 'stdio' as const }],
    } as unknown as Parameters<typeof composePromptWithBlocks>[1]['settings'];
    const composed = await composePromptWithBlocks('请审查 [skill:code-review-standards] [mcp:gh]', {
      workspaceRoot: dir,
      settings,
    });
    assert.match(composed, /请审查/);
    assert.match(composed, /<skill name="code-review-standards">/);
    assert.match(composed, /检查可读性/);
    assert.match(composed, /<mcp-servers>/);
    assert.match(composed, /gh \(stdio\)/);
  });
});

test('UI 桥接服务：目录浏览、工作区切换与输入块接口', async () => {
  await withTempDir(async (outer) => {
    const rootA = path.join(outer, 'proj-a');
    const rootB = path.join(outer, 'proj-b');
    await fs.mkdir(path.join(rootA, 'src'), { recursive: true });
    await fs.writeFile(path.join(rootA, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await fs.mkdir(path.join(rootB, 'lib'), { recursive: true });
    await fs.writeFile(path.join(rootB, 'lib', 'b.ts'), 'export const b = 2;\n', 'utf8');
    const skillDir = path.join(rootB, '.trae', 'skills', 'demo-skill');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: demo-skill', 'description: 演示技能', '---', '', '技能正文'].join('\n'),
      'utf8',
    );

    const settingsPath = path.join(outer, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        provider: 'mock',
        mcpServers: [
          {
            name: 'gh',
            transport: 'stdio',
            command: 'npx',
            args: ['@modelcontextprotocol/server-github'],
            env: { TOKEN: 'secret-token' },
          },
        ],
      }),
      'utf8',
    );

    const captured: ModelRequest[] = [];
    const previousRoots = process.env.LOOM_FS_ROOTS;
    process.env.LOOM_FS_ROOTS = outer;
    const handle = await startUiServer({
      workspaceRoot: rootA,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: recordingProvider(captured),
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath,
      sessionsDir: path.join(outer, '.sessions'),
    });
    try {
      const rootsRes = await fetch(`${handle.url}/api/fs/list`);
      assert.equal(rootsRes.status, 200);
      const roots = (await rootsRes.json()) as { roots: string[]; entries: { path: string }[] };
      assert.deepEqual(roots.roots, [await fs.realpath(outer)]);
      assert.deepEqual(
        roots.entries.map((entry) => path.basename(entry.path)),
        [path.basename(await fs.realpath(outer))],
      );

      const insideRes = await fetch(`${handle.url}/api/fs/list?path=${encodeURIComponent(rootA)}`);
      assert.equal(insideRes.status, 200);
      const inside = (await insideRes.json()) as { entries: { name: string }[] };
      assert.deepEqual(
        inside.entries.map((entry) => entry.name),
        ['src'],
      );

      const outsideRes = await fetch(
        `${handle.url}/api/fs/list?path=${encodeURIComponent(os.tmpdir())}`,
      );
      assert.equal(outsideRes.status, 403);

      const mcpRes = await fetch(`${handle.url}/api/blocks/mcp`);
      assert.equal(mcpRes.status, 200);
      const mcpText = await mcpRes.text();
      assert.match(mcpText, /"name":"gh"/);
      assert.doesNotMatch(mcpText, /secret-token/);
      assert.doesNotMatch(mcpText, /server-github/);

      const skillsA = (await (await fetch(`${handle.url}/api/blocks/skills`)).json()) as {
        skills: { name: string }[];
      };
      assert.ok(!skillsA.skills.some((skill) => skill.name === 'demo-skill'));

      const switchRes = await fetch(`${handle.url}/api/workspace/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: rootB }),
      });
      assert.equal(switchRes.status, 200);
      const state = (await switchRes.json()) as { workspaceRoot: string; workspaceName: string };
      assert.equal(state.workspaceRoot, await fs.realpath(rootB));
      assert.equal(state.workspaceName, 'proj-b');

      const tree = (await (await fetch(`${handle.url}/api/tree`)).json()) as {
        name: string;
        nodes: { name: string }[];
      };
      assert.equal(tree.name, 'proj-b');
      assert.ok(tree.nodes.some((node) => node.name === 'lib'));

      const skillsB = (await (await fetch(`${handle.url}/api/blocks/skills`)).json()) as {
        skills: { name: string; description: string }[];
      };
      const demoSkill = skillsB.skills.find((skill) => skill.name === 'demo-skill');
      assert.ok(demoSkill);
      assert.equal(demoSkill?.description, '演示技能');

      const skillDetail = (await (
        await fetch(`${handle.url}/api/blocks/skill?name=demo-skill`)
      ).json()) as { info: { name: string }; content: string };
      assert.equal(skillDetail.info.name, 'demo-skill');
      assert.match(skillDetail.content, /技能正文/);

      const badSkill = await fetch(`${handle.url}/api/blocks/skill?name=../etc`);
      assert.equal(badSkill.status, 404);

      const badSwitch = await fetch(`${handle.url}/api/workspace/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: os.tmpdir() }),
      });
      assert.equal(badSwitch.status, 403);

      const fileSwitch = await fetch(`${handle.url}/api/workspace/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path.join(rootB, 'lib', 'b.ts') }),
      });
      assert.equal(fileSwitch.status, 400);

      const taskRes = await fetch(`${handle.url}/api/task`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: '请说明 [skill:demo-skill] 和 [mcp:gh] 的用途' }),
      });
      assert.equal(taskRes.status, 200);
      assert.equal(captured.length, 1);
      const lastUser = captured[0]?.messages.filter((message) => message.role === 'user').at(-1);
      assert.ok(lastUser);
      assert.match(String(lastUser?.content), /技能正文/);
      assert.match(String(lastUser?.content), /gh \(stdio\)/);

      const finalState = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, unknown> }>;
      };
      const userEvent = finalState.events.find((event) => event.type === 'user.message');
      assert.ok(userEvent);
      // 原始输入完整保留（不丢失块标记），同时提供纯文本与结构化块用于消息列表展示。
      assert.match(String(userEvent?.data.text), /\[skill:demo-skill\]/);
      assert.match(String(userEvent?.data.text), /\[mcp:gh\]/);
      assert.equal(userEvent?.data.displayText, '请说明 和 的用途');
      assert.deepEqual(userEvent?.data.blocks, [
        { kind: 'skill', value: 'demo-skill' },
        { kind: 'mcp', value: 'gh' },
      ]);
      const skillEvent = finalState.events.find((event) => event.type === 'skill.loaded');
      assert.equal(skillEvent?.data.name, 'demo-skill');
      assert.equal(skillEvent?.data.ok, true);
      assert.match(String(skillEvent?.data.description), /演示技能/);
      const mcpEvent = finalState.events.find((event) => event.type === 'mcp.selected');
      assert.equal(mcpEvent?.data.name, 'gh');
      assert.equal(mcpEvent?.data.ok, true);
      assert.equal(mcpEvent?.data.transport, 'stdio');
    } finally {
      if (previousRoots === undefined) delete process.env.LOOM_FS_ROOTS;
      else process.env.LOOM_FS_ROOTS = previousRoots;
      await handle.close();
    }
  });
});

test('UI 桥接服务：工作区文件新建/重命名/删除与越界拒绝', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: recordingProvider([]),
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    try {
      const created = await post('/api/fs/create', { path: 'notes/new.md', kind: 'file' });
      assert.equal(created.status, 404);
      const madeDir = await post('/api/fs/create', { path: 'notes', kind: 'dir' });
      assert.equal(madeDir.status, 200);
      assert.equal(madeDir.data.path, 'notes');
      const createdFile = await post('/api/fs/create', { path: 'notes/new.md', kind: 'file' });
      assert.equal(createdFile.status, 200);
      assert.equal(await fs.readFile(path.join(root, 'notes', 'new.md'), 'utf8'), '');

      const duplicate = await post('/api/fs/create', { path: 'notes/new.md', kind: 'file' });
      assert.equal(duplicate.status, 409);

      const renamed = await post('/api/fs/rename', { path: 'notes/new.md', newName: 'renamed.md' });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.data.to, 'notes/renamed.md');
      assert.equal(await fs.readFile(path.join(root, 'notes', 'renamed.md'), 'utf8'), '');

      const badName = await post('/api/fs/rename', { path: 'notes/renamed.md', newName: '../evil.md' });
      assert.equal(badName.status, 400);

      const escape = await post('/api/fs/create', { path: '../escape.txt', kind: 'file' });
      assert.equal(escape.status, 403);

      const sensitive = await post('/api/fs/create', { path: '.env', kind: 'file' });
      assert.equal(sensitive.status, 403);

      const deleted = await post('/api/fs/delete', { path: 'notes/renamed.md' });
      assert.equal(deleted.status, 200);
      await assert.rejects(() => fs.access(path.join(root, 'notes', 'renamed.md')));

      const deletedDir = await post('/api/fs/delete', { path: 'notes' });
      assert.equal(deletedDir.status, 200);
      await assert.rejects(() => fs.access(path.join(root, 'notes')));
    } finally {
      await handle.close();
    }
  });
});
