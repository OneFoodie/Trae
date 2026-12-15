import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveSettings,
  SettingsValidationError,
  toPublicSettings,
  type PersistedSettings,
} from '../server/domain/settings.ts';
import {
  FileSettingsRepository,
  loadSettingsFile,
} from '../server/infrastructure/settings-file-store.ts';
import { SettingsService } from '../server/application/settings-service.ts';

const saveSettings = (file: string, raw: unknown, env: NodeJS.ProcessEnv = process.env) =>
  new SettingsService(new FileSettingsRepository(file), env).save(raw);

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-settings-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

test('resolveSettings：旧 DeepSeek 模型名自动迁移到官网当前模型', () => {
  const migrated = resolveSettings(
    {
      provider: 'openai',
      modelVendor: 'deepseek',
      modelBaseUrl: 'https://api.deepseek.com/v1',
      modelName: 'deepseek-chat',
      summaryBaseUrl: 'https://api.deepseek.com/v1',
      summaryModel: 'deepseek-chat',
      summaryApiKey: 'k',
      rerankModel: 'deepseek-reasoner',
    },
    {},
  );
  assert.equal(migrated.modelName, 'deepseek-flash');
  assert.equal(migrated.summaryModel, 'deepseek-flash');
  assert.equal(migrated.rerankModel, 'deepseek-v4-pro');
});

test('resolveSettings：默认值、环境变量与设置文件优先级', () => {
  const defaults = resolveSettings({}, {});
  assert.equal(defaults.provider, 'openai');
  assert.equal(defaults.modelVendor, 'deepseek');
  assert.equal(defaults.modelBaseUrl, 'https://api.deepseek.com/v1');
  assert.equal(defaults.modelName, 'deepseek-flash');
  assert.equal(defaults.summaryModel, 'deepseek-flash');
  assert.equal(defaults.rerankModel, 'deepseek-flash');
  assert.equal(defaults.embeddingBaseUrl, '');
  assert.equal(defaults.embeddingModel, 'text-embedding-3-small');
  assert.deepEqual(defaults.keyStatuses, {
    modelApiKey: { configured: false, source: null },
    summaryApiKey: { configured: false, source: null },
    embeddingApiKey: { configured: false, source: null },
  });

  const fromEnv = resolveSettings(
    {},
    {
      LOOM_PROVIDER: 'openai',
      LOOM_MODEL_API_KEY: 'env-model-key',
      DEEPSEEK_API_KEY: 'env-summary-key',
      LOOM_RERANK_MODEL: 'env-rerank',
      LOOM_EMBEDDING_BASE_URL: 'https://embed.example.test/v1',
      LOOM_TERMINAL_SHELL: '/bin/zsh',
    },
  );
  assert.equal(fromEnv.provider, 'openai');
  assert.equal(fromEnv.modelApiKey, 'env-model-key');
  assert.equal(fromEnv.summaryApiKey, 'env-summary-key');
  assert.equal(fromEnv.rerankModel, 'env-rerank');
  assert.equal(fromEnv.embeddingBaseUrl, 'https://embed.example.test/v1');
  // 嵌入 Key 未单独配置时复用摘要 Key。
  assert.equal(fromEnv.embeddingApiKey, 'env-summary-key');
  assert.deepEqual(fromEnv.keyStatuses.modelApiKey, { configured: true, source: 'env' });
  assert.deepEqual(fromEnv.keyStatuses.embeddingApiKey, { configured: true, source: 'fallback' });
  assert.equal(fromEnv.terminalShell, '/bin/zsh');

  const persisted: Partial<PersistedSettings> = {
    provider: 'mock',
    modelBaseUrl: 'https://file.example.test/v1',
    modelName: 'file-model',
    modelApiKey: 'file-model-key',
    summaryApiKey: 'file-summary-key',
    embeddingBaseUrl: '',
    terminalShell: '',
  };
  const fromFile = resolveSettings(persisted, {
    LOOM_PROVIDER: 'openai',
    LOOM_MODEL_BASE_URL: 'https://env.example.test/v1',
    LOOM_TERMINAL_SHELL: '/bin/bash',
  });
  // 设置文件显式值覆盖环境变量（包含显式空字符串关闭嵌入地址）。
  assert.equal(fromFile.provider, 'mock');
  assert.equal(fromFile.modelVendor, 'custom');
  assert.equal(fromFile.modelBaseUrl, 'https://file.example.test/v1');
  assert.equal(fromFile.modelName, 'file-model');
  assert.equal(fromFile.modelApiKey, 'file-model-key');
  assert.equal(fromFile.embeddingBaseUrl, '');
  assert.equal(fromFile.terminalShell, '');
  assert.deepEqual(fromFile.keyStatuses.modelApiKey, { configured: true, source: 'settings' });
  assert.deepEqual(fromFile.keyStatuses.embeddingApiKey, { configured: true, source: 'fallback' });

  const publicView = toPublicSettings(fromFile);
  const serialized = JSON.stringify(publicView);
  assert.equal(serialized.includes('file-model-key'), false);
  assert.equal(serialized.includes('file-summary-key'), false);
  assert.equal('modelApiKey' in publicView, false);
  assert.equal('summaryApiKey' in publicView, false);
  assert.equal('embeddingApiKey' in publicView, false);
});

