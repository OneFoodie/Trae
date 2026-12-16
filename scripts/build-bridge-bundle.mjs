import { cp, copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(repoRoot, 'apps', 'desktop');
const nodeModules = path.join(repoRoot, 'node_modules');
const outRoot = path.join(desktopDir, 'src-tauri', 'resources', 'bridge');
const outNodeModules = path.join(outRoot, 'node_modules');

const REQUIRED_WASMS = [
  'tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm',
  'tree-sitter-javascript.wasm',
  'tree-sitter-json.wasm',
  'tree-sitter-python.wasm',
  'tree-sitter-go.wasm',
  'tree-sitter-rust.wasm',
  'tree-sitter-c.wasm',
  'tree-sitter-cpp.wasm',
  'tree-sitter-java.wasm',
  'tree-sitter-c_sharp.wasm',
  'tree-sitter-ruby.wasm',
  'tree-sitter-bash.wasm',
  'tree-sitter-yaml.wasm',
  'tree-sitter-toml.wasm',
  'tree-sitter-html.wasm',
  'tree-sitter-css.wasm',
];

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function copyIfExists(source, destination) {
  if (!(await exists(source))) return false;
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, force: true });
  return true;
}

async function copyNodePty() {
  const src = path.join(nodeModules, 'node-pty');
  const dst = path.join(outNodeModules, 'node-pty');
  if (!(await exists(src))) throw new Error('缺少依赖 node-pty，请先执行 npm install');
  await mkdir(dst, { recursive: true });
  await copyIfExists(path.join(src, 'package.json'), path.join(dst, 'package.json'));
  await copyIfExists(path.join(src, 'lib'), path.join(dst, 'lib'));
  // F-06：复制所有可用平台预编译产物；在目标 OS 上构建时同时复制源码构建产物 build/Release。
  const prebuilds = path.join(src, 'prebuilds');
  if (await exists(prebuilds)) {
    const entries = await readdir(prebuilds, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const platformDir = path.join(prebuilds, entry.name);
      const destDir = path.join(dst, 'prebuilds', entry.name);
      await mkdir(destDir, { recursive: true });
      for (const file of await readdir(platformDir, { withFileTypes: true })) {
        if (!file.isFile() || file.name.endsWith('.pdb')) continue;
        await copyFile(path.join(platformDir, file.name), path.join(destDir, file.name));
      }
    }
  }
  await copyIfExists(path.join(src, 'build', 'Release'), path.join(dst, 'build', 'Release'));
}

