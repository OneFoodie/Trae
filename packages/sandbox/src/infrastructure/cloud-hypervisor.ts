import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { validateEnvEntry } from '../domain/env.ts';
import { WorkspaceFS } from './workspace-fs.ts';
import type { ExecOptions, ExecResult, Sandbox } from '../domain/types.ts';

export interface CloudHypervisorWorkspaceShare {
  /** virtio-fs 设备 tag（默认 workspace）。 */
  tag?: string;
  /** 工作区在 guest 内的挂载路径（默认 /workspace）。 */
  guestPath?: string;
  /** virtiofsd 可执行文件（默认 virtiofsd）；提供 socketPath 时不会启动。 */
  virtiofsdPath?: string;
  /** 自定义 virtiofsd 参数（默认 --socket-path=... --shared-dir=... --cache=auto）。 */
  virtiofsdArgs?: string[];
  /** 外部已启动的 virtiofsd Unix socket；提供后不再由执行器拉起 virtiofsd。 */
  socketPath?: string;
}

export interface CloudHypervisorConfig {
  /** cloud-hypervisor 可执行文件；默认读取 LOOM_CLOUD_HYPERVISOR 或 cloud-hypervisor。 */
  binary?: string;
  /** guest 内核镜像（如 vmlinux / Image）。 */
  kernelPath: string;
  /** rootfs 镜像（raw/qcow2）；与 initramfsPath 至少提供一个。 */
  rootfsPath?: string;
  /** 可选 initramfs；与 rootfsPath 至少提供一个。 */
  initramfsPath?: string;
  /** 自定义内核命令行；默认启用串口、root 与 loom agent 参数。 */
  cmdline?: string;
  /** rootfs 是否只读挂载（默认 true；工作区通过 virtio-fs 读写）。 */
  readonlyRoot?: boolean;
  cpus?: number;
  memoryMiB?: number;
  /** guest agent vsock 端口（默认 5252）。 */
  guestAgentPort?: number;
  /** guest vsock CID（默认 3）。 */
  guestCid?: number;
  startupTimeoutMs?: number;
  timeoutMs?: number;
  /** 工作区共享配置；false 表示不挂载 virtio-fs。默认启用虚拟文件系统挂载。 */
  workspaceShare?: CloudHypervisorWorkspaceShare | false;
  extraArgs?: string[];
  /** 运行时目录（vsock/virtiofs socket 所在目录）；未设置时使用系统临时目录。 */
  runtimeDir?: string;
  /** 仅用于测试/嵌入的注入点。 */
  spawner?: CloudHypervisorSpawner;
  guestAgent?: CloudHypervisorGuestAgent;
  pathExists?: (target: string) => Promise<boolean>;
}

export interface CloudHypervisorSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CloudHypervisorProcess {
  readonly pid?: number;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  kill(signal?: NodeJS.Signals): void;
  stdoutTail?(): string;
  stderrTail?(): string;
}

export interface CloudHypervisorSpawner {
  spawn(argv: string[], options: CloudHypervisorSpawnOptions): CloudHypervisorProcess;
}

export interface GuestExecRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  maxOutputBytes: number;
  signal?: AbortSignal;
  onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
}

export interface GuestExecResponse {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/** 应用/执行器端口：guest agent 通信（默认为 virtio-vsock 上的 newline-delimited JSON）。 */
export interface CloudHypervisorGuestAgent {
  ping(socketPath: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  exec(socketPath: string, port: number, request: GuestExecRequest): Promise<GuestExecResponse>;
}

/** 与 node:net.Socket 解耦的最小连接接口，便于单测模拟 guest agent 帧。 */
export interface GuestAgentSocket {
  onConnect(listener: () => void): void;
  onData(listener: (text: string) => void): void;
  onError(listener: (error: Error) => void): void;
  onClose(listener: () => void): void;
  write(text: string): void;
  destroy(): void;
}

export type GuestAgentConnector = (socketPath: string) => GuestAgentSocket;

interface AgentFrame {
  type?: string;
  id?: string;
  data?: string;
  exitCode?: number | null;
  message?: string;
  durationMs?: number;
  truncated?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
}

class TailText {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {}

