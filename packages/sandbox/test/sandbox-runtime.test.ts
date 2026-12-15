import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AProcessSandbox,
  ContainerSandbox,
  RemoteVmSandbox,
  SandboxUnavailableError,
  WorkspaceBoundaryError,
  WorkspaceFS,
  buildCapabilityReport,
  createSandbox,
  type CapabilityReport,
  type ExecOptions,
  type ExecResult,
} from '../src/index.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-sbx-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function fakeReport(bAvailable: boolean, cAvailable: boolean): CapabilityReport {
  return buildCapabilityReport({
    platform: 'linux',
    hasLandlock: true,
    hasSeatbelt: false,
    hasAppContainer: false,
    hasContainerRuntime: bAvailable,
    hasVirtualization: cAvailable,
    hasCloudHypervisor: cAvailable,
  });
}

test('createSandbox 按档位选择，B/C 前置不满足时显式抛错不静默降级', async () => {
  await withTempDir(async (root) => {
    const a = createSandbox(root, { tier: 'A' });
    assert.ok(a instanceof AProcessSandbox);
    assert.equal(a.tier, 'A');

    assert.throws(
      () => createSandbox(root, { tier: 'B', capability: fakeReport(false, false) }),
      (err: unknown) => err instanceof SandboxUnavailableError && err.tier === 'B' && /容器运行时/.test(err.message),
    );
    assert.throws(
      () => createSandbox(root, { tier: 'C', capability: fakeReport(true, false) }),
      (err: unknown) => err instanceof SandboxUnavailableError && err.tier === 'C' && /虚拟化/.test(err.message),
    );
    assert.throws(
      () => createSandbox(root, { tier: 'C', capability: fakeReport(true, true) }),
      (err: unknown) => err instanceof SandboxUnavailableError && err.tier === 'C' && /未配置本地 Cloud Hypervisor/.test(err.message),
    );
  });
});

test('ContainerSandbox 生成隔离参数（无网络/去能力/只读根/资源配额/仅挂载工作区）', async () => {
  await withTempDir(async (root) => {
    const calls: Array<{ argv: string[]; opts: ExecOptions }> = [];
    const runner = async (argv: string[], opts: ExecOptions): Promise<ExecResult> => {
      calls.push({ argv, opts });
      return {
        ok: true,
        exitCode: 0,
        signal: null,
        stdout: 'container-ok',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
        durationMs: 1,
      };
    };
    const report = fakeReport(true, false);
    const sandbox = createSandbox(root, {
      tier: 'B',
      capability: report,
      containerImage: 'node:22-alpine',
      containerRunner: runner,
    });
    assert.ok(sandbox instanceof ContainerSandbox);
    const res = await sandbox.exec('echo hi', { timeoutMs: 1234, maxOutputBytes: 999, env: { A: '1' } });
    assert.equal(res.stdout, 'container-ok');
    assert.equal(calls.length, 1);
    const { argv, opts } = calls[0]!;
    assert.equal(argv[0], 'docker');
    assert.equal(argv[1], 'run');
    for (const flag of ['--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--pids-limit', '--memory']) {
      assert.ok(argv.includes(flag), `缺少隔离参数 ${flag}`);
    }
    assert.ok(argv.includes(`type=bind,source=${sandbox.workspace.root},target=/workspace`));
    assert.ok(argv.includes('node:22-alpine'));
    assert.deepEqual(argv.slice(-3), ['sh', '-lc', 'echo hi']);
    assert.equal(opts.timeoutMs, 1234);
    assert.equal(opts.maxOutputBytes, 999);
    assert.equal(opts.env?.A, '1');
  });
});

test('B 档 egressProxy：通过代理环境变量与 host-gateway 出口，非法地址拒绝', async () => {
  await withTempDir(async (root) => {
    const calls: string[][] = [];
    const sandbox = new ContainerSandbox(root, {
      egressProxy: 'http://proxy.internal:8080/',
      runner: async (argv) => {
        calls.push(argv);
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
          aborted: false,
          durationMs: 1,
        };
      },
    });
    await sandbox.exec('echo hi');
    const argv = calls[0]!;
    assert.deepEqual(argv.slice(argv.indexOf('--network'), argv.indexOf('--network') + 2), [
      '--network',
      'bridge',
    ]);
    assert.ok(argv.includes('HTTP_PROXY=http://proxy.internal:8080'));
    assert.ok(argv.includes('HTTPS_PROXY=http://proxy.internal:8080'));
    assert.ok(argv.includes('NO_PROXY=localhost,127.0.0.1'));
    assert.ok(argv.includes('host.docker.internal:host-gateway'));
    assert.throws(
      () => new ContainerSandbox(root, { egressProxy: 'ftp://proxy.internal' }),
      /http\(s\)/,
    );
  });
});

