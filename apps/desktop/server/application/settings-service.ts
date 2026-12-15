import {
  isAccessMode,
  mergeSettingsUpdate,
  resolveSettings,
  SettingsValidationError,
  toPublicSettings,
  validateSettingsPayload,
  type EffectiveSettings,
  type PublicSettings,
} from '../domain/settings.ts';
import type { SettingsRepository } from './ports.ts';

/** 设置用例：读取公开配置、校验并合并保存配置。 */
export class SettingsService {
  constructor(
    private readonly repository: SettingsRepository,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly onChange?: (effective: EffectiveSettings) => void,
  ) {}

  async getPublicSettings(): Promise<PublicSettings> {
    const persisted = await this.repository.load();
    return toPublicSettings(resolveSettings(persisted, this.env));
  }

  async save(raw: unknown): Promise<{ effective: EffectiveSettings; public: PublicSettings }> {
    const update = validateSettingsPayload(raw);
    const existing = await this.repository.load(() => undefined);
    const merged = mergeSettingsUpdate(existing, update);
    await this.repository.write(merged);
    const effective = resolveSettings(merged, this.env);
    this.onChange?.(effective);
    return { effective, public: toPublicSettings(effective) };
  }

  /** 仅更新访问权限模式并持久化，供输入区快捷切换使用。 */
  async setAccessMode(rawMode: unknown): Promise<{ effective: EffectiveSettings; public: PublicSettings }> {
    if (!isAccessMode(rawMode)) {
      throw new SettingsValidationError('accessMode 必须是 manual / auto / full');
    }
    const existing = await this.repository.load(() => undefined);
    const merged = { ...existing, accessMode: rawMode };
    await this.repository.write(merged);
    const effective = resolveSettings(merged, this.env);
    this.onChange?.(effective);
    return { effective, public: toPublicSettings(effective) };
  }
}