  push(text: string): void {
    if (text.length === 0) return;
    const buf = Buffer.from(text, 'utf8');
    this.chunks.push(buf);
    this.size += buf.length;
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const overflow = this.size - this.maxBytes;
      this.truncated = true;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.size -= overflow;
      }
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function createNodeGuestAgentSocket(socketPath: string): GuestAgentSocket {
  const socket = net.createConnection(socketPath);
  return {
    onConnect(listener) {
      socket.once('connect', listener);
    },
    onData(listener) {
      socket.on('data', (chunk: Buffer) => listener(chunk.toString('utf8')));
    },
    onError(listener) {
      socket.once('error', listener);
    },
    onClose(listener) {
      socket.once('close', () => listener());
    },
    write(text) {
      socket.write(text);
    },
    destroy() {
      socket.destroy();
    },
  };
}

/**
 * 默认 guest agent 传输：连接 Cloud Hypervisor 暴露的 host-side vsock Unix socket，
 * 发送 `CONNECT <port>\n` 建立 hybrid vsock 连接，然后使用 newline-delimited JSON 帧通信。
 *
 * 帧协议（host → guest）：
 *   {"type":"ping","id":"ping"}
 *   {"type":"exec","id","command","cwd","timeoutMs","env?","maxOutputBytes"}
 *   {"type":"cancel","id"}（中断/超时尽力通知，随后断开连接）
 * 帧协议（guest → host）：
 *   {"type":"pong"} / {"type":"ok"}
 *   {"type":"stdout","id","data"} · {"type":"stderr","id","data"} · {"type":"exit","id","exitCode","durationMs?","truncated?"}
 *   {"type":"error","id","message"}
 */
export class VsockGuestAgentClient implements CloudHypervisorGuestAgent {
  constructor(private readonly connect: GuestAgentConnector = createNodeGuestAgentSocket) {}

  ping(socketPath: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      let socket: GuestAgentSocket | undefined;
      let settled = false;
      let buffer = '';
      const done = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try {
          socket?.destroy();
        } catch {
          // ignore
        }
        resolve(value);
      };
      const onAbort = (): void => done(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => done(false), Math.max(1, timeoutMs));
      try {
        socket = this.connect(socketPath);
      } catch {
        done(false);
        return;
      }
      socket.onConnect(() => {
        try {
          socket!.write(`CONNECT ${port}\n`);
          socket!.write(`${JSON.stringify({ type: 'ping', id: 'ping' })}\n`);
        } catch {
          done(false);
        }
      });
      socket.onData((text) => {
        buffer += text;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.length === 0) continue;
          try {
            const frame = JSON.parse(line) as AgentFrame;
            if (frame.type === 'pong' || frame.type === 'ok') {
              done(true);
              return;
            }
          } catch {
            // 忽略握手噪声，等待合法帧。
          }
        }
      });
      socket.onError(() => done(false));
      socket.onClose(() => done(false));
    });
  }

  exec(socketPath: string, port: number, request: GuestExecRequest): Promise<GuestExecResponse> {
    return new Promise<GuestExecResponse>((resolve, reject) => {
      const id = `exec-${randomBytes(4).toString('hex')}`;
      const startedAt = Date.now();
      const stdout = new TailText(Math.max(0, request.maxOutputBytes));
      const stderr = new TailText(Math.max(0, request.maxOutputBytes));
      let socket: GuestAgentSocket | undefined;
      let settled = false;
      let buffer = '';
      let timedOut = false;
      let aborted = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', onAbort);
        try {
          socket?.destroy();
        } catch {
          // ignore
        }
      };
      const makeResult = (
        exitCode: number | null,
        overrides: { truncated?: boolean; timedOut?: boolean; aborted?: boolean; durationMs?: number } = {},
      ): GuestExecResponse => ({
        exitCode,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated || overrides.truncated === true,
        timedOut: timedOut || overrides.timedOut === true,
        aborted: aborted || overrides.aborted === true,
        durationMs: overrides.durationMs ?? Date.now() - startedAt,
      });
      const finish = (result: GuestExecResponse): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const emitChunk = (chunk: { stream: 'stdout' | 'stderr'; text: string }): void => {
        try {
          request.onChunk?.(chunk);
        } catch {
          // 回调异常不影响执行结果。
        }
      };
      const onAbort = (): void => {
        aborted = true;
        try {
          socket?.write(`${JSON.stringify({ type: 'cancel', id })}\n`);
        } catch {
          // ignore
        }
        finish(makeResult(null));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        finish(makeResult(null));
      }, Math.max(1, request.timeoutMs));

      if (request.signal?.aborted) {
        onAbort();
        return;
      }
      request.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        socket = this.connect(socketPath);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      socket.onConnect(() => {
        try {
          socket!.write(`CONNECT ${port}\n`);
          const payload: Record<string, unknown> = {
            type: 'exec',
            id,
            command: request.command,
            cwd: request.cwd,
            timeoutMs: request.timeoutMs,
            maxOutputBytes: request.maxOutputBytes,
          };
          if (request.env && Object.keys(request.env).length > 0) payload.env = request.env;
          socket!.write(`${JSON.stringify(payload)}\n`);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.onData((text) => {
        buffer += text;
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
          if (line.length === 0) continue;
          let frame: AgentFrame;
          try {
            frame = JSON.parse(line) as AgentFrame;
          } catch {
            continue;
          }
          if (frame.id && frame.id !== id) continue;
          if (frame.type === 'stdout') {
            const data = typeof frame.data === 'string' ? frame.data : '';
            stdout.push(data);
            emitChunk({ stream: 'stdout', text: data });
          } else if (frame.type === 'stderr') {
            const data = typeof frame.data === 'string' ? frame.data : '';
            stderr.push(data);
            emitChunk({ stream: 'stderr', text: data });
          } else if (frame.type === 'exit') {
            finish(
              makeResult(typeof frame.exitCode === 'number' ? frame.exitCode : null, {
                truncated: frame.truncated === true,
                timedOut: frame.timedOut === true,
                aborted: frame.aborted === true,
                ...(typeof frame.durationMs === 'number' ? { durationMs: frame.durationMs } : {}),
              }),
            );
            return;
          } else if (frame.type === 'error') {
            fail(new Error(typeof frame.message === 'string' ? frame.message : 'guest agent 执行失败'));
            return;
          }
        }
      });
      socket.onError((err) => fail(err));
      socket.onClose(() => fail(new Error('guest agent 连接已关闭但未返回退出码')));
    });
  }
}

