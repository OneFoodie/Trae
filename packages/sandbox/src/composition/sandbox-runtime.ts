import { AProcessSandbox } from '../infrastructure/a-process.ts';
import { probeSandboxCapabilities } from '../infrastructure/capability-probe.ts';
import {
  CloudHypervisorSandbox,
  cloudHypervisorConfigFromEnv,
  type CloudHypervisorConfig,
} from '../infrastructure/cloud-hypervisor.ts';
import { ContainerSandbox, type ContainerRunner } from '../infrastructure/container.ts';
import { RemoteVmSandbox, type RemoteVmConfig } from '../infrastructure/remote-vm.ts';
import { SandboxUnavailableError, type Sandbox } from '../domain/types.ts';
import type { CapabilityReport, SandboxTier } from '../domain/capability.ts';

export interface CreateSandboxOptions {
  tier?: SandboxTier;
  capability?: CapabilityReport;
  containerImage?: string;
  containerRunner?: ContainerRunner;
  remoteVm?: RemoteVmConfig;
  /** 本地 C 档 Cloud Hypervisor 配置；未设置时尝试读取 LOOM_CH_* 环境变量。 */
  cloudHypervisor?: CloudHypervisorConfig;
}

/** 按档位创建沙箱；B/C 档前置不满足时显式抛 SandboxUnavailableError，不静默降级。 */
export function createSandbox(workspaceRoot: string, opts: CreateSandboxOptions = {}): Sandbox {
  const tier = opts.tier ?? 'A';
  if (tier === 'A') return new AProcessSandbox(workspaceRoot);
  if (tier === 'C' && opts.remoteVm) return new RemoteVmSandbox(workspaceRoot, opts.remoteVm);
  const report = opts.capability ?? probeSandboxCapabilities();
  const status = report.tiers[tier];
  if (!status.available) {
    throw new SandboxUnavailableError(tier, status.reason ?? (report.warnings.join('；') || '前置条件缺失'));
  }
  if (tier === 'B') {
    return new ContainerSandbox(workspaceRoot, {
      image: opts.containerImage,
      runner: opts.containerRunner,
    });
  }
  const cloudHypervisor = opts.cloudHypervisor ?? cloudHypervisorConfigFromEnv();
  if (cloudHypervisor) return new CloudHypervisorSandbox(workspaceRoot, cloudHypervisor);
  throw new SandboxUnavailableError(
    'C',
    '未配置本地 Cloud Hypervisor 资产（kernel / rootfs / virtiofsd）或 remoteVm 云端端点；请设置 LOOM_CH_KERNEL / LOOM_CH_ROOTFS 或传入 cloudHypervisor 配置',
  );
}
