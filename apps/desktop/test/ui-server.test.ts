import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';
import { isAllowedApiOrigin } from '../server/interfaces/http/http-utils.ts';
import { parsePromptReferences } from '../server/domain/prompt-references.ts';
import { TerminalManager, type PtyProcess, type PtySpawner } from '../server/infrastructure/terminal.ts';

test('UI 桥接服务：ask_user 提问事件经 /api/question 回答后继续执行', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-question-'));
  const provider: ModelProvider = {
    name: 'question-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'tool') {
        yield { type: 'text', delta: `已收到回答：${last.content}` };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
        return;
      }
      yield {
        type: 'tool_use',
        call: {
          callId: 'q-srv-1',
          tool: 'ask_user',
          input: { question: '选择部署环境？', options: ['测试环境', '生产环境'] },
        },
      };
      yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    provider,
    indexDir: path.join(root, '.index'),
    checkpointDir: path.join(root, '.checkpoints'),
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
  });
  try {
    const unknownRes = await fetch(`${handle.url}/api/question`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'missing', answer: 'x' }),
    });
    assert.equal(unknownRes.status, 404);

    const taskPromise = fetch(`${handle.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true, prompt: '部署服务' }),
    });
    let answered = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const res = await fetch(`${handle.url}/api/question`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callId: 'q-srv-1', answer: '测试环境' }),
      });
      if (res.status === 200) {
        answered = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(answered, true, '应在超时前提交回答');
    const taskRes = await taskPromise;
    assert.equal(taskRes.status, 200);
    const task = (await taskRes.json()) as { outcome: string; text: string };
    assert.equal(task.outcome, 'completed');
    assert.match(task.text, /已收到回答/);
    assert.match(task.text, /"text":"测试环境"/);
    const stateRes = await fetch(`${handle.url}/api/state`);
    const state = (await stateRes.json()) as { events: Array<{ type: string; data: Record<string, unknown> }> };
    const questionEvent = state.events.find((event) => event.type === 'question.request');
    assert.ok(questionEvent);
    assert.equal(questionEvent.data.callId, 'q-srv-1');
    assert.deepEqual(questionEvent.data.options, ['测试环境', '生产环境']);
  } finally {
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('@ 引用解析与注入：文件引用进入 S6 上下文，敏感文件被跳过', async () => {
  assert.deepEqual(
    parsePromptReferences('解释 @src/auth.ts 和 #verifyPassword，忽略 foo@bar.com 与 @workspace'),
    [
      { marker: '@', value: 'src/auth.ts' },
      { marker: '#', value: 'verifyPassword' },
    ],
  );
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-refs-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src', 'auth.ts'), 'export function login() {\n  return true;\n}\n', 'utf8');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
  const captured: ModelRequest[] = [];
  const provider: ModelProvider = {
    name: 'refs-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      captured.push(req);
      yield { type: 'text', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    provider,
    indexDir: path.join(root, '.index'),
    checkpointDir: path.join(root, '.checkpoints'),
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
  });
  try {
    const res = await fetch(`${handle.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true, prompt: '解释 @src/auth.ts 以及 @.env' }),
    });
    assert.equal(res.status, 200);
    const req = captured[0]!;
    const referenceMessage = req.messages.find(
      (message) => message.role === 'system' && message.content.includes('引用内容（S6）'),
    );
    assert.ok(referenceMessage, '应注入 S6 引用消息');
    assert.match(referenceMessage.content, /@src\/auth\.ts/);
    assert.match(referenceMessage.content, /export function login/);
    assert.equal(referenceMessage.content.includes('SECRET=1'), false);
    assert.equal(referenceMessage.content.includes('@.env'), false);
    assert.equal(req.messages[req.messages.length - 1]?.role, 'user');
  } finally {
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('UI 桥接服务：项目记忆读取、保存与删除接口', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-memory-'));
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    indexDir: path.join(root, '.index'),
    checkpointDir: path.join(root, '.checkpoints'),
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
  });
  try {
    const empty = (await (await fetch(`${handle.url}/api/memory`)).json()) as { content: string };
    assert.equal(empty.content, '');
    const saveRes = await fetch(`${handle.url}/api/memory`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '- 测试命令: npm test\n' }),
    });
    assert.equal(saveRes.status, 200);
    const loaded = (await (await fetch(`${handle.url}/api/memory`)).json()) as { content: string };
    assert.equal(loaded.content, '- 测试命令: npm test\n');
    assert.equal(await fs.readFile(path.join(root, '.loom', 'memory.md'), 'utf8'), '- 测试命令: npm test\n');
    const delRes = await fetch(`${handle.url}/api/memory`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const afterDelete = (await (await fetch(`${handle.url}/api/memory`)).json()) as { content: string };
    assert.equal(afterDelete.content, '');
  } finally {
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('UI 桥接服务：state/search/task/file/undo 接口与向量搜索配置', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-'));
  const indexDir = path.join(root, '.index');
  const checkpointDir = path.join(root, '.checkpoints');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'src', 'auth.ts'),
    [
      'export function verifyPassword(input: string, storedHash: string): boolean {',
      '  // 登录校验逻辑',
      '  return input === storedHash;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(path.join(root, 'src', 'crlf.txt'), 'a\r\nb\r\n', 'utf8');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');

  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    indexDir,
    checkpointDir,
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
  });
  try {
    assert.equal(handle.workspaceRoot, root);
    const pageRes = await fetch(`${handle.url}/`);
    assert.equal(pageRes.status, 200);
    assert.match(pageRes.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await pageRes.text(), /<div id="root">/);

    const stateRes = await fetch(`${handle.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      sessionId: string;
      sandbox: string;
      search: { vector: string; rerank: string | null; embedding: string };
      events: unknown[];
    };
    assert.match(state.sessionId, /^ui-/);
    assert.equal(state.sandbox, 'A');
    assert.match(state.search.vector, /sqlite/);
    assert.equal(state.search.embedding, 'hashing');

    const treeRes = await fetch(`${handle.url}/api/tree`);
    assert.equal(treeRes.status, 200);
    const tree = (await treeRes.json()) as {
      name: string;
      nodes: Array<{ name: string; path: string; kind: string; children?: unknown[] }>;
    };
    assert.equal(tree.nodes[0]?.kind, 'dir');
    assert.equal(tree.nodes[0]?.name, 'src');
    assert.ok(Array.isArray(tree.nodes[0]?.children));

    const searchRes = await fetch(`${handle.url}/api/search?q=${encodeURIComponent('verifyPassword')}`);
    assert.equal(searchRes.status, 200);
    const searched = (await searchRes.json()) as {
      results: Array<{ path: string; symbol: string; reason: string }>;
    };
    assert.ok(searched.results.length > 0);
    assert.equal(searched.results[0]?.path, 'src/auth.ts');
    assert.equal(searched.results[0]?.symbol, 'verifyPassword');

    const taskRes = await fetch(`${handle.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true, prompt: '解释 @src/auth.ts 中的 verifyPassword' }),
    });
    assert.equal(taskRes.status, 200);
    const task = (await taskRes.json()) as { outcome: string; text: string };
    assert.equal(task.outcome, 'completed');
    assert.match(task.text, /src\/auth\.ts/);

    const fileRes = await fetch(`${handle.url}/api/file?path=src/auth.ts`);
    assert.equal(fileRes.status, 200);
    const file = (await fileRes.json()) as { text: string };
    assert.match(file.text, /verifyPassword/);

    const deniedRes = await fetch(`${handle.url}/api/file?path=.env`);
    assert.equal(deniedRes.status, 403);

    const nonGitStatus = await fetch(`${handle.url}/api/git/status`);
    assert.equal(nonGitStatus.status, 200);
    const nonGit = (await nonGitStatus.json()) as { available: boolean; files: unknown[]; error?: string };
    assert.equal(nonGit.available, false);
    assert.deepEqual(nonGit.files, []);
    assert.match(nonGit.error ?? '', /不是 Git 仓库/);

    const saveRes = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'src/auth.ts', text: 'export const saved = true;\n' }),
    });
    assert.equal(saveRes.status, 200);
    const saved = (await saveRes.json()) as { ok: boolean; path: string; bytes: number };
    assert.equal(saved.ok, true);
    assert.equal(saved.path, 'src/auth.ts');
    assert.equal(
      await fs.readFile(path.join(root, 'src', 'auth.ts'), 'utf8'),
      'export const saved = true;\n',
    );

    const crlfSave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'src/crlf.txt', text: 'x\ny\n' }),
    });
    assert.equal(crlfSave.status, 200);
    assert.equal(await fs.readFile(path.join(root, 'src', 'crlf.txt'), 'utf8'), 'x\r\ny\r\n');

    const forbiddenSave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.env', text: 'SECRET=2\n' }),
    });
    assert.equal(forbiddenSave.status, 403);
    const upperEnvSave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.ENV', text: 'SECRET=2\n' }),
    });
    assert.equal(upperEnvSave.status, 403);
    const outsideSave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '../outside.txt', text: 'x' }),
    });
    assert.equal(outsideSave.status, 403);
    const missingSave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'src/missing.ts', text: 'x' }),
    });
    assert.equal(missingSave.status, 404);
    const badBodySave = await fetch(`${handle.url}/api/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'src/auth.ts', text: 123 }),
    });
    assert.equal(badBodySave.status, 400);

    const undoRes = await fetch(`${handle.url}/api/undo-all`, { method: 'POST' });
    assert.equal(undoRes.status, 200);
  } finally {
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('UI 桥接服务：Git 状态与差异接口', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-git-'));
  const root = path.join(base, 'workspace');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Loom Test');
  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const a = 1;\n', 'utf8');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
  git('add', 'src/a.ts');
  git('add', '.env');
  git('-c', 'commit.gpgsign=false', 'commit', '-m', 'init');

  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const a = 2;\n', 'utf8');
  await fs.writeFile(path.join(root, 'staged.ts'), 'export const staged = true;\n', 'utf8');
  git('add', 'staged.ts');
  await fs.writeFile(path.join(root, 'new.txt'), '新文件\n', 'utf8');

  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    indexDir: path.join(base, 'index'),
    checkpointDir: path.join(base, 'checkpoints'),
    settingsPath: path.join(base, 'settings.json'),
    sessionsDir: path.join(base, 'sessions'),
  });
  try {
    const statusRes = await fetch(`${handle.url}/api/git/status`);
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      available: boolean;
      branch: string | null;
      files: Array<{ path: string; status: string; staged: boolean; unstaged: boolean }>;
    };
    assert.equal(status.available, true);
    assert.equal(status.branch, git('rev-parse', '--abbrev-ref', 'HEAD').trim());
    const byPath = new Map(status.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('src/a.ts')?.status, 'modified');
    assert.equal(byPath.get('src/a.ts')?.unstaged, true);
    assert.equal(byPath.get('staged.ts')?.status, 'added');
    assert.equal(byPath.get('staged.ts')?.staged, true);
    assert.equal(byPath.get('new.txt')?.status, 'untracked');

    const diffRes = await fetch(`${handle.url}/api/git/diff?path=${encodeURIComponent('src/a.ts')}`);
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()) as { path: string; diff: string; binary: boolean; truncated: boolean };
    assert.equal(diff.path, 'src/a.ts');
    assert.match(diff.diff, /-const a = 1;/);
    assert.match(diff.diff, /\+const a = 2;/);
    assert.equal(diff.binary, false);
    assert.equal(diff.truncated, false);

    const stagedRes = await fetch(
      `${handle.url}/api/git/diff?path=${encodeURIComponent('staged.ts')}&staged=1`,
    );
    assert.equal(stagedRes.status, 200);
    const staged = (await stagedRes.json()) as { diff: string };
    assert.match(staged.diff, /\+export const staged = true;/);

    const untrackedRes = await fetch(`${handle.url}/api/git/diff?path=${encodeURIComponent('new.txt')}`);
    assert.equal(untrackedRes.status, 200);
    const untracked = (await untrackedRes.json()) as { diff: string };
    assert.match(untracked.diff, /\+新文件/);

    const missingParam = await fetch(`${handle.url}/api/git/diff`);
    assert.equal(missingParam.status, 400);
    const sensitiveRes = await fetch(`${handle.url}/api/git/diff?path=.env`);
    assert.equal(sensitiveRes.status, 403);
    const upperSensitiveRes = await fetch(`${handle.url}/api/git/diff?path=.ENV`);
    assert.equal(upperSensitiveRes.status, 403);
    const outsideRes = await fetch(`${handle.url}/api/git/diff?path=${encodeURIComponent('../outside.txt')}`);
    assert.equal(outsideRes.status, 403);
  } finally {
    await handle.close();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI 桥接服务：终端会话接口、SSE 快照与来源校验', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-term-'));
  class FakePty implements PtyProcess {
    dataListeners: Array<(data: string) => void> = [];
    exitListeners: Array<(event: { exitCode: number }) => void> = [];
    written: string[] = [];
    resized: Array<[number, number]> = [];
    killed = false;
    onData(listener: (data: string) => void) {
      this.dataListeners.push(listener);
      return { dispose: () => undefined };
    }
    onExit(listener: (event: { exitCode: number }) => void) {
      this.exitListeners.push(listener);
      return { dispose: () => undefined };
    }
    write(data: string): void {
      this.written.push(data);
    }
    resize(cols: number, rows: number): void {
      this.resized.push([cols, rows]);
    }
    kill(): void {
      this.killed = true;
    }
    emitData(data: string): void {
      for (const listener of [...this.dataListeners]) listener(data);
    }
    emitExit(exitCode: number): void {
      for (const listener of [...this.exitListeners]) listener({ exitCode });
    }
  }
  const ptys: FakePty[] = [];
  const spawner: PtySpawner = {
    spawn() {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  };
  const terminal = new TerminalManager({
    cwd: root,
    platform: 'win32',
    loadPty: () => spawner,
  });
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    indexDir: path.join(root, '.index'),
    checkpointDir: path.join(root, '.checkpoints'),
    terminal,
    settingsPath: path.join(root, '.loom-settings.json'),
    sessionsDir: path.join(root, '.loom-sessions'),
  });
  const controller = new AbortController();
  let pump: Promise<void> | undefined;
  try {
    assert.equal(isAllowedApiOrigin(undefined), true);
    assert.equal(isAllowedApiOrigin('http://localhost:5173'), true);
    assert.equal(isAllowedApiOrigin('http://127.0.0.1:8798'), true);
    assert.equal(isAllowedApiOrigin('http://tauri.localhost'), true);
    assert.equal(isAllowedApiOrigin('tauri://localhost'), true);
    assert.equal(isAllowedApiOrigin('https://evil.example'), false);
    assert.equal(isAllowedApiOrigin('null'), false);

    const evilRes = await fetch(`${handle.url}/api/terminal/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    assert.equal(evilRes.status, 403);
    const evilState = await fetch(`${handle.url}/api/state`, {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(evilState.status, 403);

    const startRes = await fetch(`${handle.url}/api/terminal/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
      body: JSON.stringify({ cols: 120, rows: 36 }),
    });
    assert.equal(startRes.status, 200);
    const info = (await startRes.json()) as {
      sessionId: string;
      shell: string;
      cols: number;
      rows: number;
      running: boolean;
    };
    assert.match(info.sessionId, /^term-/);
    assert.equal(info.running, true);
    assert.equal(info.cols, 120);
    assert.equal(info.shell, 'powershell.exe');

    const inputRes = await fetch(`${handle.url}/api/terminal/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'echo hi\r' }),
    });
    assert.equal(inputRes.status, 200);
    assert.deepEqual(ptys[0]!.written, ['echo hi\r']);

    const resizeRes = await fetch(`${handle.url}/api/terminal/resize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cols: 140, rows: 50 }),
    });
    assert.equal(resizeRes.status, 200);
    assert.deepEqual(await resizeRes.json(), { ok: true, cols: 140, rows: 50 });
    assert.deepEqual(ptys[0]!.resized, [[140, 50]]);

    const emptyInput = await fetch(`${handle.url}/api/terminal/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: '' }),
    });
    assert.equal(emptyInput.status, 400);
    const hugeInput = await fetch(`${handle.url}/api/terminal/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(64 * 1024 + 1) }),
    });
    assert.equal(hugeInput.status, 413);
    const badJson = await fetch(`${handle.url}/api/terminal/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad',
    });
    assert.equal(badJson.status, 400);
    const badResize = await fetch(`${handle.url}/api/terminal/resize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cols: '80' }),
    });
    assert.equal(badResize.status, 400);

    // SSE：先收到快照，再收到实时输出与退出事件。
    const streamRes = await fetch(
      `${handle.url}/api/terminal/stream?sessionId=${encodeURIComponent(info.sessionId)}`,
      { signal: controller.signal },
    );
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    const frames: Array<Record<string, unknown>> = [];
    let buffer = '';
    pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
            if (dataLine) {
              try {
                frames.push(JSON.parse(dataLine.slice(6)) as Record<string, unknown>);
              } catch {
                // 忽略无法解析帧
              }
            }
            idx = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // 主动 abort 结束读取
      }
    })();
    const waitForFrame = async (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 3000,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = frames.find(predicate);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error(`等待 SSE 帧超时: ${JSON.stringify(frames)}`);
    };

    const snapshot = await waitForFrame((frame) => frame.type === 'snapshot');
    assert.equal(snapshot.data, '');
    assert.equal(snapshot.running, true);
    assert.equal(snapshot.exitCode, null);

    ptys[0]!.emitData('hello\r\n');
    const dataFrame = await waitForFrame((frame) => frame.type === 'data');
    assert.equal(dataFrame.data, 'hello\r\n');

    // 第二个订阅者（模拟刷新/重连）先拿到历史快照（可能跨分片到达）。
    const resubRes = await fetch(
      `${handle.url}/api/terminal/stream?sessionId=${encodeURIComponent(info.sessionId)}`,
    );
    const resubReader = resubRes.body!.getReader();
    const resubDecoder = new TextDecoder();
    let resubText = '';
    const resubDeadline = Date.now() + 2000;
    while (!resubText.includes('"type":"snapshot"') && Date.now() < resubDeadline) {
      const { value, done } = await resubReader.read();
      if (done) break;
      if (value) resubText += resubDecoder.decode(value, { stream: true });
    }
    assert.match(resubText, /"type":"snapshot"/);
    assert.match(resubText, /hello\\r\\n/);
    await resubReader.cancel();

    ptys[0]!.emitExit(0);
    const exitFrame = await waitForFrame((frame) => frame.type === 'exit');
    assert.equal(exitFrame.exitCode, 0);
    await Promise.race([
      pump!,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE 未在退出后关闭')), 2000)),
    ]);
    pump = undefined;

    const exitedInput = await fetch(`${handle.url}/api/terminal/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'echo after exit\r' }),
    });
    assert.equal(exitedInput.status, 409);

    const unknownStream = await fetch(`${handle.url}/api/terminal/stream?sessionId=term-missing`);
    const unknownText = await unknownStream.text();
    assert.match(unknownText, /"type":"error"/);

    const restartRes = await fetch(`${handle.url}/api/terminal/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cols: 100, rows: 28 }),
    });
    assert.equal(restartRes.status, 200);
    const restarted = (await restartRes.json()) as { sessionId: string; running: boolean };
    assert.notEqual(restarted.sessionId, info.sessionId);
    assert.equal(restarted.running, true);
    assert.equal(ptys[0]!.killed, true);
    assert.equal(ptys.length, 2);
  } finally {
    controller.abort();
    if (pump) await pump.catch(() => undefined);
    await handle.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('UI 桥接服务：设置读写接口与密钥脱敏', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-settings-'));
  const root = path.join(base, 'workspace');
  await fs.mkdir(root, { recursive: true });
  const settingsPath = path.join(base, 'settings.json');
  await fs.writeFile(
    settingsPath,
    JSON.stringify({
      provider: 'openai',
      modelBaseUrl: 'https://model.example.test/v1',
      modelName: 'test-model',
      modelApiKey: 'sk-secret-model-key',
      summaryApiKey: 'sk-secret-summary-key',
      summaryBaseUrl: 'https://summary.example.test/v1',
      summaryModel: 'test-summary',
      rerankModel: 'test-rerank',
      embeddingBaseUrl: '',
      embeddingModel: 'test-embed',
      terminalShell: '',
    }),
    'utf8',
  );
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    indexDir: path.join(base, 'index'),
    checkpointDir: path.join(base, 'checkpoints'),
    settingsPath,
    sessionsDir: path.join(base, 'sessions'),
  });
  try {
    const getRes = await fetch(`${handle.url}/api/settings`);
    assert.equal(getRes.status, 200);
    const rawGet = await getRes.text();
    assert.equal(rawGet.includes('sk-secret-model-key'), false);
    assert.equal(rawGet.includes('sk-secret-summary-key'), false);
    const view = JSON.parse(rawGet) as {
      provider: string;
      modelName: string;
      keyStatuses: Record<string, { configured: boolean; source: string | null }>;
    };
    assert.equal(view.provider, 'openai');
    assert.equal(view.modelName, 'test-model');
    assert.deepEqual(view.keyStatuses.modelApiKey, { configured: true, source: 'settings' });
    assert.equal('modelApiKey' in view, false);

    const stateRes = await fetch(`${handle.url}/api/state`);
    const state = (await stateRes.json()) as {
      provider: string;
      summaryModel: string | null;
      search: { rerank: string | null };
    };
    assert.equal(state.provider, 'openai-compatible');
    assert.equal(state.summaryModel, 'test-summary');
    assert.equal(state.search.rerank, 'test-rerank');

    const updateBody = {
      provider: 'mock',
      modelBaseUrl: 'https://model2.example.test/v1',
      modelName: 'model-two',
      modelApiKey: '',
      summaryBaseUrl: 'https://summary2.example.test/v1',
      summaryModel: 'summary-two',
      summaryApiKey: 'sk-secret-summary-new',
      rerankModel: '',
      embeddingBaseUrl: 'https://embed.example.test/v1',
      embeddingModel: 'embed-two',
      embeddingApiKey: '',
      terminalShell: '',
      clearKeys: [],
    };
    const postRes = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(updateBody),
    });
    assert.equal(postRes.status, 200);
    const rawPost = await postRes.text();
    assert.equal(rawPost.includes('sk-secret-model-key'), false);
    assert.equal(rawPost.includes('sk-secret-summary-new'), false);
    const savedBody = JSON.parse(rawPost) as {
      ok: boolean;
      settings: {
        provider: string;
        modelName: string;
        summaryModel: string;
        keyStatuses: Record<string, { configured: boolean; source: string | null }>;
      };
    };
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.settings.provider, 'mock');
    assert.equal(savedBody.settings.modelName, 'model-two');
    assert.deepEqual(savedBody.settings.keyStatuses.modelApiKey, { configured: true, source: 'settings' });
    assert.deepEqual(savedBody.settings.keyStatuses.embeddingApiKey, {
      configured: true,
      source: 'fallback',
    });
    const onDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(onDisk.modelApiKey, 'sk-secret-model-key');
    assert.equal(onDisk.summaryApiKey, 'sk-secret-summary-new');
    assert.equal(onDisk.provider, 'mock');
    assert.equal(onDisk.modelName, 'model-two');

    const clearRes = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...updateBody, summaryApiKey: '', clearKeys: ['modelApiKey'] }),
    });
    assert.equal(clearRes.status, 200);
    const clearedFile = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal('modelApiKey' in clearedFile, false);
    assert.equal(JSON.stringify(await clearRes.json()).includes('sk-secret-model-key'), false);

    const beforeInvalid = await fs.readFile(settingsPath, 'utf8');
    const invalidProvider = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...updateBody, provider: 'invalid' }),
    });
    assert.equal(invalidProvider.status, 400);
    const invalidUrl = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...updateBody, modelBaseUrl: 'ftp://example.test' }),
    });
    assert.equal(invalidUrl.status, 400);
    const invalidJson = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{broken',
    });
    assert.equal(invalidJson.status, 400);
    const evilOrigin = await fetch(`${handle.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify(updateBody),
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(await fs.readFile(settingsPath, 'utf8'), beforeInvalid);
    const leftovers = (await fs.readdir(base)).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  } finally {
    await handle.close();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI 桥接服务：治理中心接口返回沙箱、策略拒绝与审计统计', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-gov-'));
  const root = path.join(base, 'workspace');
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');

  const provider: ModelProvider = {
    name: 'gov-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'user') {
        yield {
          type: 'tool_use',
          call: { callId: 'call-env', tool: 'read_file', input: { path: '.env' } },
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 2 } };
        return;
      }
      yield { type: 'text', delta: '无法读取敏感文件' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } };
    },
  };
  const handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    provider,
    indexDir: path.join(base, 'index'),
    checkpointDir: path.join(base, 'checkpoints'),
    settingsPath: path.join(base, 'settings.json'),
    sessionsDir: path.join(base, 'sessions'),
  });
  try {
    const task = await fetch(`${handle.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true, prompt: '读取 .env' }),
    });
    assert.equal(task.status, 200);
    const govRes = await fetch(`${handle.url}/api/governance`);
    assert.equal(govRes.status, 200);
    const gov = (await govRes.json()) as {
      sessionId: string;
      sandbox: { tier: string; tiers: Array<{ tier: string; available: boolean }>; warnings: string[] };
      policy: {
        toolCalls: number;
        risks: { allow: number; ask: number; deny: number; other: number };
        deniedActions: Array<{ callId: string; tool: string; reason: string }>;
      };
      usage: { turns: number; inputTokens: number; outputTokens: number; errors: number };
      audit: { recordCount: number; file: string; recent: Array<{ outcome: string; denied: number }> };
    };
    assert.match(gov.sessionId, /^ui-/);
    assert.equal(gov.sandbox.tier, 'A');
    assert.equal(gov.sandbox.tiers.length, 3);
    assert.ok(Array.isArray(gov.sandbox.warnings));
    assert.equal(gov.policy.toolCalls, 1);
    assert.ok(gov.policy.risks.deny >= 1);
    assert.ok(gov.policy.deniedActions.length >= 1);
    assert.equal(gov.policy.deniedActions[0]?.tool, 'read_file');
    assert.equal(gov.usage.turns, 1);
    assert.equal(gov.usage.inputTokens, 22);
    assert.equal(gov.usage.outputTokens, 6);
    assert.equal(gov.audit.recordCount, 1);
    assert.equal(gov.audit.recent[0]?.outcome, 'completed');
    assert.ok(gov.audit.recent[0]!.denied >= 1);
    assert.match(await fs.readFile(gov.audit.file, 'utf8'), /call-env/);
  } finally {
    await handle.close();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI 桥接服务：多会话历史新建、切换、重命名、删除与重启恢复', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ui-sessions-'));
  const root = path.join(base, 'workspace');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'src', 'auth.ts'),
    'export function verifyPassword(input: string): boolean {\n  return input.length > 0;\n}\n',
    'utf8',
  );

  let releaseGate: (() => void) | undefined;
  let released = false;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const release = (): void => {
    if (released) return;
    released = true;
    releaseGate?.();
  };
  const seenRequests: ModelRequest[] = [];
  const provider: ModelProvider = {
    name: 'sessions-test',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      seenRequests.push({ messages: req.messages.map((message) => ({ ...message })), tools: [] });
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'user' && last.content.includes('阻塞测试')) {
        await gate;
      }
      yield { type: 'text', delta: '测试完成' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };

  interface EventView {
    seq: number;
    sessionId?: string;
    type: string;
    data: Record<string, unknown>;
  }
  interface StateView {
    sessionId: string;
    sessionTitle?: string;
    busy: boolean;
    events: EventView[];
  }
  interface SessionView {
    id: string;
    title: string;
    titleSource?: string;
    createdAt: number;
    updatedAt: number;
    workspaceRoot: string;
  }
  interface SessionsListView {
    activeSessionId: string;
    sessions: SessionView[];
  }

  const sessionsDir = path.join(base, 'sessions');
  let handle = await startUiServer({
    workspaceRoot: root,
    port: 0,
    auth: false,
    provider,
    indexDir: path.join(base, 'index'),
    checkpointDir: path.join(base, 'checkpoints'),
    settingsPath: path.join(base, 'settings.json'),
    sessionsDir,
  });
  let pendingTask: Promise<Response> | undefined;
  try {
    const getState = async (): Promise<StateView> => {
      const res = await fetch(`${handle.url}/api/state`);
      assert.equal(res.status, 200);
      return (await res.json()) as StateView;
    };
    const getSessions = async (): Promise<SessionsListView> => {
      const res = await fetch(`${handle.url}/api/sessions`);
      assert.equal(res.status, 200);
      return (await res.json()) as SessionsListView;
    };
    const postJson = async <T>(
      pathName: string,
      body: unknown,
    ): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${handle.url}${pathName}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
    };

    const initial = await getState();
    assert.match(initial.sessionId, /^ui-/);
    assert.equal(initial.sessionTitle, '新会话');
    const firstId = initial.sessionId;
    const list0 = await getSessions();
    assert.equal(list0.activeSessionId, firstId);
    assert.deepEqual(
      list0.sessions.map((s) => s.id),
      [firstId],
    );

    const prompt1 = '分析 @src/auth.ts 的 verifyPassword';
    const task1 = await postJson<{ outcome: string }>('/api/task', { prompt: prompt1, wait: true });
    assert.equal(task1.status, 200);
    assert.equal(task1.body.outcome, 'completed');
    const stateAfterTask1 = await getState();
    assert.equal(stateAfterTask1.sessionTitle, prompt1);
    const history1 = stateAfterTask1.events;
    assert.ok(history1.length >= 3);
    assert.equal(history1[0]?.type, 'user.message');
    assert.equal(history1[0]?.data.text, prompt1);
    assert.ok(history1.every((ev) => ev.sessionId === firstId));
    assert.ok(history1.some((ev) => ev.type === 'turn.finished'));
    const list1 = await getSessions();
    const firstSummary = list1.sessions.find((s) => s.id === firstId);
    assert.equal(firstSummary?.title, prompt1);
    assert.equal(firstSummary?.titleSource, 'auto');

    const created = await postJson<{
      ok: boolean;
      session: SessionView;
      state: StateView;
    }>('/api/sessions', {});
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.notEqual(created.body.state.sessionId, firstId);
    assert.equal(created.body.state.sessionTitle, '新会话');
    assert.deepEqual(created.body.state.events, []);
    const secondId = created.body.state.sessionId;
    const list2 = await getSessions();
    assert.equal(list2.activeSessionId, secondId);
    assert.equal(list2.sessions.length, 2);

    const prompt2 = '总结 @src/auth.ts 的 login';
    const task2 = await postJson<{ outcome: string }>('/api/task', { prompt: prompt2, wait: true });
    assert.equal(task2.status, 200);
    const state2 = await getState();
    assert.equal(state2.sessionTitle, prompt2);
    assert.equal(state2.events[0]?.data.text, prompt2);
    assert.ok(state2.events.every((ev) => ev.sessionId === secondId));

    const switched = await postJson<{ ok: boolean; state: StateView }>('/api/sessions/switch', {
      id: firstId,
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.state.sessionId, firstId);
    assert.equal(switched.body.state.sessionTitle, prompt1);
    assert.equal(switched.body.state.events.length, history1.length);
    assert.equal(switched.body.state.events[0]?.data.text, prompt1);
    assert.ok(switched.body.state.events.every((ev) => ev.sessionId === firstId));
    assert.ok(!switched.body.state.events.some((ev) => ev.data.text === prompt2));

    const sameSwitch = await postJson<{ ok: boolean; state: StateView }>('/api/sessions/switch', {
      id: firstId,
    });
    assert.equal(sameSwitch.status, 200);
    assert.equal(sameSwitch.body.state.sessionId, firstId);

    const renamed = await postJson<{ ok: boolean; session: SessionView }>('/api/sessions/rename', {
      id: firstId,
      title: '密码校验分析',
    });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.session.title, '密码校验分析');
    assert.equal((await getSessions()).sessions.find((s) => s.id === firstId)?.title, '密码校验分析');
    assert.equal(
      (await postJson('/api/sessions/rename', { id: firstId, title: '   ' })).status,
      400,
    );
    assert.equal(
      (await postJson('/api/sessions/rename', { id: firstId, title: 'a'.repeat(81) })).status,
      400,
    );
    assert.equal(
      (await postJson('/api/sessions/rename', { id: '../evil', title: 'x' })).status,
      400,
    );

    // 任务并发：运行中可新建/切换会话，其他会话可并行执行任务；同会话重复提交拒绝。
    pendingTask = fetch(`${handle.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wait: true, prompt: '阻塞测试' }),
    });
    let busySeen = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await getState()).busy) {
        busySeen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(busySeen, true);
    assert.equal((await postJson('/api/task', { prompt: '同会话重复' })).status, 409);

    const concurrentCreated = await postJson<{ ok: boolean; state: StateView }>('/api/sessions', {});
    assert.equal(concurrentCreated.status, 200);
    const thirdId = concurrentCreated.body.state.sessionId;
    assert.notEqual(thirdId, firstId);

    const switchedWhileBusy = await postJson<{ ok: boolean; state: StateView }>('/api/sessions/switch', {
      id: secondId,
    });
    assert.equal(switchedWhileBusy.status, 200);
    assert.equal(switchedWhileBusy.body.state.sessionId, secondId);
    assert.equal(switchedWhileBusy.body.state.busy, false);
    const concurrentTask = await postJson<{ outcome: string }>('/api/task', { prompt: '并发会话任务', wait: true });
    assert.equal(concurrentTask.status, 200);
    assert.equal(concurrentTask.body.outcome, 'completed');

    const deletedThird = await postJson<{ ok: boolean }>('/api/sessions/delete', { id: thirdId });
    assert.equal(deletedThird.status, 200);

    const switchedBack = await postJson<{ ok: boolean; state: StateView }>('/api/sessions/switch', {
      id: firstId,
    });
    assert.equal(switchedBack.status, 200);
    assert.equal(switchedBack.body.state.busy, true);

    release();
    const blockedRes = await pendingTask;
    pendingTask = undefined;
    assert.equal(blockedRes.status, 200);
    await blockedRes.json();
    const afterBlocked = await getState();
    assert.equal(afterBlocked.sessionTitle, '密码校验分析');
    assert.ok(afterBlocked.events.some((ev) => ev.type === 'user.message' && ev.data.text === '阻塞测试'));
    // 切回历史会话后继续对话时，模型请求中应包含重建的既有上下文。
    const blockedRequest = seenRequests
      .filter((req) => req.messages.at(-1)?.role === 'user' && req.messages.at(-1)?.content === '阻塞测试')
      .at(-1);
    assert.ok(blockedRequest);
    assert.ok(blockedRequest.messages.some((m) => m.role === 'user' && m.content === prompt1));
    assert.ok(
      blockedRequest.messages.some((m) => m.role === 'assistant' && m.content.includes('测试完成')),
    );
    assert.equal(blockedRequest.messages.at(-1)?.content, '阻塞测试');

    assert.equal((await postJson('/api/sessions/delete', { id: firstId })).status, 409);
    const deleted = await postJson<{ ok: boolean; sessions: SessionView[] }>('/api/sessions/delete', {
      id: secondId,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(
      deleted.body.sessions.map((s) => s.id),
      [firstId],
    );
    assert.equal(
      await fs.access(path.join(sessionsDir, `${secondId}.json`)).then(() => true, () => false),
      false,
    );
    assert.equal(
      await fs.access(path.join(sessionsDir, `${secondId}.jsonl`)).then(() => true, () => false),
      false,
    );
    assert.equal((await postJson('/api/sessions/switch', { id: 'ui-missing' })).status, 404);
    assert.equal((await postJson('/api/sessions/switch', { id: '../evil' })).status, 400);
    assert.equal((await postJson('/api/sessions/delete', { id: '../evil' })).status, 400);

    // 重启后自动恢复最近活跃会话及其历史事件。
    await handle.close();
    handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
    auth: false,
      provider,
      indexDir: path.join(base, 'index'),
      checkpointDir: path.join(base, 'checkpoints'),
      settingsPath: path.join(base, 'settings.json'),
      sessionsDir,
    });
    const resumed = await getState();
    assert.equal(resumed.sessionId, firstId);
    assert.equal(resumed.sessionTitle, '密码校验分析');
    assert.ok(resumed.events.some((ev) => ev.type === 'user.message' && ev.data.text === prompt1));
    assert.ok(resumed.events.some((ev) => ev.type === 'user.message' && ev.data.text === '阻塞测试'));
    assert.equal((await getSessions()).sessions.length, 1);

    const governanceRes = await fetch(`${handle.url}/api/governance`);
    assert.equal(governanceRes.status, 200);
    const governance = (await governanceRes.json()) as {
      sessionId: string;
      sandbox: { tier: string; tiers: unknown[] };
      usage: { turns: number; inputTokens: number };
      audit: { file: string | null; recordCount: number; recent: unknown[] };
    };
    assert.equal(governance.sessionId, firstId);
    assert.equal(governance.sandbox.tier, 'A');
    assert.equal(governance.sandbox.tiers.length, 3);
    assert.ok(governance.usage.turns >= 2);
    assert.ok(governance.usage.inputTokens > 0);
    assert.ok(governance.audit.recordCount >= 2);
    assert.ok(governance.audit.recent.length >= 1);
    assert.ok(governance.audit.file && governance.audit.file.endsWith(`${firstId}.jsonl`));

    const seenBeforeRestartTask = seenRequests.length;
    const taskAfterRestart = await postJson<{ outcome: string }>('/api/task', {
      wait: true,
      prompt: '重启后继续',
    });
    assert.equal(taskAfterRestart.status, 200);
    assert.equal(taskAfterRestart.body.outcome, 'completed');
    assert.ok(seenRequests.length > seenBeforeRestartTask);
    const restartRequest = seenRequests.at(-1);
    assert.ok(restartRequest);
    assert.ok(restartRequest.messages.some((m) => m.role === 'user' && m.content === prompt1));
    assert.ok(restartRequest.messages.some((m) => m.role === 'user' && m.content === '阻塞测试'));
    assert.equal(restartRequest.messages.at(-1)?.content, '重启后继续');
  } finally {
    release();
    if (pendingTask) await pendingTask.catch(() => undefined);
    await handle.close();
    await fs.rm(base, { recursive: true, force: true });
  }
});
