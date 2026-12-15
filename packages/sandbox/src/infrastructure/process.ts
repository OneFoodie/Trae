import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ProcessResult } from '../domain/types.ts';

export interface ExecuteProcessOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
}

const WIN_GRACE_MS = 1000;
const WIN_FORCE_FALLBACK_MS = 1500;
const WIN_KILL_SUPERVISOR_MS = 400;
const WIN_SUPERVISOR_PATH = fileURLToPath(new URL('./win-supervisor.mjs', import.meta.url));

/** 只保留末尾 maxBytes 字节，避免大输出撑爆内存；同时记录是否发生截断。 */
class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  totalBytes = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const overflow = this.size - this.maxBytes;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.size -= overflow;
      }
      this.truncated = true;
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

function abortedResult(): ProcessResult {
  return {
    ok: false,
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
    aborted: true,
    durationMs: 0,
  };
}

function emitChunkSafely(
  onChunk: ExecuteProcessOptions['onChunk'],
  chunk: { stream: 'stdout' | 'stderr'; text: string },
): void {
  if (!onChunk) return;
  try {
    onChunk(chunk);
  } catch (err) {
    console.error('[loom] onChunk callback failed:', err);
  }
}

/** POSIX：向独立进程组先发 SIGINT，宽限期后 SIGKILL。 */
export function killProcessTree(child: ChildProcess, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      process.kill(-pid, 'SIGINT');
    } catch {
      // 进程可能已退出。
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // 进程可能已退出。
      }
      resolve();
    }, graceMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function executeProcess(command: string, opts: ExecuteProcessOptions): Promise<ProcessResult> {
  if (opts.signal?.aborted) return Promise.resolve(abortedResult());
  if (process.platform === 'win32') return executeWindows(command, opts);
  return executePosix(command, opts);
}

function executePosix(command: string, opts: ExecuteProcessOptions): Promise<ProcessResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const stdoutBuf = new TailBuffer(opts.maxOutputBytes);
    const stderrBuf = new TailBuffer(opts.maxOutputBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const child = spawn('/bin/sh', ['-c', command], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        signal,
        stdout: stdoutBuf.toBuffer().toString('utf8'),
        stderr: stderrBuf.toBuffer().toString('utf8'),
        truncated: stdoutBuf.truncated || stderrBuf.truncated,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    };

    const forceFinish = (): void => {
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish(null, 'SIGKILL');
      }, 1500);
      killTimer.unref();
    };

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      void killProcessTree(child, 1000).then(() => forceFinish());
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (buf: Buffer) => {
      stdoutBuf.push(buf);
      emitChunkSafely(opts.onChunk, { stream: 'stdout', text: buf.toString('utf8') });
    });
    child.stderr?.on('data', (buf: Buffer) => {
      stderrBuf.push(buf);
      emitChunkSafely(opts.onChunk, { stream: 'stderr', text: buf.toString('utf8') });
    });

    child.once('error', (err) => {
      stderrBuf.push(Buffer.from(err.message, 'utf8'));
      finish(1, null);
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      void killProcessTree(child, 1000).then(() => forceFinish());
    }, opts.timeoutMs);
    timeoutTimer.unref();

    child.once('close', (code, signal) => finish(code, signal));
  });
}

interface SupervisorMessage {
  type?: string;
  code?: number | null;
  signal?: string | null;
  message?: string;
}

/**
 * Windows：通过独立监督进程执行命令。
 * 监督进程申请隐藏控制台 + Job Object 绑定目标进程树；
 * 超时/中断时先发 CTRL_BREAK_EVENT 给目标进程组（优雅停止），宽限期后再 TerminateJobObject 强杀整树。
 */
function executeWindows(command: string, opts: ExecuteProcessOptions): Promise<ProcessResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const stdoutBuf = new TailBuffer(opts.maxOutputBytes);
    const stderrBuf = new TailBuffer(opts.maxOutputBytes);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let terminating = false;
    let targetExit: { code: number | null; signal: string | null } | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const supervisor = spawn(
      process.execPath,
      [WIN_SUPERVISOR_PATH, JSON.stringify({ command, cwd: opts.cwd, env: opts.env })],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true },
    );

    const send = (msg: Record<string, unknown>): void => {
      if (!supervisor.connected) return;
      try {
        supervisor.send(msg);
      } catch {
        // IPC 已关闭。
      }
    };

    const finish = (fallbackCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceTimer) clearTimeout(forceTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      const exitCode = targetExit ? targetExit.code : fallbackCode;
      resolve({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        signal: null,
        stdout: stdoutBuf.toBuffer().toString('utf8'),
        stderr: stderrBuf.toBuffer().toString('utf8'),
        truncated: stdoutBuf.truncated || stderrBuf.truncated,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    };

    const terminate = (reason: 'timeout' | 'abort'): void => {
      if (settled || terminating) return;
      terminating = true;
      if (reason === 'timeout') timedOut = true;
      else aborted = true;
      send({ type: 'terminate', graceMs: WIN_GRACE_MS });
      // 兜底：监督进程未按预期退出时强制结束，避免调用方永久挂起。
      forceTimer = setTimeout(() => {
        send({ type: 'force' });
        const killTimer = setTimeout(() => {
          if (supervisor.exitCode !== null) return;
          try {
            const killer = spawn('taskkill', ['/PID', String(supervisor.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
            killer.once('error', () => {
              try {
                supervisor.kill('SIGKILL');
              } catch {
                // ignore
              }
            });
          } catch {
            try {
              supervisor.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, WIN_KILL_SUPERVISOR_MS);
        killTimer.unref();
      }, WIN_GRACE_MS + WIN_FORCE_FALLBACK_MS);
      forceTimer.unref();
    };

    const onAbort = (): void => terminate('abort');
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    supervisor.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as SupervisorMessage;
      if (msg.type === 'exit') {
        targetExit = { code: msg.code ?? null, signal: msg.signal ?? null };
      } else if (msg.type === 'supervisor-error') {
        stderrBuf.push(Buffer.from(`[loom supervisor] ${msg.message ?? 'unknown error'}\n`, 'utf8'));
      }
    });

    supervisor.stdout?.on('data', (buf: Buffer) => {
      stdoutBuf.push(buf);
      emitChunkSafely(opts.onChunk, { stream: 'stdout', text: buf.toString('utf8') });
    });
    supervisor.stderr?.on('data', (buf: Buffer) => {
      stderrBuf.push(buf);
      emitChunkSafely(opts.onChunk, { stream: 'stderr', text: buf.toString('utf8') });
    });

    supervisor.once('error', (err) => {
      stderrBuf.push(Buffer.from(err.message, 'utf8'));
      finish(1);
    });
    supervisor.once('close', (code) => finish(code));

    timeoutTimer = setTimeout(() => terminate('timeout'), opts.timeoutMs);
    timeoutTimer.unref();
  });
}
