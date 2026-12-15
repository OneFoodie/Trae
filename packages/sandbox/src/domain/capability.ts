export type SandboxTier = 'A' | 'B' | 'C';

export interface TierStatus {
  tier: SandboxTier;
  available: boolean;
  backend: string;
  reason?: string;
}

export interface CapabilityReport {
  platform: NodeJS.Platform;
  tiers: Record<SandboxTier, TierStatus>;
  defaultTier: SandboxTier;
  highestAvailable: SandboxTier;
  untrustedTier: SandboxTier;
  warnings: string[];
}

export interface ProbeEnv {
  platform: NodeJS.Platform;
  hasLandlock: boolean;
  hasSeatbelt: boolean;
  hasAppContainer: boolean;
  hasContainerRuntime: boolean;
  hasVirtualization: boolean;
  hasCloudHypervisor: boolean;
  hasBubblewrap?: boolean;
  hasSandboxExec?: boolean;
}

/** 纯函数：根据探测环境生成"平台 × 可用档位"矩阵，便于单测与 UI 展示。 */
export function buildCapabilityReport(env: ProbeEnv): CapabilityReport {
  const warnings: string[] = [];
  let aBackend: string;
  if (env.platform === 'linux') {
    if (env.hasBubblewrap) {
      aBackend = 'bubblewrap（--unshare-net + 只读根 + 工作区 bind）';
    } else {
      // 诚实标注：未启用 bubblewrap/landlock 时不能误称已隔离。
      aBackend = env.hasLandlock
        ? '受限进程（未启用 landlock 内核约束）'
        : '受限进程（内核不支持 landlock）';
      warnings.push('A 档当前仅做 cwd、环境变量白名单、超时与进程树回收，未启用 landlock/seccomp 内核级约束');
    }
  } else if (env.platform === 'darwin') {
    if (env.hasSandboxExec) {
      aBackend = 'Seatbelt (sandbox-exec)';
    } else {
      aBackend = '受限进程（未启用 Seatbelt 沙箱配置）';
      warnings.push('A 档当前未启用 Seatbelt 内核级约束，不可信代码请使用 B/C 档');
    }
  } else if (env.platform === 'win32') {
    aBackend = env.hasAppContainer
      ? '受限进程（Job Object 进程树回收；未启用 AppContainer）'
      : '受限进程（Job Object 进程树回收）';
    warnings.push('Windows 上 A 档仅做工作区、环境变量白名单与进程树约束，未启用 AppContainer；不可信代码请使用 B/C 档');
  } else {
    aBackend = '受限进程（基础进程约束）';
    warnings.push(`未识别的平台 ${String(env.platform)}，仅启用基础进程约束`);
  }

  const bAvailable = env.hasContainerRuntime;
  const cAvailable = env.hasVirtualization && env.hasCloudHypervisor;

  const aStatus: TierStatus = { tier: 'A', available: true, backend: aBackend };
  const bStatus: TierStatus = bAvailable
    ? { tier: 'B', available: true, backend: env.platform === 'win32' ? 'WSL2/Docker container' : 'container' }
    : {
        tier: 'B',
        available: false,
        backend: 'container',
        reason: '未检测到容器运行时（Docker / podman / WSL2）',
      };

  const cvmBackend =
    env.platform === 'linux'
      ? 'Cloud Hypervisor (KVM)'
      : env.platform === 'darwin'
        ? 'Cloud Hypervisor (Hypervisor.framework)'
        : env.platform === 'win32'
          ? 'Cloud Hypervisor (WHPX)'
          : 'Cloud Hypervisor';
  let cReason: string | undefined;
  if (!env.hasVirtualization && !env.hasCloudHypervisor) cReason = '未检测到硬件虚拟化与 cloud-hypervisor';
  else if (!env.hasVirtualization) cReason = '未检测到硬件虚拟化（KVM / WHPX / Hypervisor.framework）';
  else if (!env.hasCloudHypervisor) cReason = '未检测到 cloud-hypervisor 可执行文件';
  const cStatus: TierStatus = cAvailable
    ? { tier: 'C', available: true, backend: cvmBackend }
    : { tier: 'C', available: false, backend: cvmBackend, reason: cReason };

  const highestAvailable: SandboxTier = cAvailable ? 'C' : bAvailable ? 'B' : 'A';
  if (highestAvailable === 'A' && env.platform === 'win32') {
    warnings.push('当前平台无法提供容器/虚拟机强隔离，不可信仓库模式将降级到 A 档');
  }

  return {
    platform: env.platform,
    tiers: { A: aStatus, B: bStatus, C: cStatus },
    defaultTier: 'A',
    highestAvailable,
    untrustedTier: highestAvailable,
    warnings,
  };
}