test('A 档 setEnv 统一注入：进入命令环境且拒绝非法键值', async () => {
  await withTempDir(async (root) => {
    const sandbox = new AProcessSandbox(root);
    sandbox.setEnv('LOOM_INJECTED', 'hello-env');
    const res = await sandbox.exec('node -p "process.env.LOOM_INJECTED"', { timeoutMs: 10_000 });
    assert.equal(res.ok, true);
    assert.equal(res.stdout.trim(), 'hello-env');
    assert.throws(() => sandbox.setEnv('BAD KEY', 'x'), /非法环境变量名/);
    assert.throws(() => sandbox.setEnv('LOOM_OK', 'bad\nvalue'), /控制字符/);
  });
});

test('B 档 setEnv 通过 docker -e 注入容器环境', async () => {
  await withTempDir(async (root) => {
    const calls: string[][] = [];
    const sandbox = new ContainerSandbox(root, {
      runner: async (argv) => {
        calls.push(argv);
        return {
          ok: true,
          exitCode: 0,
          signal: null,
          stdout: '',
          stderr: '',
          truncated: false,
          timedOut: false,
          aborted: false,
          durationMs: 1,
        };
      },
    });
    sandbox.setEnv('CI', '1');
    await sandbox.exec('echo hi');
    const argv = calls[0]!;
    const idx = argv.indexOf('-e');
    assert.ok(idx > 0);
    assert.equal(argv[idx + 1], 'CI=1');
    assert.ok(argv.indexOf('-e') < argv.indexOf('--workdir'));
  });
});

test('RemoteVmSandbox（C 档）：请求协议、鉴权、流式回调与错误脱敏', async () => {
  await withTempDir(async (root) => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      captured = { url: String(url), init };
      return new Response(
        JSON.stringify({ exitCode: 0, stdout: 'vm-ok', stderr: '', durationMs: 7 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const sandbox = createSandbox(root, {
      tier: 'C',
      remoteVm: {
        endpoint: 'https://vm.example/',
        token: 'vm-token',
        workspaceId: 'ws-1',
        fetchImpl: fakeFetch,
      },
    });
    assert.ok(sandbox instanceof RemoteVmSandbox);
    assert.equal(sandbox.tier, 'C');
    const chunks: string[] = [];
    const res = await sandbox.exec('echo hi', {
      maxOutputBytes: 128,
      onChunk: (chunk) => chunks.push(chunk.text),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, 'vm-ok');
    assert.equal(res.durationMs, 7);
    assert.deepEqual(chunks, ['vm-ok']);
    assert.equal(captured?.url, 'https://vm.example/exec');
    const headers = captured?.init?.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer vm-token');
    const firstBody = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
    assert.equal(firstBody.command, 'echo hi');
    assert.equal(firstBody.cwd, '/workspace');
    assert.equal(firstBody.workspaceId, 'ws-1');
    assert.equal('env' in firstBody, false);
    sandbox.setEnv('CI', '1');
    const res2 = await sandbox.exec('echo hi');
    assert.equal(res2.ok, true);
    const body = JSON.parse(String(captured?.init?.body)) as Record<string, unknown>;
    assert.deepEqual(body.env, { CI: '1' });

    const failingFetch = (async () =>
      new Response('secret-remote-detail', { status: 503 })) as unknown as typeof fetch;
    const failing = new RemoteVmSandbox(root, { endpoint: 'https://vm.example', fetchImpl: failingFetch });
    const failed = await failing.exec('x');
    assert.equal(failed.ok, false);
    assert.match(failed.stderr, /HTTP 503/);
    assert.doesNotMatch(failed.stderr, /secret-remote-detail/);
  });
});

test('RemoteVmSandbox（C 档）：超时返回 timedOut 且不抛异常', async () => {
  await withTempDir(async (root) => {
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    const sandbox = new RemoteVmSandbox(root, {
      endpoint: 'https://vm.example',
      fetchImpl: hangingFetch,
    });
    const res = await sandbox.exec('sleep 10', { timeoutMs: 30 });
    assert.equal(res.timedOut, true);
    assert.equal(res.ok, false);
    assert.match(res.stderr, /超时/);
  });
});

test('WorkspaceFS 拒绝通过符号链接逃出工作区', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-escape-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-outside-'));
  try {
    const outsideFile = path.join(outside, 'secret.txt');
    await fs.writeFile(outsideFile, 'top-secret', 'utf8');
    const link = path.join(root, 'link.txt');
    try {
      await fs.symlink(outsideFile, link, 'file');
    } catch {
      t.skip('当前系统/权限无法创建符号链接，跳过逃逸用例');
      return;
    }
    const ws = new WorkspaceFS(root);
    await assert.rejects(() => ws.readText('link.txt'), WorkspaceBoundaryError);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});