test('访问权限模式：默认 manual、环境变量回退、校验保存与快捷切换', async () => {
  assert.equal(resolveSettings({}, {}).accessMode, 'manual');
  assert.equal(resolveSettings({}, { LOOM_ACCESS_MODE: 'full' }).accessMode, 'full');
  assert.equal(resolveSettings({ accessMode: 'auto' }, { LOOM_ACCESS_MODE: 'full' }).accessMode, 'auto');

  await withTempDir(async (root) => {
    const file = path.join(root, 'settings.json');
    const changes: string[] = [];
    const service = new SettingsService(new FileSettingsRepository(file), {}, (effective) => {
      changes.push(effective.accessMode);
    });
    const saved = await service.setAccessMode('full');
    assert.equal(saved.public.accessMode, 'full');
    assert.deepEqual(changes, ['full']);
    assert.equal((await service.getPublicSettings()).accessMode, 'full');
    await assert.rejects(() => service.setAccessMode('invalid'), /manual \/ auto \/ full/);

    const viaSave = await saveSettings(file, validBody({ accessMode: 'auto' }), {});
    assert.equal(viaSave.public.accessMode, 'auto');
    await assert.rejects(
      () => saveSettings(file, validBody({ accessMode: 'root' }), {}),
      SettingsValidationError,
    );
  });
});

test('saveSettings：mcpServers 校验、持久化与非法配置拒绝', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'settings.json');
    const saved = await saveSettings(
      file,
      validBody({
        mcpServers: [
          { name: 'local', command: 'node', args: ['server.js'] },
          { name: 'remote', transport: 'http', url: 'https://mcp.example.test/mcp', headers: { authorization: 'Bearer x' } },
        ],
      }),
      {},
    );
    assert.equal(saved.public.mcpServers.length, 2);
    assert.equal(saved.public.mcpServers[0]?.transport, 'stdio');
    assert.equal(saved.public.mcpServers[1]?.transport, 'http');
    const loaded = await loadSettingsFile(file, () => undefined);
    assert.equal(loaded.mcpServers?.length, 2);

    const before = await fs.readFile(file, 'utf8');
    await assert.rejects(() => saveSettings(file, validBody({ mcpServers: 'not-array' }), {}), /数组/);
    await assert.rejects(
      () => saveSettings(file, validBody({ mcpServers: [{ name: 'no-command' }] }), {}),
      /缺少 command/,
    );
    await assert.rejects(
      () =>
        saveSettings(
          file,
          validBody({ mcpServers: [{ name: 'bad-url', transport: 'http', url: 'ftp://x.test' }] }),
          {},
        ),
      /http\(s\)/,
    );
    assert.equal(await fs.readFile(file, 'utf8'), before);
  });
});

test('saveSettings：智能体列表校验、默认智能体校验与持久化', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'settings.json');
    const agents = [
      { id: 'development', name: '开发', description: '默认', instruction: '' },
      { id: 'mine', name: '我的智能体', description: '', instruction: '只做代码审查' },
    ];
    const saved = await saveSettings(file, validBody({ agents, defaultAgent: 'mine' }), {});
    assert.equal(saved.public.agents.length, 2);
    assert.equal(saved.public.defaultAgent, 'mine');
    const loaded = await loadSettingsFile(file, () => undefined);
    assert.equal(loaded.agents?.length, 2);
    assert.equal(loaded.defaultAgent, 'mine');

    await assert.rejects(() => saveSettings(file, validBody({ agents: [] }), {}), /数量/);
    await assert.rejects(
      () => saveSettings(file, validBody({ agents: [{ id: 'bad id', name: 'x' }] }), {}),
      /id/,
    );
    await assert.rejects(
      () => saveSettings(file, validBody({ agents, defaultAgent: 'missing' }), {}),
      /defaultAgent/,
    );

    // 未提供 agents 时保留既有配置。
    const kept = await saveSettings(file, validBody({ terminalShell: '' }), {});
    assert.equal(kept.public.agents.length, 2);
    assert.equal(kept.public.defaultAgent, 'mine');
  });
});