interface NormalizedWorkspaceShare {
  tag: string;
  guestPath: string;
  virtiofsdPath: string;
  virtiofsdArgs?: string[];
  socketPath?: string;
}

function normalizeWorkspaceShare(
  raw: CloudHypervisorConfig['workspaceShare'],
): NormalizedWorkspaceShare | undefined {
  if (raw === false) return undefined;
  const input = raw ?? {};
  const tag = input.tag ?? 'workspace';
  if (!/^[A-Za-z0-9_.-]+$/.test(tag)) {
    throw new Error('CloudHypervisor workspaceShare.tag 非法');
  }
  const guestPathRaw = input.guestPath ?? '/workspace';
  if (!guestPathRaw.startsWith('/')) {
    throw new Error('CloudHypervisor workspaceShare.guestPath 必须是 guest 内绝对路径');
  }
  const guestPath = guestPathRaw.replace(/\/+$/, '') || '/';
  return {
    tag,
    guestPath,
    virtiofsdPath: input.virtiofsdPath ?? 'virtiofsd',
    ...(input.virtiofsdArgs ? { virtiofsdArgs: input.virtiofsdArgs } : {}),
    ...(input.socketPath ? { socketPath: input.socketPath } : {}),
  };
}

function guestWorkspacePathOf(config: CloudHypervisorConfig): string {
  return normalizeWorkspaceShare(config.workspaceShare)?.guestPath ?? '/workspace';
}

/** 构造 Cloud Hypervisor 内核命令行；用户显式配置时优先。 */
export function buildCloudHypervisorCmdline(config: CloudHypervisorConfig): string {
  if (config.cmdline !== undefined && config.cmdline.trim().length > 0) return config.cmdline.trim();
  const port = config.guestAgentPort ?? 5252;
  const parts = ['console=ttyS0', 'reboot=k', 'panic=1'];
  if (config.rootfsPath) {
    parts.push(`root=/dev/vda ${config.readonlyRoot === false ? 'rw' : 'ro'} rootwait`);
  } else {
    parts.push('rdinit=/init');
  }
  parts.push(`loom.agent_port=${port}`, `loom.workspace=${guestWorkspacePathOf(config)}`);
  return parts.join(' ');
}