async function copyKoffi() {
  const src = path.join(nodeModules, 'koffi');
  const dst = path.join(outNodeModules, 'koffi');
  if (!(await exists(src))) throw new Error('缺少依赖 koffi，请先执行 npm install');
  await cp(src, dst, {
    recursive: true,
    force: true,
    filter: (source) => {
      const relative = path.relative(src, source).replace(/\\/g, '/');
      if (relative === '') return true;
      if (relative.startsWith('doc/')) return false;
      if (relative.startsWith('vendor/')) return false;
      if (relative.endsWith('.md')) return false;
      return true;
    },
  });
  const scopeDir = path.join(nodeModules, '@koromix');
  if (await exists(scopeDir)) {
    for (const entry of await readdir(scopeDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      await cp(path.join(scopeDir, entry.name), path.join(outNodeModules, '@koromix', entry.name), {
        recursive: true,
        force: true,
      });
    }
  }
}

async function copyWebTreeSitter() {
  const src = path.join(nodeModules, 'web-tree-sitter');
  const dst = path.join(outNodeModules, 'web-tree-sitter');
  if (!(await exists(src))) throw new Error('缺少依赖 web-tree-sitter，请先执行 npm install');
  await mkdir(dst, { recursive: true });
  for (const file of [
    'package.json',
    'LICENSE',
    'tree-sitter.js',
    'tree-sitter.cjs',
    'tree-sitter.wasm',
    'web-tree-sitter.d.ts',
  ]) {
    await copyIfExists(path.join(src, file), path.join(dst, file));
  }
}

async function copyTreeSitterWasms() {
  const src = path.join(nodeModules, 'tree-sitter-wasms');
  const dst = path.join(outNodeModules, 'tree-sitter-wasms');
  if (!(await exists(src))) throw new Error('缺少依赖 tree-sitter-wasms，请先执行 npm install');
  await mkdir(path.join(dst, 'out'), { recursive: true });
  await copyIfExists(path.join(src, 'package.json'), path.join(dst, 'package.json'));
  await copyIfExists(path.join(src, 'LICENSE'), path.join(dst, 'LICENSE'));
  for (const wasm of REQUIRED_WASMS) {
    const source = path.join(src, 'out', wasm);
    if (!(await exists(source))) throw new Error(`缺少语法文件 ${wasm}`);
    await copyFile(source, path.join(dst, 'out', wasm));
  }
}

async function copyNodeRuntime() {
  const target = path.join(outRoot, process.platform === 'win32' ? 'node.exe' : 'node');
  await copyFile(process.execPath, target);
  const nodeDir = path.dirname(process.execPath);
  for (const license of ['LICENSE', 'LICENSE.md']) {
    const source = path.join(nodeDir, license);
    if (await exists(source)) {
      await copyFile(source, path.join(outRoot, `NODE_${license}`));
      break;
    }
  }
}

async function main() {
  await rm(outRoot, { recursive: true, force: true });
  await mkdir(outNodeModules, { recursive: true });

  await build({
    entryPoints: [path.join(desktopDir, 'server', 'server.ts')],
    outfile: path.join(outRoot, 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node-pty', 'koffi', 'web-tree-sitter', 'tree-sitter-wasms'],
    banner: { js: '// Loom bridge bundle (generated by scripts/build-bridge-bundle.mjs)' },
    logLevel: 'warning',
  });

  await copyNodeRuntime();
  await copyIfExists(
    path.join(repoRoot, 'packages', 'sandbox', 'src', 'infrastructure', 'win-supervisor.mjs'),
    path.join(outRoot, 'win-supervisor.mjs'),
  );
  await copyNodePty();
  await copyKoffi();
  await copyWebTreeSitter();
  await copyTreeSitterWasms();

  // 打包校验要求内置 workspace 目录占位；实际工程目录仍由用户在启动时选择。
  const builtinWorkspace = path.join(outRoot, 'workspace');
  await mkdir(builtinWorkspace, { recursive: true });
  await writeFile(
    path.join(builtinWorkspace, 'README.md'),
    '# Loom 内置工作区占位\n\n实际工程目录由用户在启动界面选择；本目录仅用于打包结构校验。\n',
    'utf8',
  );

  const ptyPrebuilds = await exists(path.join(outRoot, 'node_modules', 'node-pty', 'prebuilds'))
    ? (await readdir(path.join(outRoot, 'node_modules', 'node-pty', 'prebuilds'), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  const koromixDir = path.join(outRoot, 'node_modules', '@koromix');
  const koffiPackages = (await exists(koromixDir))
    ? (await readdir(koromixDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    : [];
  const manifest = {
    schemaVersion: 1,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    nodeBinary: process.platform === 'win32' ? 'node.exe' : 'node',
    nodePtyPrebuilds: ptyPrebuilds.sort(),
    koffiPackages: koffiPackages.sort(),
    wasms: REQUIRED_WASMS.length,
    generatedAt: new Date().toISOString(),
  };
  await writeFile(path.join(outRoot, 'bridge-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const entries = await readdir(outRoot, { withFileTypes: true });
  const summary = entries.map((entry) => entry.name).join(', ');
  console.log(`[bridge-bundle] bundled to ${path.relative(repoRoot, outRoot)} (${summary})`);
  console.log(
    `[bridge-bundle] target=${manifest.platform}-${manifest.arch} node=${manifest.nodeVersion} prebuilds=${ptyPrebuilds.join(',') || 'none'} koffi=${koffiPackages.join(',') || 'none'}`,
  );
}

main().catch((err) => {
  console.error('[bridge-bundle] 打包失败:', err);
  process.exit(1);
});
