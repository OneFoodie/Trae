import {
  mergeSettingsUpdate,
  resolveSettings,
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
    return { effective, public: toPublicSettings(effective) };
  }
}