/** 构造 cloud-hypervisor 启动参数（纯函数，便于单测核对隔离与资源参数）。 */
export function buildCloudHypervisorArgv(
  config: CloudHypervisorConfig,
  launch: { vsockSocket: string; virtiofsSocket?: string },
): string[] {
  if (!config.kernelPath || config.kernelPath.trim().length === 0) {
    throw new Error('CloudHypervisor 需要 kernelPath');
  }
  if (!config.rootfsPath && !config.initramfsPath) {
    throw new Error('CloudHypervisor 需要 rootfsPath 或 initramfsPath');
  }
  const cpus = config.cpus ?? 2;
  if (!Number.isInteger(cpus) || cpus < 1) throw new Error('CloudHypervisor cpus 必须是正整数');
  const memoryMiB = config.memoryMiB ?? 1024;
  if (!Number.isInteger(memoryMiB) || memoryMiB < 128) {
    throw new Error('CloudHypervisor memoryMiB 必须是不小于 128 的整数');
  }
  const guestAgentPort = config.guestAgentPort ?? 5252;
  if (!Number.isInteger(guestAgentPort) || guestAgentPort < 1 || guestAgentPort > 65535) {
    throw new Error('CloudHypervisor guestAgentPort 必须在 1-65535 之间');
  }
  const guestCid = config.guestCid ?? 3;
  if (!Number.isInteger(guestCid) || guestCid < 2) throw new Error('CloudHypervisor guestCid 必须不小于 2');

  const binary = config.binary ?? process.env.LOOM_CLOUD_HYPERVISOR ?? 'cloud-hypervisor';
  const argv = [binary, '--kernel', config.kernelPath];
  if (config.initramfsPath) argv.push('--initramfs', config.initramfsPath);
  if (config.rootfsPath) {
    argv.push(
      '--disk',
      `path=${config.rootfsPath},readonly=${config.readonlyRoot === false ? 'off' : 'on'}`,
    );
  }
  argv.push('--cmdline', buildCloudHypervisorCmdline(config));
  argv.push('--cpus', `boot=${cpus}`, '--memory', `size=${memoryMiB}M`);

  const share = normalizeWorkspaceShare(config.workspaceShare);
  if (share) {
    const fsSocket = launch.virtiofsSocket ?? share.socketPath;
    if (!fsSocket) throw new Error('CloudHypervisor 工作区共享需要 virtiofs socket');
    argv.push('--fs', `tag=${share.tag},socket=${fsSocket}`);
  }
  argv.push('--vsock', `cid=${guestCid},socket=${launch.vsockSocket}`);
  if (config.extraArgs && config.extraArgs.length > 0) argv.push(...config.extraArgs);
  return argv;
}

