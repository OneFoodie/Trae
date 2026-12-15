import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CloudHypervisorSandbox,
  VsockGuestAgentClient,
  buildCapabilityReport,
  buildCloudHypervisorArgv,
  buildCloudHypervisorCmdline,
  cloudHypervisorConfigFromEnv,
  createSandbox,
  type CloudHypervisorConfig,
  type CloudHypervisorGuestAgent,
  type CloudHypervisorProcess,
  type CloudHypervisorSpawnOptions,
  type CloudHypervisorSpawner,
  type GuestAgentSocket,
  type GuestExecRequest,
} from '../src/index.ts';

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ch-test-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

class FakeProcess implements CloudHypervisorProcess {
  readonly signals: Array<NodeJS.Signals | undefined> = [];
  readonly exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  stderr = '';

  constructor(readonly argv: string[]) {}

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    if (this.exitInfo) {
      const info = this.exitInfo;
      queueMicrotask(() => listener(info.code, info.signal));
    } else {
      this.exitListeners.push(listener);
    }
  }

  kill(signal?: NodeJS.Signals): void {
    this.signals.push(signal);
    this.emitExit(null, signal ?? 'SIGTERM');
  }

  stderrTail(): string {
    return this.stderr;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitInfo) return;
    this.exitInfo = { code, signal };
    for (const listener of this.exitListeners.splice(0)) listener(code, signal);
  }
}

class FakeSpawner implements CloudHypervisorSpawner {
  readonly calls: Array<{ argv: string[]; options: CloudHypervisorSpawnOptions; proc: FakeProcess }> = [];

  spawn(argv: string[], options: CloudHypervisorSpawnOptions): CloudHypervisorProcess {
    const proc = new FakeProcess(argv);
    this.calls.push({ argv, options, proc });
    return proc;
  }
}

function okGuestAgent(requests: GuestExecRequest[]): CloudHypervisorGuestAgent {
  return {
    async ping() {
      return true;
    },
    async exec(_socketPath, _port, request) {
      requests.push(request);
      return {
        exitCode: 0,
        stdout: 'ch-ok',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
        durationMs: 3,
      };
    },
  };
}

async function createAssets(root: string): Promise<{ kernelPath: string; rootfsPath: string }> {
  const kernelPath = path.join(root, 'vmlinux');
  const rootfsPath = path.join(root, 'rootfs.img');
  await fs.writeFile(kernelPath, 'kernel');
  await fs.writeFile(rootfsPath, 'rootfs');
  return { kernelPath, rootfsPath };
}

test('Cloud Hypervisor 启动参数：内核/只读 rootfs/资源配额/virtio-fs/vsock', () => {
  const argv = buildCloudHypervisorArgv(
    {
      binary: '/opt/ch/cloud-hypervisor',
      kernelPath: '/assets/vmlinux',
      rootfsPath: '/assets/rootfs.img',
      readonlyRoot: true,
      cpus: 4,
      memoryMiB: 512,
      guestAgentPort: 6000,
      guestCid: 7,
      workspaceShare: {
        tag: 'ws',
        guestPath: '/workspace',
        socketPath: '/run/virtiofs.sock',
      },
      extraArgs: ['--debug'],
    },
    { vsockSocket: '/run/vsock.sock', virtiofsSocket: '/run/virtiofs.sock' },
  );
  assert.equal(argv[0], '/opt/ch/cloud-hypervisor');
  assert.deepEqual(argv.slice(1, 3), ['--kernel', '/assets/vmlinux']);
  assert.ok(argv.includes('--disk'));
  assert.ok(argv.includes('path=/assets/rootfs.img,readonly=on'));
  assert.equal(argv[argv.indexOf('--cpus') + 1], 'boot=4');
  assert.equal(argv[argv.indexOf('--memory') + 1], 'size=512M');
  assert.equal(argv[argv.indexOf('--fs') + 1], 'tag=ws,socket=/run/virtiofs.sock');
  assert.equal(argv[argv.indexOf('--vsock') + 1], 'cid=7,socket=/run/vsock.sock');
  assert.equal(argv[argv.length - 1], '--debug');
  const cmdline = argv[argv.indexOf('--cmdline') + 1] ?? '';
  assert.match(cmdline, /root=\/dev\/vda ro rootwait/);
  assert.match(cmdline, /loom\.agent_port=6000/);
  assert.match(cmdline, /loom\.workspace=\/workspace/);

  const initramfsArgv = buildCloudHypervisorArgv(
    {
      kernelPath: '/assets/vmlinux',
      initramfsPath: '/assets/initramfs.cpio',
      cmdline: 'console=ttyS0 custom=1',
      workspaceShare: false,
      readonlyRoot: false,
    },
    { vsockSocket: '/run/vsock.sock' },
  );
  assert.ok(initramfsArgv.includes('--initramfs'));
  assert.equal(initramfsArgv.includes('--fs'), false);
  assert.equal(initramfsArgv[initramfsArgv.indexOf('--cmdline') + 1], 'console=ttyS0 custom=1');
  assert.equal(buildCloudHypervisorCmdline({ kernelPath: '/k', rootfsPath: '/r', readonlyRoot: false }), 'console=ttyS0 reboot=k panic=1 root=/dev/vda rw rootwait loom.agent_port=5252 loom.workspace=/workspace');

  assert.throws(
    () => buildCloudHypervisorArgv({ kernelPath: '/k' }, { vsockSocket: '/v.sock' }),
    /rootfsPath 或 initramfsPath/,
  );
  assert.throws(
    () =>
      buildCloudHypervisorArgv(
        { kernelPath: '/k', rootfsPath: '/r', memoryMiB: 64 },
        { vsockSocket: '/v.sock' },
      ),
    /memoryMiB/,
  );
});

