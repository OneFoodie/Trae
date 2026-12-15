import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  parsePersistedSettings,
  type PartialSettings,
} from '../domain/settings.ts';
import type { SettingsRepository } from '../application/ports.ts';

/**
 * 解析设置文件内容（容错）：文件缺失返回空对象；损坏或字段非法时忽略并回调错误。
 * 只保留已知字段，避免任意 JSON 污染配置。
 */
export async function loadSettingsFile(
  filePath: string,
  onError: (err: unknown) => void = (err) =>
    console.warn('[ui][settings] 读取设置文件失败，使用默认设置:', err instanceof Error ? err.message : String(err)),
): Promise<PartialSettings> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') onError(err);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    onError(err);
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    onError(new Error('设置文件必须是 JSON 对象'));
    return {};
  }
  return parsePersistedSettings(parsed);
}

async function writeSettingsAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** 文件系统设置仓储适配器：原子写入且权限收紧为 0600。 */
export class FileSettingsRepository implements SettingsRepository {
  constructor(readonly filePath: string) {}

  load(onError?: (err: unknown) => void): Promise<PartialSettings> {
    return loadSettingsFile(this.filePath, onError);
  }

  async write(settings: PartialSettings): Promise<void> {
    await writeSettingsAtomic(this.filePath, `${JSON.stringify(settings, null, 2)}\n`);
  }
}
