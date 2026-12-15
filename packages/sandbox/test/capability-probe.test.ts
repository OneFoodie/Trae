import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapabilityReport, type ProbeEnv } from '../src/domain/capability.ts';

const baseEnv: ProbeEnv = {
  platform: 'linux',
  hasLandlock: true,
  hasSeatbelt: false,
  hasAppContainer: false,
  hasContainerRuntime: true,
  hasVirtualization: true,
  hasCloudHypervisor: true,
};

test('全部能力可用时最高档位为 C，默认档仍为 A', () => {
  const report = buildCapabilityReport(baseEnv);
  assert.equal(report.defaultTier, 'A');
  assert.equal(report.highestAvailable, 'C');
  assert.equal(report.untrustedTier, 'C');
  assert.equal(report.tiers.C.backend, 'Cloud Hypervisor (KVM)');
  assert.match(report.tiers.A.backend, /未启用 landlock/);
  assert.ok(report.warnings.some((w) => w.includes('未启用 landlock')));
});

test('Windows 缺少容器与虚拟化时降级到 A 并给出警告', () => {
  const report = buildCapabilityReport({
    ...baseEnv,
    platform: 'win32',
    hasLandlock: false,
    hasSeatbelt: false,
    hasAppContainer: true,
    hasContainerRuntime: false,
    hasVirtualization: false,
    hasCloudHypervisor: false,
  });
  assert.equal(report.highestAvailable, 'A');
  assert.equal(report.untrustedTier, 'A');
  assert.equal(report.tiers.B.available, false);
  assert.match(report.tiers.B.reason ?? '', /容器运行时/);
  assert.equal(report.tiers.C.available, false);
  assert.match(report.tiers.C.reason ?? '', /虚拟化/);
  assert.ok(report.warnings.some((w) => w.includes('Windows')));
  assert.ok(report.warnings.some((w) => w.includes('不可信仓库')));
});

test('有虚拟化但缺 cloud-hypervisor 时 C 档不可用', () => {
  const report = buildCapabilityReport({ ...baseEnv, hasCloudHypervisor: false });
  assert.equal(report.tiers.C.available, false);
  assert.match(report.tiers.C.reason ?? '', /cloud-hypervisor/);
  assert.equal(report.highestAvailable, 'B');
});

test('Linux 缺 landlock 时 A 档仍可用但给出警告', () => {
  const report = buildCapabilityReport({ ...baseEnv, hasLandlock: false });
  assert.equal(report.tiers.A.available, true);
  assert.match(report.tiers.A.backend, /内核不支持 landlock/);
  assert.ok(report.warnings.some((w) => w.includes('landlock')));
});

test('Linux 检测到 bwrap / macOS 检测到 sandbox-exec 时 A 档标注真实隔离后端', () => {
  const linux = buildCapabilityReport({ ...baseEnv, hasBubblewrap: true });
  assert.match(linux.tiers.A.backend, /bubblewrap/);
  assert.equal(
    linux.warnings.some((w) => w.includes('未启用 landlock')),
    false,
  );
  const mac = buildCapabilityReport({
    ...baseEnv,
    platform: 'darwin',
    hasLandlock: false,
    hasSeatbelt: true,
    hasSandboxExec: true,
  });
  assert.match(mac.tiers.A.backend, /Seatbelt \(sandbox-exec\)/);
});

test('Windows A 档诚实标注未启用 AppContainer', () => {
  const report = buildCapabilityReport({
    ...baseEnv,
    platform: 'win32',
    hasLandlock: false,
    hasSeatbelt: false,
    hasAppContainer: true,
    hasContainerRuntime: false,
    hasVirtualization: false,
    hasCloudHypervisor: false,
  });
  assert.match(report.tiers.A.backend, /未启用 AppContainer/);
});