function parseIntEnv(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 从 LOOM_CH_* 环境变量读取本地 C 档配置；未配置 kernel 或镜像时返回 undefined。 */
export function cloudHypervisorConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CloudHypervisorConfig | undefined {
  const kernelPath = env.LOOM_CH_KERNEL?.trim();
  const rootfsPath = env.LOOM_CH_ROOTFS?.trim() || undefined;
  const initramfsPath = env.LOOM_CH_INITRAMFS?.trim() || undefined;
  if (!kernelPath || (!rootfsPath && !initramfsPath)) return undefined;
  const shareRaw = env.LOOM_CH_WORKSPACE_SHARE?.trim().toLowerCase();
  let workspaceShare: CloudHypervisorWorkspaceShare | false | undefined;
  if (shareRaw === 'off' || shareRaw === 'none' || env.LOOM_CH_NO_VIRTIOFS === '1') {
    workspaceShare = false;
  } else {
    const share: CloudHypervisorWorkspaceShare = {};
    const tag = env.LOOM_CH_WORKSPACE_TAG?.trim();
    const guestPath = env.LOOM_CH_WORKSPACE_PATH?.trim();
    const virtiofsdPath = env.LOOM_CH_VIRTIOFSD?.trim();
    const socketPath = env.LOOM_CH_VIRTIOFS_SOCKET?.trim();
    if (tag) share.tag = tag;
    if (guestPath) share.guestPath = guestPath;
    if (virtiofsdPath) share.virtiofsdPath = virtiofsdPath;
    if (socketPath) share.socketPath = socketPath;
    workspaceShare = share;
  }
  const binary = env.LOOM_CLOUD_HYPERVISOR?.trim();
  const cpus = parseIntEnv(env.LOOM_CH_CPUS);
  const memoryMiB = parseIntEnv(env.LOOM_CH_MEMORY_MB);
  const guestAgentPort = parseIntEnv(env.LOOM_CH_GUEST_PORT);
  const guestCid = parseIntEnv(env.LOOM_CH_GUEST_CID);
  const startupTimeoutMs = parseIntEnv(env.LOOM_CH_STARTUP_TIMEOUT_MS);
  const timeoutMs = parseIntEnv(env.LOOM_CH_TIMEOUT_MS);
  const cmdline = env.LOOM_CH_CMDLINE?.trim();
  const runtimeDir = env.LOOM_CH_RUNTIME_DIR?.trim();
  return {
    ...(binary ? { binary } : {}),
    kernelPath,
    ...(rootfsPath ? { rootfsPath } : {}),
    ...(initramfsPath ? { initramfsPath } : {}),
    ...(cmdline ? { cmdline } : {}),
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMiB !== undefined ? { memoryMiB } : {}),
    ...(guestAgentPort !== undefined ? { guestAgentPort } : {}),
    ...(guestCid !== undefined ? { guestCid } : {}),
    ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(runtimeDir ? { runtimeDir } : {}),
    ...(workspaceShare !== undefined ? { workspaceShare } : {}),
  };
}

