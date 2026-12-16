import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSettings } from '../server/domain/settings.ts';
import { startUiServer } from '../server/server.ts';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-settings-hot-'));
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

test('F-09/F-16 设置热更新：Provider 重建、审批超时配置无需重启', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      indexDir: path.join(outer, '.index'),
      checkpointDir: path.join(outer, '.checkpoints'),
      settingsPath: path.join(outer, 'settings.json'),
      sessionsDir: path.join(outer, '.sessions'),
    });
    try {
      const stateBefore = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        provider: string;
        providerStatus: { degraded: boolean };
      };
      // 初始设置未配置模型 Key，回退演示 Provider 且标记降级。
      assert.equal(stateBefore.providerStatus.degraded, true);

      const saveRes = await fetch(`${handle.url}/api/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          settingsPayload({
            provider: 'mock',
            approvalTimeoutMs: 2500,
          }),
        ),
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as { settings: { approvalTimeoutMs: number } };
      assert.equal(saved.settings.approvalTimeoutMs, 2500);

      // 无需重启：模型 Provider 已按新设置重建，状态恢复健康。
      const stateAfter = (await (await fetch(`${handle.url}/api/state`)).json()) as {
        provider: string;
        providerStatus: { degraded: boolean };
      };
      assert.equal(stateAfter.provider, 'mock');
      assert.equal(stateAfter.providerStatus.degraded, false);

      const publicSettings = (await (await fetch(`${handle.url}/api/settings`)).json()) as {
        approvalTimeoutMs: number;
      };
      assert.equal(publicSettings.approvalTimeoutMs, 2500);
    } finally {
      await handle.close();
    }
  });
});

test('F-10 MCP 健康检查：保存配置后自动连接探活，失败原因与工具数可见', async () => {
  await withTempDir(async (outer) => {
    const root = path.join(outer, 'proj');
    await fs.mkdir(root, { recursive: true });
    const mcpScript = path.join(outer, 'mcp-stub.mjs');
    await fs.writeFile(mcpScript, stubMcpScript(), 'utf8');
    const handle = await startUiServer({
      workspaceRoot: root,
      port: 0,
      auth: false,
      workspaceHistoryPath: path.join(outer, '.workspaces.json'),
      provider: {
        name: 'stub',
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
    const post = async (url: string, body: unknown) => {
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
          mcpServers: [{ name: 'demo', transport: 'stdio', command: process.execPath, args: [mcpScript] }],
        }),
      );
      assert.equal(saved.status, 200);

      // 保存后主动探活，MCP 状态应变为已连接且暴露工具数。
      let servers: Array<{ name: string; connected?: boolean; tools?: number; state?: string; error?: string }> = [];
      for (let attempt = 0; attempt < 30; attempt++) {
        const listRes = await fetch(`${handle.url}/api/blocks/mcp`);
        const data = (await listRes.json()) as { servers: typeof servers };
        servers = data.servers;
        if (servers.some((server) => server.name === 'demo' && server.connected)) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const connected = servers.find((server) => server.name === 'demo');
      assert.equal(connected?.connected, true);
      assert.equal(connected?.tools, 1);
      assert.equal(connected?.state, 'connected');

      const probeRes = await fetch(`${handle.url}/api/mcp/probe`, { method: 'POST' });
      assert.equal(probeRes.status, 200);
      const probeData = (await probeRes.json()) as { servers: typeof servers };
      assert.equal(probeData.servers[0]?.connected, true);
      assert.equal(probeData.servers[0]?.tools, 1);

      // 配置为不存在的命令：探活返回失败状态与错误原因，不影响其他设置。
      const broken = await post(
        '/api/settings',
        settingsPayload({
          mcpServers: [
            { name: 'broken', transport: 'stdio', command: path.join(outer, 'missing-mcp-binary'), args: [] },
          ],
        }),
      );
      assert.equal(broken.status, 200);
      const brokenProbe = await fetch(`${handle.url}/api/mcp/probe`, { method: 'POST' });
      const brokenData = (await brokenProbe.json()) as {
        servers: Array<{ name: string; connected?: boolean; state?: string; error?: string }>;
      };
      const failed = brokenData.servers.find((server) => server.name === 'broken');
      assert.equal(failed?.connected, false);
      assert.equal(failed?.state, 'failed');
      assert.ok(failed?.error && failed.error.length > 0);
    } finally {
      await handle.close();
    }
  });
});

test('F-16 审批超时配置：默认 120000 毫秒且接受 >=1000 的持久化值', () => {
  const defaults = resolveSettings({}, {});
  assert.equal(defaults.approvalTimeoutMs, 120_000);
  const configured = resolveSettings({ approvalTimeoutMs: 5000 }, {});
  assert.equal(configured.approvalTimeoutMs, 5000);
  const tooSmall = resolveSettings({ approvalTimeoutMs: 100 }, {});
  assert.equal(tooSmall.approvalTimeoutMs, 120_000);
});
