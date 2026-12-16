import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProvider, ModelRequest, ModelStreamEvent } from '@loom/protocol';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-input-ai-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

interface CapturedRequest {
  modelNames: string[];
  tools: string[];
}

function recordingProvider(
  captured: CapturedRequest[],
  usage = { inputTokens: 4, outputTokens: 2 },
): ModelProvider {
  return {
    name: 'feature-test-provider',
    async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
      captured.push({
        modelNames: req.messages.map((message) => message.role),
        tools: req.tools.map((tool) => tool.name),
      });
      yield { type: 'text', delta: '完成' };
      yield { type: 'done', stopReason: 'end_turn', usage };
    },
  };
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

function stubMcpScript(): string {
  return [
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    '  buf += chunk;',
    '  let idx;',
    "  while ((idx = buf.indexOf('\\n')) >= 0) {",
    '    const line = buf.slice(0, idx).trim();',
    '    buf = buf.slice(idx + 1);',
    '    if (!line) continue;',
    '    let msg;',
    '    try { msg = JSON.parse(line); } catch { continue; }',
    '    if (msg.id === undefined) continue;',
    "    if (msg.method === 'initialize') {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n');",
    "    } else if (msg.method === 'tools/list') {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');",
    '    } else {',
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
    '    }',
    '  }',
    '});',
  ].join('\n');
}

test('web_search 默认开启；MCP 与 Web 搜索配置保存后下一条消息生效（无需重启）', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const mcpScript = path.join(outer, 'mcp-stub.mjs');
    await fs.writeFile(mcpScript, stubMcpScript(), 'utf8');
    const captured: CapturedRequest[] = [];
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
    ): Promise<{ status: number; data: Record<string, unknown> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    try {
      // 默认开启 web_search：工具进入常驻工具表。
      const first = await post('/api/task', { prompt: '第一轮', wait: true });
      assert.equal(first.status, 200);
      assert.equal(first.data.outcome, 'completed');
      assert.ok(captured[0]?.tools.includes('web_search'));

      // 保存设置：关闭 web_search、配置搜索端点/白名单、价格、配额与 MCP 服务器。
      const saved = await post(
        '/api/settings',
        settingsPayload({
          webSearchEnabled: false,
          webSearchEndpoint: 'https://search.example.test/q?q={query}&n={limit}',
          fetchAllowlist: 'search.example.test',
          modelInputPricePerMillion: 2.5,
          modelOutputPricePerMillion: 7.5,
          quotaMaxTokens: 0,
          quotaMaxToolCalls: 0,
          quotaMaxDurationMs: 0,
          mcpServers: [
            { name: 'demo', transport: 'stdio', command: process.execPath, args: [mcpScript] },
          ],
        }),
      );
      assert.equal(saved.status, 200);
      const savedSettings = saved.data.settings as Record<string, unknown>;
      assert.equal(savedSettings.webSearchEnabled, false);
      assert.equal(savedSettings.webSearchEndpoint, 'https://search.example.test/q?q={query}&n={limit}');
      assert.equal(savedSettings.fetchAllowlist, 'search.example.test');
      assert.equal(savedSettings.modelInputPricePerMillion, 2.5);
      assert.equal(savedSettings.modelOutputPricePerMillion, 7.5);

      const publicRes = await fetch(`${handle.url}/api/settings`);
      const publicSettings = (await publicRes.json()) as Record<string, unknown>;
      assert.equal(publicSettings.webSearchEnabled, false);
      assert.equal(publicSettings.modelInputPricePerMillion, 2.5);

      // 下一条消息：web_search 已禁用，MCP 新配置已生效并可连接。
      const second = await post('/api/task', { prompt: '请使用 [mcp:demo] 的能力', wait: true });
      assert.equal(second.status, 200);
      assert.equal(second.data.outcome, 'completed');
      assert.ok(captured[1] && !captured[1].tools.includes('web_search'));
      const stateRes = await fetch(`${handle.url}/api/state`);
      const state = (await stateRes.json()) as {
        events: Array<{ type: string; data: Record<string, unknown> }>;
      };
      const mcpEvent = state.events
        .filter((event) => event.type === 'mcp.selected')
        .at(-1);
      assert.equal(mcpEvent?.data.name, 'demo');
      assert.equal(mcpEvent?.data.ok, true);
      assert.equal(mcpEvent?.data.tools, 1);
      const mcpRes = await fetch(`${handle.url}/api/blocks/mcp`);
      const mcpData = (await mcpRes.json()) as {
        servers: Array<{ name: string; connected?: boolean; tools?: number }>;
      };
      assert.equal(mcpData.servers.length, 1);
      assert.equal(mcpData.servers[0]?.connected, true);
      assert.equal(mcpData.servers[0]?.tools, 1);

      // 再次保存：重新开启 web_search 并移除 MCP，下一条消息恢复常驻并清理服务器列表。
      const savedAgain = await post(
        '/api/settings',
        settingsPayload({ webSearchEnabled: true, mcpServers: [] }),
      );
      assert.equal(savedAgain.status, 200);
      const third = await post('/api/task', { prompt: '第三轮', wait: true });
      assert.equal(third.status, 200);
      assert.ok(captured[2]?.tools.includes('web_search'));
      const mcpAfter = (await (await fetch(`${handle.url}/api/blocks/mcp`)).json()) as {
        servers: unknown[];
      };
      assert.equal(mcpAfter.servers.length, 0);
    } finally {
      await handle.close();
    }
  });
});

