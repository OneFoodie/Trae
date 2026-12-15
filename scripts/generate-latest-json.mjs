import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function argument(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const bundleDir = path.resolve(
  repoRoot,
  argument('bundle-dir', 'apps/desktop/src-tauri/target/release/bundle/nsis'),
);
const baseUrl = argument('base-url', process.env.LOOM_UPDATE_BASE_URL ?? '').replace(/\/+$/, '');
const notes = argument('notes', process.env.LOOM_UPDATE_NOTES ?? '');
const output = path.resolve(repoRoot, argument('out', 'latest.json'));

if (!baseUrl) throw new Error('缺少 --base-url（或 LOOM_UPDATE_BASE_URL）');

const tauriConfig = JSON.parse(
  await readFile(path.join(repoRoot, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'),
);
const version = argument('version', tauriConfig.version);
if (!version) throw new Error('无法读取版本号');

const entries = await readdir(bundleDir);
const sigFiles = entries.filter((name) => name.endsWith('.sig'));
if (sigFiles.length === 0) {
  throw new Error(`未在 ${bundleDir} 找到更新签名文件（需启用 createUpdaterArtifacts 与 TAURI_SIGNING_PRIVATE_KEY）`);
}

const platforms = {};
for (const sigName of sigFiles) {
  const artifactName = sigName.slice(0, -'.sig'.length);
  if (!entries.includes(artifactName)) continue;
  let target = 'windows-x86_64';
  if (/arm64/i.test(artifactName)) target = 'windows-aarch64';
  else if (/(_i686|_x86|ia32)/i.test(artifactName)) target = 'windows-i686';
  const signature = (await readFile(path.join(bundleDir, sigName), 'utf8')).trim();
  platforms[target] = {
    signature,
    url: `${baseUrl}/${encodeURIComponent(artifactName)}`,
  };
}

if (Object.keys(platforms).length === 0) {
  throw new Error('未找到与 .sig 对应的更新安装包');
}

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};
await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`[latest-json] wrote ${path.relative(repoRoot, output)} (${Object.keys(platforms).join(', ')})`);
