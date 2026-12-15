import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundleDir = path.join(repoRoot, 'apps', 'desktop', 'src-tauri', 'resources', 'bridge');
const errors = [];
const check = (condition, message) => {
  if (!condition) errors.push(message);
};

const platform = process.platform;
const arch = process.arch;
const nodeName = platform === 'win32' ? 'node.exe' : 'node';
const nodeBinary = path.join(bundleDir, nodeName);

check(existsSync(path.join(bundleDir, 'server.mjs')), '缺少 server.mjs');
check(existsSync(path.join(bundleDir, 'win-supervisor.mjs')), '缺少 win-supervisor.mjs');
check(existsSync(nodeBinary), `缺少当前平台 Node 运行时 ${nodeName}`);
check(existsSync(path.join(bundleDir, 'workspace')), '缺少内置 workspace');
check(existsSync(path.join(bundleDir, 'bridge-manifest.json')), '缺少 bridge-manifest.json');

if (existsSync(path.join(bundleDir, 'bridge-manifest.json'))) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(bundleDir, 'bridge-manifest.json'), 'utf8'));
    check(manifest.platform === platform, `manifest.platform=${manifest.platform} 与当前平台 ${platform} 不一致`);
    check(manifest.arch === arch, `manifest.arch=${manifest.arch} 与当前架构 ${arch} 不一致`);
  } catch (err) {
    errors.push(`manifest 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// 原生依赖存在性检查：node-pty 当前平台二进制、koffi 平台包、tree-sitter wasm。
const ptyDir = path.join(bundleDir, 'node_modules', 'node-pty');
const ptyPlatform = `${platform}-${arch}`;
const ptyPrebuild = path.join(ptyDir, 'prebuilds', ptyPlatform);
const ptyRelease = path.join(ptyDir, 'build', 'Release', platform === 'win32' ? 'pty.node' : 'pty.node');
check(
  existsSync(ptyPrebuild) || existsSync(ptyRelease),
  `缺少 node-pty 当前平台原生产物（${ptyPlatform} 或 build/Release）`,
);

const koffiPlatformMap = {
  'win32-x64': 'koffi-win32-x64',
  'win32-arm64': 'koffi-win32-arm64',
  'darwin-x64': 'koffi-darwin-x64',
  'darwin-arm64': 'koffi-darwin-arm64',
  'linux-x64': 'koffi-linux-x64',
  'linux-arm64': 'koffi-linux-arm64',
};
const expectedKoffi = koffiPlatformMap[`${platform}-${arch}`];
if (expectedKoffi) {
  check(
    existsSync(path.join(bundleDir, 'node_modules', '@koromix', expectedKoffi)),
    `缺少 koffi 平台包 @koromix/${expectedKoffi}`,
  );
} else {
  errors.push(`未映射的 koffi 目标平台: ${platform}-${arch}`);
}

const wasmDir = path.join(bundleDir, 'node_modules', 'tree-sitter-wasms', 'out');
if (existsSync(wasmDir)) {
  const wasmCount = readdirSync(wasmDir).filter((name) => name.endsWith('.wasm')).length;
  check(wasmCount >= 17, `tree-sitter wasm 数量不足: ${wasmCount}`);
} else {
  errors.push('缺少 tree-sitter-wasms/out');
}

if (errors.length === 0 && existsSync(nodeBinary)) {
  // 使用内置 Node 加载原生依赖，做跨平台冒烟验证。
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PATH: `${path.dirname(nodeBinary)}${path.delimiter}${process.env.PATH ?? ''}`,
  };
  const smoke = spawnSync(
    nodeBinary,
    [
      '-e',
      "const koffi=require('koffi'); const pty=require('node-pty'); if(!koffi||!pty||typeof pty.spawn!=='function') process.exit(1); console.log('BRIDGE_DEPS_OK');",
    ],
    { cwd: bundleDir, env: childEnv, encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
  if (smoke.status !== 0 || !smoke.stdout.includes('BRIDGE_DEPS_OK')) {
    errors.push(
      `内置 Node 加载原生依赖失败: status=${smoke.status ?? 'null'} stderr=${(smoke.stderr ?? '').slice(0, 300)}`,
    );
  }
}

if (errors.length > 0) {
  console.error('[bridge-verify] FAILED');
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`[bridge-verify] OK (${platform}-${arch}, ${nodeName}, native deps loadable)`);