test('图片附件：上传/读取、消息块记录，模型支持视觉时随消息发送图片', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const captured: ModelRequest[] = [];
    const visionProvider: ModelProvider = {
      name: 'vision-test',
      capabilities: {
        nativeTools: true,
        parallelTools: true,
        promptCache: false,
        longContext: true,
        vision: true,
        thinking: false,
        streaming: true,
        jsonMode: true,
        maxContextTokens: 128_000,
      },
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        captured.push(req);
        yield { type: 'text', delta: '看到了' };
        yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 1 } };
      },
    };
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: visionProvider,
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (
      url: string,
      body: unknown,
    ): Promise<{ status: number; data: Record<string, unknown> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    try {
      const state0 = (await (await fetch(`${handle.url}/api/state`)).json()) as { vision?: boolean };
      assert.equal(state0.vision, true);

      const badUpload = await post('/api/attachments', {
        dataUrl: 'data:application/octet-stream;base64,aGVsbG8=',
      });
      assert.equal(badUpload.status, 400);
      const badFormat = await post('/api/attachments', { dataUrl: 'not-a-data-url' });
      assert.equal(badFormat.status, 400);

      const upload = await post('/api/attachments', {
        dataUrl: `data:image/png;base64,${pngBase64}`,
        name: 'shot.png',
      });
      assert.equal(upload.status, 200);
      const attachment = upload.data.attachment as { id: string; mimeType: string; bytes: number; name?: string };
      assert.match(attachment.id, /^att-/);
      assert.equal(attachment.mimeType, 'image/png');
      assert.equal(attachment.name, 'shot.png');
      assert.ok(attachment.bytes > 0);

      const fetched = await fetch(`${handle.url}/api/attachments/${attachment.id}`);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.headers.get('content-type'), 'image/png');
      const bytes = Buffer.from(await fetched.arrayBuffer());
      assert.deepEqual(bytes, Buffer.from(pngBase64, 'base64'));
      assert.equal((await fetch(`${handle.url}/api/attachments/att-missing-0000`)).status, 404);

      const task = await post('/api/task', {
        wait: true,
        prompt: '看这张截图',
        segments: [
          { type: 'text', text: '看这张截图 ' },
          { type: 'block', kind: 'image', value: attachment.id, label: 'shot.png' },
        ],
      });
      assert.equal(task.status, 200);
      assert.equal(task.data.outcome, 'completed');
      assert.equal(captured.length, 1);
      const lastUser = captured[0]!.messages.filter((message) => message.role === 'user').at(-1);
      assert.ok(lastUser);
      assert.match(lastUser.content, /图片附件/);
      assert.equal(lastUser.images?.length, 1);
      assert.equal(lastUser.images?.[0]?.mimeType, 'image/png');
      assert.equal(lastUser.images?.[0]?.dataBase64, pngBase64);

      const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, unknown> }>;
      };
      const userEvent = state.events.find((event) => event.type === 'user.message');
      assert.deepEqual(userEvent?.data.blocks, [
        { kind: 'image', value: attachment.id, label: 'shot.png' },
      ]);
    } finally {
      await handle.close();
    }
  });
});