function createDefaultSpawner(): CloudHypervisorSpawner {
  return {
    spawn(argv, options) {
      const [command, ...args] = argv;
      if (!command) throw new Error('缺少 Cloud Hypervisor 可执行文件');
      const stdout = new TailText(8192);
      const stderr = new TailText(8192);
      const child: ChildProcess = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
      const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
      let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const emitExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (exitInfo) return;
        exitInfo = { code, signal };
        for (const listener of listeners.splice(0)) listener(code, signal);
      };
      child.once('exit', (code, signal) => emitExit(code, signal));
      child.once('error', (error) => {
        stderr.push(error.message);
        emitExit(1, null);
      });
      return {
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        onExit(listener) {
          if (exitInfo) {
            const info = exitInfo;
            queueMicrotask(() => listener(info.code, info.signal));
          } else {
            listeners.push(listener);
          }
        },
        kill(signal) {
          try {
            child.kill(signal);
          } catch {
            // ignore
          }
        },
        stdoutTail: () => stdout.text(),
        stderrTail: () => stderr.text(),
      };
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withDiagnostics(message: string, proc: CloudHypervisorProcess): string {
  const stderr = proc.stderrTail?.().trim() ?? '';
  const stdout = proc.stdoutTail?.().trim() ?? '';
  const detail = stderr || stdout;
  if (!detail) return message;
  return `${message}\n${detail.slice(-4000)}`;
}

async function waitForProcessExit(proc: CloudHypervisorProcess, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    proc.onExit(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function terminateProcess(proc: CloudHypervisorProcess, graceMs = 1500): Promise<void> {
  if (await waitForProcessExit(proc, 0)) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (await waitForProcessExit(proc, graceMs)) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    // ignore
  }
  await waitForProcessExit(proc, 1000);
}

interface VmInstance {
  runtimeDir: string;
  ownedRuntimeDir: boolean;
  cleanupPaths: string[];
  vsockSocket: string;
  virtiofsSocket?: string;
  hypervisor: CloudHypervisorProcess;
  virtiofsd?: CloudHypervisorProcess;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
}

async function cleanupRuntimeFiles(
  runtimeDir: string,
  ownedRuntimeDir: boolean,
  cleanupPaths: string[],
): Promise<void> {
  if (ownedRuntimeDir) {
    await fs.rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  for (const target of cleanupPaths) {
    await fs.rm(target, { force: true }).catch(() => undefined);
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * C 档本地执行器：每任务一个 Cloud Hypervisor microVM。
 * - 启动 cloud-hypervisor（内核 + 只读 rootfs/initramfs + virtio-fs 工作区 + virtio-vsock）；
 * - 通过 host-side vsock 连接 guest agent，使用 newline-delimited JSON 传输命令与输出；
 * - 首次 exec 惰性启动，后续复用同一 VM；超时/中断后销毁 VM，下次重新启动；
 * - 关闭时回收 VM、virtiofsd 与临时 socket。
 */
export class CloudHypervisorSandbox implements Sandbox {
  readonly tier = 'C' as const;
  readonly workspace: WorkspaceFS;
  private readonly config: CloudHypervisorConfig;
  private readonly spawner: CloudHypervisorSpawner;
  private readonly agent: CloudHypervisorGuestAgent;
  private readonly pathExists: (target: string) => Promise<boolean>;
  private readonly workspaceShare: NormalizedWorkspaceShare | undefined;
  private readonly guestWorkspacePath: string;
  private readonly timeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly guestAgentPort: number;
  private readonly injectedEnv: Record<string, string> = {};
  private vm?: VmInstance;
  private starting?: Promise<VmInstance>;
  private closed = false;

  constructor(workspaceRoot: string, config: CloudHypervisorConfig) {
    if (!config.kernelPath || config.kernelPath.trim().length === 0) {
      throw new Error('CloudHypervisorSandbox 需要 kernelPath');
    }
    if (!config.rootfsPath && !config.initramfsPath) {
      throw new Error('CloudHypervisorSandbox 需要 rootfsPath 或 initramfsPath');
    }
    const cpus = config.cpus ?? 2;
    if (!Number.isInteger(cpus) || cpus < 1) throw new Error('CloudHypervisor cpus 必须是正整数');
    const memoryMiB = config.memoryMiB ?? 1024;
    if (!Number.isInteger(memoryMiB) || memoryMiB < 128) {
      throw new Error('CloudHypervisor memoryMiB 必须是不小于 128 的整数');
    }
    const guestAgentPort = config.guestAgentPort ?? 5252;
    if (!Number.isInteger(guestAgentPort) || guestAgentPort < 1 || guestAgentPort > 65535) {
      throw new Error('CloudHypervisor guestAgentPort 必须在 1-65535 之间');
    }
    const guestCid = config.guestCid ?? 3;
    if (!Number.isInteger(guestCid) || guestCid < 2) throw new Error('CloudHypervisor guestCid 必须不小于 2');
    this.config = config;
    this.workspace = new WorkspaceFS(workspaceRoot);
    this.workspaceShare = normalizeWorkspaceShare(config.workspaceShare);
    this.guestWorkspacePath = this.workspaceShare?.guestPath ?? '/workspace';
    this.spawner = config.spawner ?? createDefaultSpawner();
    this.agent = config.guestAgent ?? new VsockGuestAgentClient();
    this.pathExists =
      config.pathExists ??
      (async (target: string) => {
        try {
          await fs.access(target);
          return true;
        } catch {
          return false;
        }
      });
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.startupTimeoutMs = config.startupTimeoutMs ?? 20_000;
    this.guestAgentPort = guestAgentPort;
  }

  setEnv(key: string, value: string): void {
    validateEnvEntry(key, value);
    this.injectedEnv[key] = value;
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const startedAt = Date.now();
    if (this.closed) return this.failure(startedAt, 'Cloud Hypervisor 沙箱已关闭');
    if (opts.signal?.aborted) {
      return this.failure(startedAt, 'Cloud Hypervisor 执行已中断', { aborted: true });
    }
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    let guestCwd: string;
    try {
      guestCwd = this.toGuestCwd(opts.cwd);
    } catch (err) {
      return this.failure(startedAt, errorMessage(err));
    }
    const env: Record<string, string> = { ...this.injectedEnv, ...(opts.env ?? {}) };
    for (const [key, value] of Object.entries(env)) {
      try {
        validateEnvEntry(key, value);
      } catch (err) {
        return this.failure(startedAt, errorMessage(err));
      }
    }

    let vm: VmInstance;
    try {
      vm = await this.ensureVm(opts.signal);
    } catch (err) {
      return this.failure(startedAt, errorMessage(err), { aborted: opts.signal?.aborted === true });
    }

    try {
      const response = await this.agent.exec(vm.vsockSocket, this.guestAgentPort, {
        command,
        cwd: guestCwd,
        timeoutMs,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        maxOutputBytes: opts.maxOutputBytes ?? 64 * 1024,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.onChunk ? { onChunk: opts.onChunk } : {}),
      });
      const result: ExecResult = {
        ok: response.exitCode === 0 && !response.timedOut && !response.aborted,
        exitCode: response.exitCode,
        signal: null,
        stdout: response.stdout,
        stderr: response.stderr,
        truncated: response.truncated,
        timedOut: response.timedOut,
        aborted: response.aborted,
        durationMs: response.durationMs,
      };
      // 超时/中断后直接回收 microVM，确保 guest 内进程不会逃逸出命令生命周期。
      if (result.timedOut || result.aborted) await this.destroyVm();
      return result;
    } catch (err) {
      const diagnostics = withDiagnostics('', vm.hypervisor).trim();
      await this.destroyVm();
      const detail = diagnostics ? `\n${diagnostics}` : '';
      return this.failure(startedAt, `Cloud Hypervisor 执行失败: ${errorMessage(err)}${detail}`);
    }
  }

  /** 主动关闭 microVM 与辅助进程（AgentRuntime.close 会调用）。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.starting) {
      try {
        await this.starting;
      } catch {
        // 启动失败路径已自行清理。
      }
    }
    await this.destroyVm();
  }

  private async ensureVm(signal?: AbortSignal): Promise<VmInstance> {
    if (this.closed) throw new Error('Cloud Hypervisor 沙箱已关闭');
    if (this.vm && !this.vm.exited) return this.vm;
    if (this.starting) return this.starting;
    this.starting = this.startVm(signal).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private assertAssetsExist(): void {
    const { kernelPath, rootfsPath, initramfsPath } = this.config;
    if (!existsSync(kernelPath)) {
      throw new Error(`Cloud Hypervisor 内核镜像不存在: ${kernelPath}`);
    }
    if (rootfsPath !== undefined && !existsSync(rootfsPath)) {
      throw new Error(`Cloud Hypervisor rootfs 镜像不存在: ${rootfsPath}`);
    }
    if (initramfsPath !== undefined && !existsSync(initramfsPath)) {
      throw new Error(`Cloud Hypervisor initramfs 不存在: ${initramfsPath}`);
    }
  }

  private async startVm(signal?: AbortSignal): Promise<VmInstance> {
    this.assertAssetsExist();
    const ownedRuntimeDir = this.config.runtimeDir === undefined;
    const runtimeDir = this.config.runtimeDir
      ? path.resolve(this.config.runtimeDir)
      : await fs.mkdtemp(path.join(os.tmpdir(), 'loom-ch-'));
    if (!ownedRuntimeDir) await fs.mkdir(runtimeDir, { recursive: true });
    const vsockSocket = path.join(runtimeDir, 'vsock.sock');
    const share = this.workspaceShare;
    const fsSocket = share ? share.socketPath ?? path.join(runtimeDir, 'virtiofs.sock') : undefined;
    const cleanupPaths = [vsockSocket, ...(share && !share.socketPath && fsSocket ? [fsSocket] : [])];
    let virtiofsd: CloudHypervisorProcess | undefined;
    let hypervisor: CloudHypervisorProcess | undefined;
    let virtiofsdExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;

    try {
      if (share && !share.socketPath && fsSocket) {
        const args = share.virtiofsdArgs ?? [
          `--socket-path=${fsSocket}`,
          `--shared-dir=${this.workspace.root}`,
          '--cache=auto',
        ];
        virtiofsd = this.spawner.spawn([share.virtiofsdPath, ...args], {
          cwd: this.workspace.root,
          env: process.env,
        });
        virtiofsd.onExit((code, exitSignal) => {
          virtiofsdExit = { code, signal: exitSignal };
        });
        await this.waitUntil(
          async () => {
            if (this.closed) throw new Error('Cloud Hypervisor 沙箱已关闭');
            if (signal?.aborted) throw new Error('Cloud Hypervisor 启动已中断');
            if (virtiofsdExit) {
              throw new Error(
                withDiagnostics(
                  `virtiofsd 启动失败(code=${virtiofsdExit.code ?? 'null'})`,
                  virtiofsd!,
                ),
              );
            }
            return this.pathExists(fsSocket);
          },
          this.startupTimeoutMs,
          `等待 virtiofsd socket 超时（${fsSocket}）`,
        );
      }

      const argv = buildCloudHypervisorArgv(this.config, {
        vsockSocket,
        ...(fsSocket ? { virtiofsSocket: fsSocket } : {}),
      });
      hypervisor = this.spawner.spawn(argv, { cwd: runtimeDir, env: process.env });
      const state: VmInstance = {
        runtimeDir,
        ownedRuntimeDir,
        cleanupPaths,
        vsockSocket,
        ...(fsSocket ? { virtiofsSocket: fsSocket } : {}),
        hypervisor,
        ...(virtiofsd ? { virtiofsd } : {}),
        exited: false,
        exitCode: null,
        exitSignal: null,
      };
      hypervisor.onExit((code, exitSignal) => {
        state.exited = true;
        state.exitCode = code;
        state.exitSignal = exitSignal;
      });

      await this.waitUntil(
        async () => {
          if (this.closed) throw new Error('Cloud Hypervisor 沙箱已关闭');
          if (signal?.aborted) throw new Error('Cloud Hypervisor 启动已中断');
          if (state.exited) {
            throw new Error(
              withDiagnostics(
                `Cloud Hypervisor 提前退出(code=${state.exitCode ?? 'null'})`,
                hypervisor!,
              ),
            );
          }
          const ok = await this.agent
            .ping(vsockSocket, this.guestAgentPort, Math.min(1500, this.startupTimeoutMs), signal)
            .catch(() => false);
          if (state.exited) {
            throw new Error(
              withDiagnostics(
                `Cloud Hypervisor 提前退出(code=${state.exitCode ?? 'null'})`,
                hypervisor!,
              ),
            );
          }
          return ok;
        },
        this.startupTimeoutMs,
        `等待 guest agent 就绪超时（vsock=${vsockSocket}, port=${this.guestAgentPort}）`,
      );
      if (state.exited) {
        throw new Error(
          withDiagnostics(
            `Cloud Hypervisor 提前退出(code=${state.exitCode ?? 'null'})`,
            hypervisor!,
          ),
        );
      }
      if (this.closed) throw new Error('Cloud Hypervisor 沙箱已关闭');
      if (signal?.aborted) throw new Error('Cloud Hypervisor 启动已中断');
      this.vm = state;
      return state;
    } catch (err) {
      if (hypervisor) await terminateProcess(hypervisor);
      if (virtiofsd) await terminateProcess(virtiofsd);
      await cleanupRuntimeFiles(runtimeDir, ownedRuntimeDir, cleanupPaths);
      throw err;
    }
  }

  private async waitUntil(
    predicate: () => Promise<boolean>,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (true) {
      if (await predicate()) return;
      if (Date.now() >= deadline) throw new Error(timeoutMessage);
      await delay(100);
    }
  }

  private async destroyVm(): Promise<void> {
    const vm = this.vm;
    this.vm = undefined;
    if (!vm) return;
    await terminateProcess(vm.hypervisor);
    if (vm.virtiofsd) await terminateProcess(vm.virtiofsd);
    await cleanupRuntimeFiles(vm.runtimeDir, vm.ownedRuntimeDir, vm.cleanupPaths);
  }

  private toGuestCwd(input?: string): string {
    const base = this.guestWorkspacePath.replace(/\/+$/, '') || '/';
    if (input === undefined || input.trim().length === 0) return base;
    const workspaceRoot = this.workspace.root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (path.isAbsolute(input)) {
      const resolved = path.resolve(input).replace(/\\/g, '/');
      if (resolved === workspaceRoot) return base;
      if (resolved.startsWith(`${workspaceRoot}/`)) {
        const rel = resolved.slice(workspaceRoot.length + 1);
        return rel.length > 0 ? `${base}/${rel}` : base;
      }
      throw new Error(`C 档命令 cwd 必须位于工作区内: ${input}`);
    }
    const rel = this.workspace.normalizeInput(input).replace(/\/+$/, '');
    if (rel.length === 0) return base;
    return `${base}/${rel}`;
  }

  private failure(
    startedAt: number,
    message: string,
    flags: { timedOut?: boolean; aborted?: boolean } = {},
  ): ExecResult {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: message,
      truncated: false,
      timedOut: flags.timedOut === true,
      aborted: flags.aborted === true,
      durationMs: Date.now() - startedAt,
    };
  }
}
