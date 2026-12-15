import type { SandboxTier } from './capability.ts';
import type { Workspace } from './workspace.ts';

export interface ProcessResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
}

export interface ExecResult extends ProcessResult {}

export interface Sandbox {
  readonly tier: SandboxTier;
  readonly workspace: Workspace;
  /** 统一环境变量注入入口（设计 4.8 / F-05），不拼进命令字符串。 */
  setEnv(key: string, value: string): void;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  /** 释放沙箱进程/虚拟机等长生命周期资源（可选）。 */
  close?(): Promise<void>;
}

export class SandboxUnavailableError extends Error {
  constructor(
    readonly tier: SandboxTier,
    reason: string,
  ) {
    super(`沙箱档位 ${tier} 不可用: ${reason}`);
    this.name = 'SandboxUnavailableError';
  }
}
