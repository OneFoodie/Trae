import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadEnvFile } from '../src/env.ts';

test('loadEnvFile 解析配置且不覆盖已有环境变量', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-env-'));
  try {
    const file = path.join(dir, '.env');
    await fs.writeFile(
      file,
      '# comment\nLOOM_TEST_A=from-file\nLOOM_TEST_B="quoted value"\nLOOM_TEST_EXISTING=file\n',
      'utf8',
    );
    process.env.LOOM_TEST_EXISTING = 'already-set';
    delete process.env.LOOM_TEST_A;
    delete process.env.LOOM_TEST_B;
    loadEnvFile(file);
    assert.equal(process.env.LOOM_TEST_A, 'from-file');
    assert.equal(process.env.LOOM_TEST_B, 'quoted value');
    assert.equal(process.env.LOOM_TEST_EXISTING, 'already-set');
  } finally {
    delete process.env.LOOM_TEST_A;
    delete process.env.LOOM_TEST_B;
    delete process.env.LOOM_TEST_EXISTING;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