test('loadSettingsFile：缺失或损坏文件容错，忽略非法字段', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'settings.json');
    assert.deepEqual(await loadSettingsFile(file, () => undefined), {});

    await fs.writeFile(file, '{not json', 'utf8');
    const errors: unknown[] = [];
    assert.deepEqual(
      await loadSettingsFile(file, (err) => errors.push(err)),
      {},
    );
    assert.equal(errors.length, 1);

    await fs.writeFile(
      file,
      JSON.stringify({
        provider: 'unknown',
        modelName: 'ok-model',
        modelApiKey: 'key-1',
        extra: 'ignored',
        terminalShell: 123,
      }),
      'utf8',
    );
    const loaded = await loadSettingsFile(file, () => undefined);
    assert.deepEqual(loaded, { modelName: 'ok-model', modelApiKey: 'key-1' });

    await fs.writeFile(
      file,
      JSON.stringify({ provider: 'openai', modelVendor: 'deepseek', modelBaseUrl: 'https://api.deepseek.com/v1' }),
      'utf8',
    );
    const withVendor = await loadSettingsFile(file, () => undefined);
    assert.equal(withVendor.modelVendor, 'deepseek');
  });
});

test('saveSettings：原子写入、密钥保留/替换/清除与校验失败不落盘', async () => {
  await withTempDir(async (root) => {
    const file = path.join(root, 'nested', 'settings.json');
    const saved1 = await saveSettings(
      file,
      validBody({ modelApiKey: 'secret-model-1', summaryApiKey: 'secret-summary-1' }),
      {},
    );
    assert.equal(saved1.public.provider, 'mock');
    assert.deepEqual(saved1.effective.keyStatuses.modelApiKey, { configured: true, source: 'settings' });
    assert.equal(JSON.stringify(saved1.public).includes('secret-model-1'), false);
    const firstFile = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    assert.equal(firstFile.modelApiKey, 'secret-model-1');
    assert.equal(firstFile.summaryApiKey, 'secret-summary-1');

    // 留空表示保持原密钥；非密钥字段全量覆盖；新密钥写入。
    const saved2 = await saveSettings(
      file,
      validBody({
        provider: 'openai',
        modelName: 'model-b',
        modelApiKey: '',
        summaryApiKey: 'secret-summary-2',
      }),
      {},
    );
    assert.equal(saved2.public.provider, 'openai');
    assert.equal(saved2.public.modelName, 'model-b');
    assert.deepEqual(saved2.public.keyStatuses.summaryApiKey, { configured: true, source: 'settings' });
    const secondFile = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    assert.equal(secondFile.modelApiKey, 'secret-model-1');
    assert.equal(secondFile.summaryApiKey, 'secret-summary-2');

    // clearKeys 清除已保存密钥后回落环境变量或未配置。
    const saved3 = await saveSettings(
      file,
      validBody({ clearKeys: ['modelApiKey'], summaryApiKey: '' }),
      { LOOM_MODEL_API_KEY: 'env-model-key' },
    );
    assert.deepEqual(saved3.public.keyStatuses.modelApiKey, { configured: true, source: 'env' });
    const thirdFile = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
    assert.equal('modelApiKey' in thirdFile, false);

    // 官方厂商默认模型与默认值：DeepSeek 作为默认厂商，使用官网当前模型名。
    const savedVendor = await saveSettings(
      file,
      validBody({
        provider: 'openai',
        modelVendor: 'deepseek',
        modelBaseUrl: 'https://api.deepseek.com/v1',
        modelName: 'deepseek-v4-pro',
        summaryModel: 'deepseek-flash',
        rerankModel: 'deepseek-flash',
      }),
      {},
    );
    assert.equal(savedVendor.public.modelVendor, 'deepseek');
    assert.equal(savedVendor.public.modelName, 'deepseek-v4-pro');

    const beforeInvalid = await fs.readFile(file, 'utf8');
    const invalidCases: Array<[Record<string, unknown>, RegExp]> = [
      [validBody({ provider: 'other' }), /provider/],
      [validBody({ modelVendor: 'not-a-vendor' }), /modelVendor/],
      [validBody({ modelBaseUrl: 'not-a-url' }), /http\(s\)/],
      [validBody({ summaryBaseUrl: 'ftp://example.test' }), /http\(s\)/],
      [validBody({ modelName: '' }), /modelName/],
      [validBody({ terminalShell: 'bad\nshell' }), /控制字符/],
      [validBody({ modelBaseUrl: `https://${'a'.repeat(600)}.test` }), /长度上限/],
      [validBody({ clearKeys: ['unknownKey'] }), /未知的密钥字段/],
      [validBody({ clearKeys: 'modelApiKey' }), /clearKeys/],
      [validBody({ modelApiKey: 123 }), /字符串/],
    ];
    for (const [body, pattern] of invalidCases) {
      await assert.rejects(
        () => saveSettings(file, body, {}),
        (err: unknown) => err instanceof SettingsValidationError && pattern.test(err.message),
      );
    }
    assert.equal(await fs.readFile(file, 'utf8'), beforeInvalid);
    const leftovers = (await fs.readdir(path.join(root, 'nested'))).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});
