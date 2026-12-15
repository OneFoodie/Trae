import { detectAIsolation } from './a-isolation.ts';
import { wrapCommandForIsolation, type AIsolationProfile } from '../domain/isolation.ts';
import { validateEnvEntry } from '../domain/env.ts';
import { WorkspaceFS } from './workspace-fs.ts';
import { executeProcess } from './process.ts';
import type { ExecOptions, ExecResult, Sandbox } from '../domain/types.ts';

const SAFE_ENV_KEYS = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'HOME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
];

export function buildCleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** A 档：受限进程。限制工作区 cwd、白名单环境变量、超时与输出大小。 */
export class AProcessSandbox implements Sandbox {
  readonly tier = 'A' as const;
  readonly workspace: WorkspaceFS;
  readonly isolation: AIsolationProfile;
  private readonly injectedEnv: Record<string, string> = {};

  constructor(workspaceRoot: string, options: { isolation?: AIsolationProfile | 'auto' | 'none' } = {}) {
    this.workspace = new WorkspaceFS(workspaceRoot);
    if (options.isolation === 'none') {
      this.isolation = { backend: 'none', enabled: false, reason: '显式禁用隔离包装器' };
    } else if (options.isolation && options.isolation !== 'auto') {
      this.isolation = options.isolation;
    } else {
      this.isolation = detectAIsolation();
    }
  }

  setEnv(key: string, value: string): void {
    validateEnvEntry(key, value);
    this.injectedEnv[key] = value;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const cwdInput = opts.cwd ?? '';
    const cwd = cwdInput === '' ? this.workspace.root : await this.workspace.resolveExisting(cwdInput);
    const wrapped = wrapCommandForIsolation(command, cwd, this.workspace.root, this.isolation);
    return executeProcess(wrapped, {
      cwd,
      env: buildCleanEnv({ ...this.injectedEnv, ...(opts.env ?? {}) }),
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxOutputBytes: opts.maxOutputBytes ?? 64 * 1024,
      signal: opts.signal,
      onChunk: opts.onChunk,
    });
  }
}