test('cloudHypervisorConfigFromEnv：读取 LOOM_CH_* 配置并支持关闭 virtio-fs', () => {
  assert.equal(cloudHypervisorConfigFromEnv({}), undefined);
  assert.equal(cloudHypervisorConfigFromEnv({ LOOM_CH_KERNEL: '/k' }), undefined);
  const config = cloudHypervisorConfigFromEnv({
    LOOM_CH_KERNEL: '/assets/vmlinux',
    LOOM_CH_ROOTFS: '/assets/rootfs.img',
    LOOM_CLOUD_HYPERVISOR: '/opt/ch',
    LOOM_CH_CPUS: '4',
    LOOM_CH_MEMORY_MB: '2048',
    LOOM_CH_GUEST_PORT: '6000',
    LOOM_CH_GUEST_CID: '7',
    LOOM_CH_VIRTIOFSD: '/usr/bin/virtiofsd',
    LOOM_CH_WORKSPACE_TAG: 'ws',
    LOOM_CH_WORKSPACE_PATH: '/workspace',
    LOOM_CH_STARTUP_TIMEOUT_MS: '5000',
    LOOM_CH_TIMEOUT_MS: '9000',
  });
  assert.equal(config?.kernelPath, '/assets/vmlinux');
  assert.equal(config?.rootfsPath, '/assets/rootfs.img');
  assert.equal(config?.binary, '/opt/ch');
  assert.equal(config?.cpus, 4);
  assert.equal(config?.memoryMiB, 2048);
  assert.equal(config?.guestAgentPort, 6000);
  assert.equal(config?.guestCid, 7);
  assert.equal(config?.startupTimeoutMs, 5000);
  assert.equal(config?.timeoutMs, 9000);
  assert.doesNotThrow(() => new CloudHypervisorSandbox(path.resolve('.'), config!));
  const noShare = cloudHypervisorConfigFromEnv({
    LOOM_CH_KERNEL: '/k',
    LOOM_CH_INITRAMFS: '/i',
    LOOM_CH_NO_VIRTIOFS: '1',
  });
  assert.equal(noShare?.workspaceShare, false);
});

class FakeGuestSocket implements GuestAgentSocket {
  readonly writes: string[] = [];
  private connectListener?: () => void;
  private dataListener?: (text: string) => void;
  private errorListener?: (error: Error) => void;
  private closeListener?: () => void;
  private onWrite?: (text: string) => void;
  destroyed = false;

  setOnWrite(handler: (text: string) => void): void {
    this.onWrite = handler;
  }

  onConnect(listener: () => void): void {
    this.connectListener = listener;
    queueMicrotask(() => listener());
  }

  onData(listener: (text: string) => void): void {
    this.dataListener = listener;
  }

  onError(listener: (error: Error) => void): void {
    this.errorListener = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
  }

  write(text: string): void {
    this.writes.push(text);
    this.onWrite?.(text);
  }

  destroy(): void {
    this.destroyed = true;
  }

  emit(text: string): void {
    this.dataListener?.(text);
  }

  fail(error: Error): void {
    this.errorListener?.(error);
  }

  close(): void {
    this.closeListener?.();
  }
}

