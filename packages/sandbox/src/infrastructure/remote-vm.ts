import { validateEnvEntry } from '../domain/env.ts';
import { WorkspaceFS } from './workspace-fs.ts';
import type { ExecOptions, ExecResult, Sandbox } from '../domain/types.ts';

export interface RemoteVmConfig {
  endpoint: string;
  token?: string;
  workspaceId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface RemoteExecResponse {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  durationMs?: number;
}

function clipTail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  return { text: buf.subarray(buf.length - maxBytes).toString('utf8'), truncated: true };
}

/**
 * C 档：远程/云端 microVM 执行适配器。
 * 协议：POST {endpoint}/exec  body={command,cwd,timeoutMs,workspaceId?}，返回 {exitCode,stdout,stderr,...}。
 */
export class RemoteVmSandbox implements Sandbox {
  readonly tier = 'C' as const;
  readonly workspace: WorkspaceFS;
  private readonly config: RemoteVmConfig;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly injectedEnv: Record<string, string> = {};

  constructor(workspaceRoot: string, config: RemoteVmConfig) {
    if (!config.endpoint) throw new Error('RemoteVmSandbox 需要 endpoint');
    this.workspace = new WorkspaceFS(workspaceRoot);
    this.config = config;
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  setEnv(key: string, value: string): void {
    validateEnvEntry(key, value);
    this.injectedEnv[key] = value;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const startedAt = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      controller.abort();
    };
    if (opts.signal?.aborted) {
      aborted = true;
      controller.abort();
    } else {
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref();

    const fail = (stderr: string): ExecResult => ({
      ok: false,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr,
      truncated: false,
      timedOut,
      aborted,
      durationMs: Date.now() - startedAt,
    });

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (this.config.token) headers.authorization = `Bearer ${this.config.token}`;
      const response = await this.fetchImpl(`${this.config.endpoint.replace(/\/+$/, '')}/exec`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          command,
          cwd: opts.cwd ?? '/workspace',
          timeoutMs,
          ...(Object.keys(this.injectedEnv).length > 0 ? { env: this.injectedEnv } : {}),
          ...(this.config.workspaceId ? { workspaceId: this.config.workspaceId } : {}),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.body) await response.body.cancel().catch(() => undefined);
        return fail(`远程 C 档执行失败: HTTP ${response.status}`);
      }
      const data = (await response.json()) as RemoteExecResponse;
      const maxBytes = opts.maxOutputBytes ?? 64 * 1024;
      const out = clipTail(typeof data.stdout === 'string' ? data.stdout : '', maxBytes);
      const err = clipTail(typeof data.stderr === 'string' ? data.stderr : '', maxBytes);
      if (out.text.length > 0) opts.onChunk?.({ stream: 'stdout', text: out.text });
      if (err.text.length > 0) opts.onChunk?.({ stream: 'stderr', text: err.text });
      const exitCode = typeof data.exitCode === 'number' ? data.exitCode : null;
      const remoteTimedOut = data.timedOut === true;
      const remoteAborted = data.aborted === true;
      const isTimedOut = timedOut || remoteTimedOut;
      const isAborted = aborted || remoteAborted;
      return {
        ok: exitCode === 0 && !isTimedOut && !isAborted,
        exitCode,
        signal: null,
        stdout: out.text,
        stderr: err.text,
        truncated: data.truncated === true || out.truncated || err.truncated,
        timedOut: isTimedOut,
        aborted: isAborted,
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : Date.now() - startedAt,
      };
    } catch (error) {
      if (aborted) return fail(`远程执行已中断: ${error instanceof Error ? error.message : String(error)}`);
      if (timedOut) return fail(`远程执行超时（${timeoutMs}ms）`);
      return fail(`远程执行失败: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}
