import { existsSync } from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  buildCapabilityReport,
  type CapabilityReport,
  type ProbeEnv,
} from '../domain/capability.ts';

function parseKernelMajorMinor(release: string): [number, number] {
  const parts = release.split('.').map((p) => Number.parseInt(p, 10));
  return [Number.isFinite(parts[0]) ? parts[0]! : 0, Number.isFinite(parts[1]) ? parts[1]! : 0];
}

function commandExists(cmd: string, args: string[], timeoutMs = 1200): boolean {
  try {
    const res = spawnSync(cmd, args, { timeout: timeoutMs, stdio: 'ignore', windowsHide: true });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function detectRealEnv(): ProbeEnv {
  const platform = process.platform;
  const [major, minor] = parseKernelMajorMinor(os.release());
  const hasLandlock = platform === 'linux' && (major > 5 || (major === 5 && minor >= 13));
  const hasSeatbelt = platform === 'darwin';
  const hasAppContainer = platform === 'win32';

  let hasContainerRuntime = false;
  if (platform === 'win32') {
    hasContainerRuntime =
      commandExists('docker', ['--version']) ||
      commandExists('podman', ['--version']) ||
      commandExists('wsl.exe', ['-l', '-q']);
  } else {
    hasContainerRuntime = commandExists('docker', ['--version']) || commandExists('podman', ['--version']);
  }

  let hasVirtualization = false;
  if (platform === 'linux') {
    hasVirtualization = existsSync('/dev/kvm');
  } else if (platform === 'darwin') {
    try {
      const res = spawnSync('sysctl', ['-n', 'kern.hv_support'], { timeout: 1200, encoding: 'utf8' });
      hasVirtualization = res.status === 0 && res.stdout.trim() === '1';
    } catch {
      hasVirtualization = false;
    }
  } else if (platform === 'win32') {
    try {
      const res = spawnSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystem).HypervisorPresent'],
        { timeout: 2500, encoding: 'utf8', windowsHide: true },
      );
      hasVirtualization = res.status === 0 && /true/i.test(res.stdout);
    } catch {
      hasVirtualization = false;
    }
  }

  return {
    platform,
    hasLandlock,
    hasSeatbelt,
    hasAppContainer,
    hasBubblewrap: platform === 'linux' && commandExists('bwrap', ['--version']),
    hasSandboxExec: platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'),
    hasContainerRuntime,
    hasVirtualization,
    hasCloudHypervisor: commandExists('cloud-hypervisor', ['--version']),
  };
}

export function probeSandboxCapabilities(env: ProbeEnv = detectRealEnv()): CapabilityReport {
  return buildCapabilityReport(env);
}