test('VsockGuestAgentClient：CONNECT 握手、ping 与 NDJSON exec 流式帧', async () => {
  const pingSocket = new FakeGuestSocket();
  pingSocket.setOnWrite((text) => {
    if (text.includes('"type":"ping"')) queueMicrotask(() => pingSocket.emit('{"type":"pong"}\n'));
  });
  const pinger = new VsockGuestAgentClient(() => pingSocket);
  assert.equal(await pinger.ping('/tmp/vsock.sock', 5252, 500), true);
  assert.equal(pingSocket.writes[0], 'CONNECT 5252\n');
  assert.match(pingSocket.writes[1] ?? '', /"type":"ping"/);
  assert.equal(pingSocket.destroyed, true);

  const execSocket = new FakeGuestSocket();
  const chunks: Array<{ stream: string; text: string }> = [];
  let requestFrames: Array<Record<string, unknown>> = [];
  execSocket.setOnWrite((text) => {
    if (!text.includes('"type":"exec"')) return;
    const frame = JSON.parse(text) as Record<string, unknown>;
    requestFrames.push(frame);
    const id = String(frame.id);
    queueMicrotask(() => {
      execSocket.emit(`{"type":"stdout","id":"${id}","data":"he`);
      execSocket.emit(`llo"}\n`);
      execSocket.emit(`{"type":"stderr","id":"${id}","data":"warn"}\n`);
      execSocket.emit(`{"type":"exit","id":"${id}","exitCode":0,"durationMs":9}\n`);
    });
  });
  const client = new VsockGuestAgentClient(() => execSocket);
  const response = await client.exec('/tmp/vsock.sock', 5252, {
    command: 'echo hello',
    cwd: '/workspace',
    timeoutMs: 1000,
    env: { CI: '1' },
    maxOutputBytes: 1024,
    onChunk: (chunk) => chunks.push(chunk),
  });
  assert.equal(response.exitCode, 0);
  assert.equal(response.stdout, 'hello');
  assert.equal(response.stderr, 'warn');
  assert.equal(response.truncated, false);
  assert.equal(response.timedOut, false);
  assert.equal(response.aborted, false);
  assert.equal(response.durationMs, 9);
  assert.deepEqual(chunks, [
    { stream: 'stdout', text: 'hello' },
    { stream: 'stderr', text: 'warn' },
  ]);
  assert.equal(execSocket.writes[0], 'CONNECT 5252\n');
  const sent = requestFrames[0]!;
  assert.equal(sent.type, 'exec');
  assert.equal(sent.command, 'echo hello');
  assert.equal(sent.cwd, '/workspace');
  assert.equal(sent.timeoutMs, 1000);
  assert.deepEqual(sent.env, { CI: '1' });
  assert.equal(sent.maxOutputBytes, 1024);
  assert.equal(execSocket.destroyed, true);
});

test('VsockGuestAgentClient：输出截断、超时、中止与错误帧', async () => {
  const truncSocket = new FakeGuestSocket();
  truncSocket.setOnWrite((text) => {
    if (!text.includes('"type":"exec"')) return;
    const frame = JSON.parse(text) as Record<string, unknown>;
    const id = String(frame.id);
    queueMicrotask(() => {
      truncSocket.emit(`{"type":"stdout","id":"${id}","data":"abcdefgh"}\n`);
      truncSocket.emit(`{"type":"exit","id":"${id}","exitCode":0}\n`);
    });
  });
  const truncated = await new VsockGuestAgentClient(() => truncSocket).exec('/tmp/vsock.sock', 5252, {
    command: 'x',
    cwd: '/workspace',
    timeoutMs: 1000,
    maxOutputBytes: 4,
  });
  assert.equal(truncated.stdout, 'efgh');
  assert.equal(truncated.truncated, true);

  const hangingSocket = new FakeGuestSocket();
  const timedOut = await new VsockGuestAgentClient(() => hangingSocket).exec('/tmp/vsock.sock', 5252, {
    command: 'sleep 10',
    cwd: '/workspace',
    timeoutMs: 25,
    maxOutputBytes: 128,
  });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.exitCode, null);
  assert.equal(hangingSocket.destroyed, true);

  const abortSocket = new FakeGuestSocket();
  const controller = new AbortController();
  const abortPromise = new VsockGuestAgentClient(() => abortSocket).exec('/tmp/vsock.sock', 5252, {
    command: 'sleep 10',
    cwd: '/workspace',
    timeoutMs: 1000,
    maxOutputBytes: 128,
    signal: controller.signal,
  });
  controller.abort();
  const aborted = await abortPromise;
  assert.equal(aborted.aborted, true);
  assert.match(abortSocket.writes.join(''), /"type":"cancel"/);

  const errorSocket = new FakeGuestSocket();
  errorSocket.setOnWrite((text) => {
    if (!text.includes('"type":"exec"')) return;
    const frame = JSON.parse(text) as Record<string, unknown>;
    const id = String(frame.id);
    queueMicrotask(() => errorSocket.emit(`{"type":"error","id":"${id}","message":"guest boom"}\n`));
  });
  await assert.rejects(
    () =>
      new VsockGuestAgentClient(() => errorSocket).exec('/tmp/vsock.sock', 5252, {
        command: 'x',
        cwd: '/workspace',
        timeoutMs: 1000,
        maxOutputBytes: 128,
      }),
    /guest boom/,
  );
});

