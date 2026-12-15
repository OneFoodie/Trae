import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TERMINAL_BUFFER_CHARS,
  MAX_TERMINAL_INPUT_CHARS,
  type TerminalEvent,
} from '../server/domain/terminal.ts';
import {
  TerminalManager,
  resolveShell,
  type PtyDisposable,
  type PtyProcess,
  type PtySpawnOptions,
  type PtySpawner,
} from '../server/infrastructure/terminal.ts';

class FakePty implements PtyProcess {
  dataListeners: Array<(data: string) => void> = [];
  exitListeners: Array<(event: { exitCode: number }) => void> = [];
  written: string[] = [];
  resized: Array<[number, number]> = [];
  killed = false;

  onData(listener: (data: string) => void): PtyDisposable {
    this.dataListeners.push(listener);
    return { dispose: () => (this.dataListeners = this.dataListeners.filter((l) => l !== listener)) };
  }

  onExit(listener: (event: { exitCode: number }) => void): PtyDisposable {
    this.exitListeners.push(listener);
    return { dispose: () => (this.exitListeners = this.exitListeners.filter((l) => l !== listener)) };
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

  emitExit(exitCode = 0): void {
    for (const listener of [...this.exitListeners]) listener({ exitCode });
  }
}

function createFakeSpawner(): { spawner: PtySpawner; calls: Array<{ file: string; args: string[]; options: PtySpawnOptions }>; ptys: FakePty[] } {
  const calls: Array<{ file: string; args: string[]; options: PtySpawnOptions }> = [];
  const ptys: FakePty[] = [];
  const spawner: PtySpawner = {
    spawn(file, args, options) {
      calls.push({ file, args, options });
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  };
  return { spawner, calls, ptys };
}

test('TerminalManager：启动/复用会话、输入校验、缩放与重启', () => {
  const { spawner, calls, ptys } = createFakeSpawner();
  const manager = new TerminalManager({
    cwd: 'C:/fake-workspace',
    platform: 'win32',
    env: { PATH: 'C:/bin' },
    loadPty: () => spawner,
  });
  try {
    const first = manager.start({ cols: 120, rows: 40 });
    assert.equal(first.running, true);
    assert.equal(first.cwd, 'C:/fake-workspace');
    assert.equal(first.shell, 'powershell.exe');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.options.env.TERM, 'xterm-256color');
    assert.equal(calls[0]!.options.cols, 120);
    assert.equal(calls[0]!.options.rows, 40);

    const again = manager.start({ cols: 130, rows: 45 });
    assert.equal(again.sessionId, first.sessionId);
    assert.equal(calls.length, 1);
    assert.deepEqual(ptys[0]!.resized, [[130, 45]]);

    assert.equal(manager.write('dir\r'), true);
    assert.deepEqual(ptys[0]!.written, ['dir\r']);
    assert.equal(manager.write(''), false);
    assert.equal(manager.write('x'.repeat(MAX_TERMINAL_INPUT_CHARS + 1)), false);
    assert.deepEqual(ptys[0]!.written, ['dir\r']);

    assert.deepEqual(manager.resize(1, 1), { cols: 20, rows: 5 });
    assert.deepEqual(ptys[0]!.resized.at(-1), [20, 5]);

    const restarted = manager.restart({ cols: 100, rows: 30 });
    assert.notEqual(restarted.sessionId, first.sessionId);
    assert.equal(ptys[0]!.killed, true);
    assert.equal(calls.length, 2);
    assert.equal(manager.write('echo next\r'), true);
    assert.deepEqual(ptys[1]!.written, ['echo next\r']);

    // 旧会话迟到的输出不得污染新会话。
    const events: TerminalEvent[] = [];
    const sub = manager.subscribe(restarted.sessionId, (event) => events.push(event));
    assert.ok(sub);
    ptys[0]!.emitData('stale');
    ptys[0]!.emitExit(99);
    ptys[1]!.emitData('fresh');
    assert.deepEqual(events, [{ type: 'data', data: 'fresh' }]);
    assert.equal(manager.subscribe('term-unknown', () => undefined), null);

    manager.dispose();
    assert.equal(manager.info(), null);
    assert.equal(manager.write('x'), false);
    assert.equal(manager.resize(80, 24), null);
    assert.equal(ptys[1]!.killed, true);
  } finally {
    manager.dispose();
  }
});

test('TerminalManager：快照回放、缓冲上限、退出与订阅者异常隔离', () => {
  const { spawner, ptys } = createFakeSpawner();
  const manager = new TerminalManager({
    cwd: '/fake',
    platform: 'linux',
    env: { SHELL: '/bin/bash' },
    loadPty: () => spawner,
  });
  try {
    const info = manager.start();
    assert.equal(info.shell, '/bin/bash');
    const received: TerminalEvent[] = [];
    const throwing = (): void => {
      throw new Error('listener boom');
    };
    manager.subscribe(info.sessionId, throwing);
    const good = manager.subscribe(info.sessionId, (event) => received.push(event));
    assert.ok(good);

    ptys[0]!.emitData('hello ');
    ptys[0]!.emitData('world');
    assert.deepEqual(received, [
      { type: 'data', data: 'hello ' },
      { type: 'data', data: 'world' },
    ]);

    // 重连/后加入的订阅者应先拿到完整快照。
    const snapshot = manager.subscribe(info.sessionId, () => undefined);
    assert.ok(snapshot);
    assert.equal(snapshot.snapshot, 'hello world');
    assert.equal(snapshot.running, true);

    // 超大输出按整块淘汰旧数据。
    ptys[0]!.emitData('a'.repeat(MAX_TERMINAL_BUFFER_CHARS));
    ptys[0]!.emitData('TAIL');
    const latest = manager.subscribe(info.sessionId, () => undefined);
    assert.ok(latest);
    assert.equal(latest.snapshot, 'TAIL');
    assert.ok(latest.snapshot.length <= MAX_TERMINAL_BUFFER_CHARS);

    ptys[0]!.emitExit(3);
    assert.ok(received.some((event) => event.type === 'exit' && event.exitCode === 3));
    assert.equal(manager.info()?.running, false);
    assert.equal(manager.info()?.exitCode, 3);
    assert.equal(manager.write('x'), false);
    assert.equal(manager.resize(80, 24), null);

    // 已退出后再次 start 会创建全新会话。
    const next = manager.start({ cols: 90, rows: 25 });
    assert.notEqual(next.sessionId, info.sessionId);
    assert.equal(next.running, true);
  } finally {
    manager.dispose();
  }
});

test('resolveShell 按平台选择默认 shell', () => {
  assert.deepEqual(resolveShell('win32', {}), { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] });
  assert.deepEqual(resolveShell('darwin', {}), { file: '/bin/zsh', args: [] });
  assert.deepEqual(resolveShell('linux', { SHELL: '/usr/bin/fish' }), { file: '/usr/bin/fish', args: [] });
  assert.deepEqual(resolveShell('linux', {}), { file: '/bin/bash', args: [] });
});

test('真实 PTY：启动 shell、写入命令、收到命令输出并可终止', async () => {
  const manager = new TerminalManager({ cwd: process.cwd() });
  try {
    const info = manager.start({ cols: 90, rows: 24 });
    assert.equal(info.running, true);
    let output = '';
    const subscription = manager.subscribe(info.sessionId, (event) => {
      if (event.type === 'data') output += event.data;
    });
    assert.ok(subscription);
    output = subscription.snapshot;
    const marker = 'loom-pty-ok-731';
    const command =
      process.platform === 'win32'
        ? "Write-Output ('loom-' + 'pty-ok-731')\r"
        : "printf 'loom-%s\\n' pty-ok-731\r";
    assert.equal(manager.write(command), true);
    const deadline = Date.now() + 15000;
    while (!output.includes(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(output, new RegExp(marker));
  } finally {
    // 运行中销毁：验证 kill 能收敛并释放 PTY 资源，不阻塞测试进程退出。
    manager.dispose();
  }
  assert.equal(manager.info(), null);
});
