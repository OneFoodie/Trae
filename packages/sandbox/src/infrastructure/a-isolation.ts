import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { AIsolationProfile } from '../domain/isolation.ts';

export interface AIsolationDetectOptions {
  platform?: NodeJS.Platform;
  hasCommand?: (command: string, args: string[]) => boolean;
}

function defaultHasCommand(command: string, args: string[]): boolean {
  try {
    const res = spawnSync(command, args, { stdio: 'ignore', timeout: 1200, windowsHide: true });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/** 检测 A 档可用的用户态/内核级隔离包装器（Linux bubblewrap / macOS sandbox-exec）。 */
export function detectAIsolation(options: AIsolationDetectOptions = {}): AIsolationProfile {
  const platform = options.platform ?? process.platform;
  const hasCommand = options.hasCommand ?? defaultHasCommand;
  if (platform === 'linux') {
    if (hasCommand('bwrap', ['--version'])) {
      return { backend: 'bubblewrap', enabled: true };
    }
    return {
      backend: 'none',
      enabled: false,
      reason: '未检测到 bwrap（bubblewrap），A 档回退为受限进程模式',
    };
  }
  if (platform === 'darwin') {
    if (existsSync('/usr/bin/sandbox-exec') || existsSync('/usr/sbin/sandbox-exec') || hasCommand('sandbox-exec', ['-h'])) {
      return { backend: 'sandbox-exec', enabled: true };
    }
    return {
      backend: 'none',
      enabled: false,
      reason: '未检测到 sandbox-exec，A 档回退为受限进程模式',
    };
  }
  return {
    backend: 'none',
    enabled: false,
    reason:
      platform === 'win32'
        ? 'Windows A 档当前仅使用 Job Object 进程树约束（未启用 AppContainer）'
        : `平台 ${platform} 暂无 A 档隔离包装器`,
  };
}