test('CloudHypervisorSandbox：惰性启动、复用 VM、cwd 映射、环境注入与关闭回收', async () => {
  await withTempDir(async (root) => {
    const { kernelPath, rootfsPath } = await createAssets(root);
    const spawner = new FakeSpawner();
    const requests: GuestExecRequest[] = [];
    const agent = okGuestAgent(requests);
    const config: CloudHypervisorConfig = {
      binary: 'cloud-hypervisor',
      kernelPath,
      rootfsPath,
      cpus: 2,
      memoryMiB: 256,
      workspaceShare: { socketPath: path.join(root, 'virtiofs.sock') },
      spawner,
      guestAgent: agent,
      startupTimeoutMs: 500,
    };
    const sandbox = new CloudHypervisorSandbox(root, config);
    assert.equal(sandbox.tier, 'C');
    sandbox.setEnv('CI', '1');

    const chunks: string[] = [];
    const res = await sandbox.exec('echo hi', {
      timeoutMs: 1234,
      maxOutputBytes: 256,
      onChunk: (chunk) => chunks.push(chunk.text),
    });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, 'ch-ok');
    assert.equal(res.durationMs, 3);
    assert.equal(spawner.calls.length, 1);
    const launch = spawner.calls[0]!;
    assert.equal(launch.argv[0], 'cloud-hypervisor');
    assert.ok(launch.argv.includes('--kernel'));
    assert.ok(launch.argv.includes('--disk'));
    assert.ok(launch.argv.includes('--vsock'));
    assert.ok(launch.argv.includes('--fs'));
    const runtimeDir = launch.options.cwd!;
    assert.equal(existsSync(runtimeDir), true);
    assert.equal(requests[0]?.command, 'echo hi');
    assert.equal(requests[0]?.cwd, '/workspace');
    assert.equal(requests[0]?.timeoutMs, 1234);
    assert.deepEqual(requests[0]?.env, { CI: '1' });
    assert.equal(requests[0]?.maxOutputBytes, 256);

    // 同一 VM 复用，不重复启动 cloud-hypervisor。
    const relative = await sandbox.exec('ls', { cwd: 'src' });
    assert.equal(relative.ok, true);
    assert.equal(spawner.calls.length, 1);
    assert.equal(requests[1]?.cwd, '/workspace/src');

    const outside = await sandbox.exec('ls', { cwd: path.dirname(root) });
    assert.equal(outside.ok, false);
    assert.match(outside.stderr, /cwd 必须位于工作区内/);
    assert.equal(requests.length, 2);

    await sandbox.close();
    assert.equal(launch.proc.signals.includes('SIGTERM') || launch.proc.signals.includes('SIGKILL'), true);
    assert.equal(existsSync(runtimeDir), false);
    const afterClose = await sandbox.exec('echo x');
    assert.equal(afterClose.ok, false);
    assert.match(afterClose.stderr, /已关闭/);
    assert.equal(chunks.length, 0);
  });
});

