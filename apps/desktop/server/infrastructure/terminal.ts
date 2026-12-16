import { createRequire } from 'node:module';
import {
  MAX_TERMINAL_BUFFER_CHARS,
  MAX_TERMINAL_INPUT_CHARS,
  type TerminalEvent,
  type TerminalInfo,
  type TerminalSubscribeResult,
} from '../domain/terminal.ts';

const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

export interface ShellSpec {
  file: string;
  args: string[];
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

export interface PtyDisposable {
  dispose(): void;
}

export interface PtyProcess {
  onData(listener: (data: string) => void): PtyDisposable | void;
  onExit(listener: (event: { exitCode: number }) => void): PtyDisposable | void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtySpawner {
  spawn(file: string, args: string[], options: PtySpawnOptions): PtyProcess;
}

export interface TerminalManagerOptions {
  cwd: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  shell?: ShellSpec;
  loadPty?: () => PtySpawner;
}

interface Session {
  id: string;
  proc: PtyProcess;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode: number | null;
  chunks: string[];
  bufferedChars: number;
  listeners: Set<(event: TerminalEvent) => void>;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, num));
}

export function resolveShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ShellSpec {
  if (platform === 'win32') {
    // Windows 使用 PowerShell（ConPTY），失败时由调用方反馈可诊断错误。
    return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] };
  }
  if (platform === 'darwin') return { file: env.SHELL || '/bin/zsh', args: [] };
  return { file: env.SHELL || '/bin/bash', args: [] };
}

function buildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  out.TERM = 'xterm-256color';
  out.COLORTERM = 'truecolor';
  return out;
}

function defaultLoadPty(): PtySpawner {
  try {
    const require = createRequire(import.meta.url);
    const mod = require('node-pty') as typeof import('node-pty');
    return {
      spawn: (file, args, options) =>
        mod.spawn(file, args, {
          name: options.name,
          cols: options.cols,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`终端不可用: 无法加载 node-pty（${reason}）`);
  }
}

/**
 * 桥接服务内的 PTY 会话管理：单个持久交互式 shell、输出环形缓冲与多订阅者广播。
 * 会话在终端面板关闭/刷新页面后保持存活，重连时先回放快照再接收增量。
 */
export class TerminalManager {
  private readonly cwd: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private shell: ShellSpec | undefined;
  private readonly loader: () => PtySpawner;
  private session: Session | null = null;
  private seq = 0;

  constructor(options: TerminalManagerOptions) {
    this.cwd = options.cwd;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.shell = options.shell;
    this.loader = options.loadPty ?? defaultLoadPty;
  }

  /** 热更新终端 shell：对后续新会话生效（已有会话保持原 shell，避免中断用户操作）。 */
  setShell(shell: ShellSpec | undefined): void {
    this.shell = shell;
  }

  start(options: { cols?: unknown; rows?: unknown } = {}): TerminalInfo {
    const cols = clampInt(options.cols, MIN_COLS, MAX_COLS, 100);
    const rows = clampInt(options.rows, MIN_ROWS, MAX_ROWS, 30);
    const existing = this.session;
    if (existing && existing.running) {
      this.applyResize(existing, cols, rows);
      return this.infoOf(existing);
    }
    this.dispose();
    const spawner = this.loader();
    const shell = this.shell ?? resolveShell(this.platform, this.env);
    const proc = spawner.spawn(shell.file, shell.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: this.cwd,
      env: buildEnv(this.env),
    });
    const session: Session = {
      id: `term-${Date.now().toString(36)}-${++this.seq}`,
      proc,
      shell: shell.file,
      cwd: this.cwd,
      cols,
      rows,
      running: true,
      exitCode: null,
      chunks: [],
      bufferedChars: 0,
      listeners: new Set(),
    };
    this.session = session;

    proc.onData((data) => {
      if (this.session !== session) return;
      if (typeof data !== 'string' || data.length === 0) return;
      session.chunks.push(data);
      session.bufferedChars += data.length;
      while (session.bufferedChars > MAX_TERMINAL_BUFFER_CHARS && session.chunks.length > 1) {
        session.bufferedChars -= session.chunks[0]!.length;
        session.chunks.shift();
      }
      this.emit(session, { type: 'data', data });
    });
    proc.onExit(({ exitCode }) => {
      if (this.session !== session) return;
      session.running = false;
      session.exitCode = exitCode;
      this.emit(session, { type: 'exit', exitCode });
    });
    return this.infoOf(session);
  }

  info(): TerminalInfo | null {
    return this.session ? this.infoOf(this.session) : null;
  }

  write(data: string): boolean {
    const session = this.session;
    if (!session || !session.running) return false;
    if (typeof data !== 'string' || data.length === 0 || data.length > MAX_TERMINAL_INPUT_CHARS) {
      return false;
    }
    try {
      session.proc.write(data);
      return true;
    } catch {
      return false;
    }
  }

  resize(colsInput: unknown, rowsInput: unknown): { cols: number; rows: number } | null {
    const session = this.session;
    if (!session || !session.running) return null;
    const cols = clampInt(colsInput, MIN_COLS, MAX_COLS, session.cols);
    const rows = clampInt(rowsInput, MIN_ROWS, MAX_ROWS, session.rows);
    this.applyResize(session, cols, rows);
    return { cols, rows };
  }

  restart(options: { cols?: unknown; rows?: unknown } = {}): TerminalInfo {
    this.dispose();
    return this.start(options);
  }

  subscribe(
    sessionId: string,
    listener: (event: TerminalEvent) => void,
  ): TerminalSubscribeResult | null {
    const session = this.session;
    if (!session || session.id !== sessionId) return null;
    const snapshot = session.chunks.join('');
    const result: TerminalSubscribeResult = {
      snapshot,
      running: session.running,
      exitCode: session.exitCode,
      unsubscribe: () => {
        session.listeners.delete(listener);
      },
    };
    // 先取快照再注册监听：期间无新 IO 回调插入，重连不会丢帧或重复。
    session.listeners.add(listener);
    return result;
  }

  dispose(): void {
    const session = this.session;
    if (!session) return;
    this.session = null;
    session.running = false;
    session.listeners.clear();
    try {
      // 即使 shell 已自行退出也要 kill：node-pty 在 Windows 上借此释放 ConPTY 句柄与后台线程。
      session.proc.kill();
    } catch {
      // 进程可能刚好自行退出。
    }
  }

  private applyResize(session: Session, cols: number, rows: number): void {
    if (session.cols === cols && session.rows === rows) return;
    session.cols = cols;
    session.rows = rows;
    try {
      session.proc.resize(cols, rows);
    } catch {
      // 进程刚退出时 resize 可能失败，忽略。
    }
  }

  private emit(session: Session, event: TerminalEvent): void {
    for (const listener of [...session.listeners]) {
      try {
        listener(event);
      } catch {
        // 单个订阅者异常不影响 PTY 数据循环与其他订阅者。
      }
    }
  }

  private infoOf(session: Session): TerminalInfo {
    return {
      sessionId: session.id,
      shell: session.shell,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      running: session.running,
      exitCode: session.exitCode,
    };
  }
}
