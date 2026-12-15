import { validateEnvEntry } from '../domain/env.ts';
import { WorkspaceFS } from './workspace-fs.ts';
import { executeProcess } from './process.ts';
import type { ExecOptions, ExecResult, ProcessResult, Sandbox } from '../domain/types.ts';

export type ContainerRunner = (argv: string[], opts: ExecOptions) => Promise<ExecResult>;

export interface ContainerSandboxOptions {
  image?: string;
  runner?: ContainerRunner;
  memory?: string;
  pidsLimit?: number;
  /** 出网代理白名单：配置后容器仅通过 HTTP(S)_PROXY 访问网络；未配置时保持 --network none。 */
  egressProxy?: string;
}

function quoteArg(arg: string): string {
  if (process.platform === 'win32') return `'${arg.replace(/'/g, "''")}'`;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function defaultRunner(argv: string[], opts: ExecOptions): Promise<ExecResult> {
  const command = argv.map(quoteArg).join(' ');
  return executeProcess(command, {
    cwd: opts.cwd ?? process.cwd(),
    env: opts.env ?? {},
    timeoutMs: opts.timeoutMs ?? 30_000,
    maxOutputBytes: opts.maxOutputBytes ?? 64 * 1024,
    signal: opts.signal,
    onChunk: opts.onChunk,
  });
}

/**
 * B 档：容器沙箱。每次执行启动一次性容器：
 * 无网络、只读根文件系统、去除全部 capability、no-new-privileges、pids/memory 配额，
 * 仅工作区以 bind mount 读写挂载到 /workspace。
 */
export class ContainerSandbox implements Sandbox {
  readonly tier = 'B' as const;
  readonly workspace: WorkspaceFS;
  private readonly image: string;
  private readonly runner: ContainerRunner;
  private readonly memory: string;
  private readonly pidsLimit: number;
  private readonly egressProxy: string | undefined;
  private readonly injectedEnv: Record<string, string> = {};

  constructor(workspaceRoot: string, opts: ContainerSandboxOptions = {}) {
    this.workspace = new WorkspaceFS(workspaceRoot);
    this.image = opts.image ?? 'node:22-alpine';
    this.runner = opts.runner ?? defaultRunner;
    this.memory = opts.memory ?? '2g';
    this.pidsLimit = opts.pidsLimit ?? 256;
    if (opts.egressProxy !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(opts.egressProxy);
      } catch {
        throw new Error('ContainerSandbox egressProxy 必须是合法的 http(s) 地址');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('ContainerSandbox egressProxy 必须是合法的 http(s) 地址');
      }
      this.egressProxy = opts.egressProxy.replace(/\/+$/, '');
    }
  }

  setEnv(key: string, value: string): void {
    validateEnvEntry(key, value);
    this.injectedEnv[key] = value;
  }

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const injected = Object.entries(this.injectedEnv).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const proxyEnv = this.egressProxy
      ? [
          '-e',
          `HTTP_PROXY=${this.egressProxy}`,
          '-e',
          `HTTPS_PROXY=${this.egressProxy}`,
          '-e',
          `http_proxy=${this.egressProxy}`,
          '-e',
          `https_proxy=${this.egressProxy}`,
          '-e',
          'NO_PROXY=localhost,127.0.0.1',
          '--add-host',
          'host.docker.internal:host-gateway',
        ]
      : [];
    const networkArgs = this.egressProxy ? ['--network', 'bridge'] : ['--network', 'none'];
    const argv = [
      'docker',
      'run',
      '--rm',
      '--init',
      ...networkArgs,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=64m',
      '--pids-limit',
      String(this.pidsLimit),
      '--memory',
      this.memory,
      ...proxyEnv,
      ...injected,
      '--workdir',
      '/workspace',
      '--mount',
      `type=bind,source=${this.workspace.root},target=/workspace`,
      this.image,
      'sh',
      '-lc',
      command,
    ];
    return this.runner(argv, opts);
  }
}

export type DockerRunnerResult = ProcessResult;