test('CloudHypervisorSandbox：virtiofsd 自动拉起、启动提前退出与超时回收 VM', async () => {
  await withTempDir(async (root) => {
    const { kernelPath, rootfsPath } = await createAssets(root);
    const spawner = new FakeSpawner();
    const createdSockets: string[] = [];
    const config: CloudHypervisorConfig = {
      kernelPath,
      rootfsPath,
      workspaceShare: { virtiofsdPath: '/usr/bin/virtiofsd' },
      spawner,
      guestAgent: okGuestAgent([]),
      startupTimeoutMs: 500,
      pathExists: async (target) => {
        if (target.endsWith('virtiofs.sock')) {
          createdSockets.push(target);
          return true;
        }
        return false;
      },
    };
    const sandbox = new CloudHypervisorSandbox(root, config);
    const res = await sandbox.exec('echo hi');
    assert.equal(res.ok, true);
    assert.equal(spawner.calls.length, 2);
    assert.equal(spawner.calls[0]?.argv[0], '/usr/bin/virtiofsd');
    assert.ok(spawner.calls[0]?.argv.includes(`--shared-dir=${sandbox.workspace.root}`));
    assert.ok((spawner.calls[0]?.argv[1] ?? '').startsWith('--socket-path='));
    assert.equal(spawner.calls[1]?.argv[0], 'cloud-hypervisor');
    assert.ok(spawner.calls[1]?.argv.some((arg) => arg.startsWith('tag=workspace,socket=')));
    assert.equal(createdSockets.length > 0, true);
    await sandbox.close();
    assert.equal(spawner.calls[0]?.proc.signals.length !== 0, true);
    assert.equal(spawner.calls[1]?.proc.signals.length !== 0, true);

    const failingSpawner = new FakeSpawner();
    const baseSpawn = failingSpawner.spawn.bind(failingSpawner);
    failingSpawner.spawn = (argv, options) => {
      const proc = baseSpawn(argv, options) as FakeProcess;
      proc.stderr = 'ch failed';
      queueMicrotask(() => proc.emitExit(1, null));
      return proc;
    };
    const failing = new CloudHypervisorSandbox(root, {
      kernelPath,
      rootfsPath,
      workspaceShare: { socketPath: path.join(root, 'virtiofs.sock') },
      spawner: failingSpawner,
      guestAgent: okGuestAgent([]),
      startupTimeoutMs: 200,
    });
    const earlyExit = await failing.exec('echo hi');
    assert.equal(earlyExit.ok, false);
    assert.match(earlyExit.stderr, /提前退出/);
    assert.match(earlyExit.stderr, /ch failed/);

    const timeoutSpawner = new FakeSpawner();
    let execCount = 0;
    const timeoutAgent: CloudHypervisorGuestAgent = {
      async ping() {
        return true;
      },
      async exec(_socketPath, _port, request) {
        execCount++;
        if (execCount === 1) {
          return {
            exitCode: null,
            stdout: 'partial',
            stderr: '',
            truncated: false,
            timedOut: true,
            aborted: false,
            durationMs: 1,
          };
        }
        assert.ok(typeof request.command === 'string');
        return {
          exitCode: 0,
          stdout: 'recovered',
          stderr: '',
          truncated: false,
          timedOut: false,
          aborted: false,
          durationMs: 1,
        };
      },
    };
    const timeoutSandbox = new CloudHypervisorSandbox(root, {
      kernelPath,
      rootfsPath,
      workspaceShare: { socketPath: path.join(root, 'virtiofs.sock') },
      spawner: timeoutSpawner,
      guestAgent: timeoutAgent,
      startupTimeoutMs: 500,
    });
    const timedOut = await timeoutSandbox.exec('sleep 10', { timeoutMs: 30 });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.ok, false);
    assert.equal(timeoutSpawner.calls.length, 1);
    assert.equal(timeoutSpawner.calls[0]?.proc.signals.length !== 0, true);
    // 超时后 VM 被销毁，下一次执行会启动新的 microVM。
    const recovered = await timeoutSandbox.exec('echo ok');
    assert.equal(recovered.ok, true);
    assert.equal(recovered.stdout, 'recovered');
    assert.equal(timeoutSpawner.calls.length, 2);
    await timeoutSandbox.close();
  });
});

test('createSandbox 接入本地 C 档：显式配置与环境回退，缺失时明确报错', async () => {
  await withTempDir(async (root) => {
    const { kernelPath, rootfsPath } = await createAssets(root);
    const report = buildCapabilityReport({
      platform: 'linux',
      hasLandlock: true,
      hasSeatbelt: false,
      hasAppContainer: false,
      hasContainerRuntime: false,
      hasVirtualization: true,
      hasCloudHypervisor: true,
    });
    const sandbox = createSandbox(root, {
      tier: 'C',
      capability: report,
      cloudHypervisor: { kernelPath, rootfsPath, workspaceShare: false },
    });
    assert.ok(sandbox instanceof CloudHypervisorSandbox);
    assert.equal(sandbox.tier, 'C');

    assert.throws(
      () => createSandbox(root, { tier: 'C', capability: report }),
      (err: unknown) =>
        err instanceof Error &&
        /未配置本地 Cloud Hypervisor/.test(err.message),
    );
  });
});