test('图片附件：模型不支持视觉时不以多模态发送，降级为文字说明', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      name: 'text-only',
      capabilities: {
        nativeTools: true,
        parallelTools: true,
        promptCache: false,
        longContext: true,
        vision: false,
        thinking: false,
        streaming: true,
        jsonMode: true,
        maxContextTokens: 128_000,
      },
      async *infer(req: ModelRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(req);
        yield { type: 'text', delta: '无法查看图片' };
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
    try {
      const uploadRes = await fetch(`${handle.url}/api/attachments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dataUrl: `data:image/png;base64,${pngBase64}`, name: 'no-vision.png' }),
      });
      assert.equal(uploadRes.status, 200);
      const uploaded = (await uploadRes.json()) as { attachment: { id: string } };
      const state0 = (await (await fetch(`${handle.url}/api/state`)).json()) as { vision?: boolean };
      assert.equal(state0.vision, false);
      const taskRes = await fetch(`${handle.url}/api/task`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          wait: true,
          prompt: '看这张图',
          segments: [
            { type: 'text', text: '看这张图 ' },
            { type: 'block', kind: 'image', value: uploaded.attachment.id, label: 'no-vision.png' },
          ],
        }),
      });
      assert.equal(taskRes.status, 200);
      assert.equal(requests.length, 1);
      const lastUser = requests[0]!.messages.filter((message) => message.role === 'user').at(-1);
      assert.ok(lastUser);
      assert.equal(lastUser.images, undefined);
      assert.match(lastUser.content, /当前模型不支持图像输入/);
      assert.match(lastUser.content, /no-vision\.png/);
    } finally {
      await handle.close();
    }
  });
});

test('Token 配额超限终止任务；设置数值与端点校验拒绝非法值', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const captured: CapturedRequest[] = [];
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: recordingProvider(captured, { inputTokens: 4, outputTokens: 2 }),
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    const post = async (
      url: string,
      body: unknown,
    ): Promise<{ status: number; data: Record<string, unknown> }> => {
      const res = await fetch(`${handle.url}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    try {
      const saved = await post(
        '/api/settings',
        settingsPayload({
          quotaMaxTokens: 5,
          modelInputPricePerMillion: 1,
          modelOutputPricePerMillion: 2,
        }),
      );
      assert.equal(saved.status, 200);
      const task = await post('/api/task', { prompt: '触发配额', wait: true });
      assert.equal(task.status, 200);
      assert.equal(task.data.outcome, 'error');
      const state = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        events: Array<{ type: string; data: Record<string, unknown> }>;
      };
      const quotaError = state.events.find(
        (event) => event.type === 'error' && event.data.code === 'QUOTA_EXCEEDED',
      );
      assert.ok(quotaError);
      assert.match(String(quotaError?.data.message ?? ''), /token 配额/);
      const finished = state.events.find((event) => event.type === 'turn.finished');
      assert.deepEqual(finished?.data.usage, { inputTokens: 4, outputTokens: 2 });

      assert.equal(
        (await post('/api/settings', settingsPayload({ modelInputPricePerMillion: -1 }))).status,
        400,
      );
      assert.equal(
        (await post('/api/settings', settingsPayload({ quotaMaxTokens: 'many' }))).status,
        400,
      );
      assert.equal(
        (await post('/api/settings', settingsPayload({ webSearchEnabled: 'yes' }))).status,
        400,
      );
      assert.equal(
        (await post('/api/settings', settingsPayload({ webSearchEndpoint: 'ftp://search.test?q={query}' })))
          .status,
        400,
      );
    } finally {
      await handle.close();
    }
  });
});
