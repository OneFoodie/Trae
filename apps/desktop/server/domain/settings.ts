import {
  DEFAULT_SUMMARY_MODEL,
  DEFAULT_VENDOR,
  findVendor,
  inferVendor,
  isVendorId,
  normalizeDeepSeekLegacyModel,
  normalizeModelNameForVendor,
  type VendorId,
} from '../../shared/model-vendors.ts';

export type ProviderKind = 'mock' | 'openai';
export type KeyField = 'modelApiKey' | 'summaryApiKey' | 'embeddingApiKey';
export type KeySource = 'settings' | 'env' | 'fallback' | null;

export const KEY_FIELDS: readonly KeyField[] = ['modelApiKey', 'summaryApiKey', 'embeddingApiKey'];

export const TEXT_FIELDS = [
  'modelBaseUrl',
  'modelName',
  'summaryBaseUrl',
  'summaryModel',
  'rerankModel',
  'embeddingBaseUrl',
  'embeddingModel',
  'terminalShell',
] as const;

export type TextField = (typeof TEXT_FIELDS)[number];

export interface McpServerEntry {
  name: string;
  transport?: 'stdio' | 'http';
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface PersistedSettings {
  provider: ProviderKind;
  modelVendor: VendorId;
  mcpServers: McpServerEntry[];
  modelBaseUrl: string;
  modelName: string;
  modelApiKey: string;
  summaryBaseUrl: string;
  summaryModel: string;
  summaryApiKey: string;
  rerankModel: string;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingApiKey: string;
  terminalShell: string;
}

export type PartialSettings = Partial<PersistedSettings>;

export interface KeyStatus {
  configured: boolean;
  source: KeySource;
}

export interface EffectiveSettings {
  provider: ProviderKind;
  modelVendor: VendorId;
  mcpServers: McpServerEntry[];
  modelBaseUrl: string;
  modelName: string;
  modelApiKey: string;
  summaryBaseUrl: string;
  summaryModel: string;
  summaryApiKey: string;
  rerankModel: string;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingApiKey: string;
  terminalShell: string;
  keyStatuses: Record<KeyField, KeyStatus>;
}

export type PublicSettings = Omit<EffectiveSettings, KeyField>;

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

const MAX_TEXT_LENGTH = 512;
const MAX_SHELL_LENGTH = 1024;
const MAX_KEY_LENGTH = 4096;

const URL_FIELDS = new Set<string>(['modelBaseUrl', 'summaryBaseUrl', 'embeddingBaseUrl']);
const REQUIRED_FIELDS = new Set<string>(['modelBaseUrl', 'modelName', 'summaryBaseUrl', 'summaryModel']);
const EMPTY_ALLOWED_FIELDS = new Set<string>(['rerankModel', 'embeddingBaseUrl', 'embeddingModel', 'terminalShell']);

const DEFAULT_VENDOR_INFO = findVendor(DEFAULT_VENDOR);

const DEFAULTS = {
  modelBaseUrl: DEFAULT_VENDOR_INFO.baseUrl,
  modelName: DEFAULT_VENDOR_INFO.defaultModel,
  summaryBaseUrl: 'https://api.deepseek.com/v1',
  summaryModel: DEFAULT_SUMMARY_MODEL,
  embeddingModel: 'text-embedding-3-small',
  mcpServers: [] as McpServerEntry[],
};

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function parseMcpServers(raw: unknown): McpServerEntry[] {
  if (!Array.isArray(raw)) throw new SettingsValidationError('mcpServers 必须是数组');
  if (raw.length > 32) throw new SettingsValidationError('mcpServers 最多配置 32 个服务器');
  const result: McpServerEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new SettingsValidationError('mcpServers 每一项必须是对象');
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (name.length === 0 || name.length > 80) throw new SettingsValidationError('MCP 服务器 name 无效');
    const hasCommand = typeof obj.command === 'string' && obj.command.trim().length > 0;
    const hasUrl = typeof obj.url === 'string' && obj.url.trim().length > 0;
    const transport: 'stdio' | 'http' =
      obj.transport === 'http' || (!hasCommand && hasUrl) ? 'http' : 'stdio';
    if (transport === 'stdio' && !hasCommand) {
      throw new SettingsValidationError(`MCP 服务器 ${name} 缺少 command`);
    }
    if (transport === 'http') {
      if (!hasUrl) throw new SettingsValidationError(`MCP 服务器 ${name} 缺少 url`);
      validateUrlValue(`MCP 服务器 ${name} url`, String(obj.url).trim());
    }
    if (obj.args !== undefined && (!Array.isArray(obj.args) || obj.args.some((arg) => typeof arg !== 'string'))) {
      throw new SettingsValidationError(`MCP 服务器 ${name} args 必须是字符串数组`);
    }
    const env = obj.env === undefined ? undefined : normalizeStringRecord(obj.env);
    const headers = obj.headers === undefined ? undefined : normalizeStringRecord(obj.headers);
    if (obj.timeoutMs !== undefined && (typeof obj.timeoutMs !== 'number' || !Number.isFinite(obj.timeoutMs) || obj.timeoutMs <= 0)) {
      throw new SettingsValidationError(`MCP 服务器 ${name} timeoutMs 必须是正数`);
    }
    result.push({
      name,
      transport,
      ...(hasCommand ? { command: String(obj.command).trim() } : {}),
      ...(obj.args !== undefined ? { args: obj.args as string[] } : {}),
      ...(typeof obj.cwd === 'string' && obj.cwd.trim().length > 0 ? { cwd: obj.cwd.trim() } : {}),
      ...(env ? { env } : {}),
      ...(hasUrl ? { url: String(obj.url).trim() } : {}),
      ...(headers ? { headers } : {}),
      ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
    });
  }
  return result;
}

function validateUrlValue(label: string, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SettingsValidationError(`${label} 必须是合法的 http(s) 地址`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SettingsValidationError(`${label} 必须是合法的 http(s) 地址`);
  }
}

function maxLengthFor(field: TextField): number {
  return field === 'terminalShell' ? MAX_SHELL_LENGTH : MAX_TEXT_LENGTH;
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function pick(
  persisted: PartialSettings,
  field: TextField,
  env: NodeJS.ProcessEnv,
  envKeys: string[],
  fallback: string,
  allowExplicitEmpty = false,
): string {
  const persistedValue = persisted[field];
  if (typeof persistedValue === 'string') {
    if (persistedValue.length > 0) return persistedValue;
    if (allowExplicitEmpty && Object.prototype.hasOwnProperty.call(persisted, field)) return '';
  }
  for (const envKey of envKeys) {
    const value = nonEmpty(env[envKey]);
    if (value !== undefined) return value;
  }
  return fallback;
}

const hasControlChar = (value: string): boolean => /[\u0000-\u001f\u007f]/.test(value);

/** 纯函数：过滤设置文件 JSON，只保留已知合法字段（损坏字段忽略）。 */
export function parsePersistedSettings(parsed: unknown): PartialSettings {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const out: PartialSettings = {};
  if (obj.provider === 'mock' || obj.provider === 'openai') out.provider = obj.provider;
  if (isVendorId(obj.modelVendor)) out.modelVendor = obj.modelVendor;
  if (obj.mcpServers !== undefined) {
    try {
      out.mcpServers = parseMcpServers(obj.mcpServers);
    } catch {
      // 忽略损坏的 MCP 配置，不影响其他设置加载。
    }
  }
  for (const field of TEXT_FIELDS) {
    const value = obj[field];
    if (typeof value === 'string' && value.length <= maxLengthFor(field) && !hasControlChar(value)) {
      out[field] = value;
    }
  }
  for (const key of KEY_FIELDS) {
    const value = obj[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH && !hasControlChar(value)) {
      out[key] = value;
    }
  }
  return out;
}

/** 合并顺序：设置文件显式值 > 环境变量 > 默认值。Key 字段只返回配置状态，不对外输出明文。 */
export function resolveSettings(
  persisted: PartialSettings,
  env: NodeJS.ProcessEnv = process.env,
): EffectiveSettings {
  const envProvider = env.LOOM_PROVIDER;
  const provider: ProviderKind =
    persisted.provider === 'mock' || persisted.provider === 'openai'
      ? persisted.provider
      : envProvider === 'mock'
        ? 'mock'
        : 'openai';

  const modelVendor: VendorId = isVendorId(persisted.modelVendor)
    ? persisted.modelVendor
    : isVendorId(env.LOOM_MODEL_VENDOR)
      ? env.LOOM_MODEL_VENDOR
      : inferVendor(persisted.modelBaseUrl ?? env.LOOM_MODEL_BASE_URL ?? '');
  const vendorInfo = findVendor(modelVendor);
  const defaultModelBaseUrl = vendorInfo.baseUrl || DEFAULTS.modelBaseUrl;
  const defaultModelName = vendorInfo.defaultModel || DEFAULTS.modelName;

  const modelBaseUrl = pick(persisted, 'modelBaseUrl', env, ['LOOM_MODEL_BASE_URL'], defaultModelBaseUrl);
  const rawModelName = pick(persisted, 'modelName', env, ['LOOM_MODEL_NAME'], defaultModelName);
  const modelName = normalizeModelNameForVendor(modelVendor, rawModelName);
  const summaryBaseUrl = pick(
    persisted,
    'summaryBaseUrl',
    env,
    ['LOOM_SUMMARY_BASE_URL'],
    DEFAULTS.summaryBaseUrl,
  );
  const rawSummaryModel = pick(persisted, 'summaryModel', env, ['LOOM_SUMMARY_MODEL'], DEFAULTS.summaryModel);
  const summaryModel = normalizeDeepSeekLegacyModel(rawSummaryModel, summaryBaseUrl);
  const rawRerankModel = pick(persisted, 'rerankModel', env, ['LOOM_RERANK_MODEL'], summaryModel);
  const rerankModel = normalizeDeepSeekLegacyModel(rawRerankModel, summaryBaseUrl);
  const embeddingBaseUrl = pick(
    persisted,
    'embeddingBaseUrl',
    env,
    ['LOOM_EMBEDDING_BASE_URL'],
    '',
    true,
  );
  const embeddingModel = pick(
    persisted,
    'embeddingModel',
    env,
    ['LOOM_EMBEDDING_MODEL'],
    DEFAULTS.embeddingModel,
  );
  const terminalShell = pick(persisted, 'terminalShell', env, ['LOOM_TERMINAL_SHELL'], '', true);

  const persistedModelKey = nonEmpty(persisted.modelApiKey);
  const envModelKey = nonEmpty(env.LOOM_MODEL_API_KEY) ?? nonEmpty(env.OPENAI_API_KEY);
  const modelApiKey = persistedModelKey ?? envModelKey ?? '';
  const modelKeyStatus: KeyStatus = persistedModelKey
    ? { configured: true, source: 'settings' }
    : envModelKey
      ? { configured: true, source: 'env' }
      : { configured: false, source: null };

  const persistedSummaryKey = nonEmpty(persisted.summaryApiKey);
  const envSummaryKey = nonEmpty(env.LOOM_SUMMARY_API_KEY) ?? nonEmpty(env.DEEPSEEK_API_KEY);
  const summaryApiKey = persistedSummaryKey ?? envSummaryKey ?? '';
  const summaryKeyStatus: KeyStatus = persistedSummaryKey
    ? { configured: true, source: 'settings' }
    : envSummaryKey
      ? { configured: true, source: 'env' }
      : { configured: false, source: null };

  const persistedEmbeddingKey = nonEmpty(persisted.embeddingApiKey);
  const envEmbeddingKey = nonEmpty(env.LOOM_EMBEDDING_API_KEY);
  const ownEmbeddingKey = persistedEmbeddingKey ?? envEmbeddingKey;
  const embeddingApiKey = ownEmbeddingKey ?? summaryApiKey;
  const embeddingKeyStatus: KeyStatus = persistedEmbeddingKey
    ? { configured: true, source: 'settings' }
    : envEmbeddingKey
      ? { configured: true, source: 'env' }
      : summaryApiKey
        ? { configured: true, source: 'fallback' }
        : { configured: false, source: null };

  const mcpServers = Array.isArray(persisted.mcpServers) ? persisted.mcpServers : DEFAULTS.mcpServers;

  return {
    provider,
    modelVendor,
    mcpServers,
    modelBaseUrl,
    modelName,
    modelApiKey,
    summaryBaseUrl,
    summaryModel,
    summaryApiKey,
    rerankModel,
    embeddingBaseUrl,
    embeddingModel,
    embeddingApiKey,
    terminalShell,
    keyStatuses: {
      modelApiKey: modelKeyStatus,
      summaryApiKey: summaryKeyStatus,
      embeddingApiKey: embeddingKeyStatus,
    },
  };
}

/** 去掉密钥明文，仅保留配置状态，供 HTTP 接口返回。 */
export function toPublicSettings(effective: EffectiveSettings): PublicSettings {
  const { modelApiKey: _m, summaryApiKey: _s, embeddingApiKey: _e, ...rest } = effective;
  return rest;
}

function validateUrl(field: TextField, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SettingsValidationError(`${field} 必须是合法的 http(s) 地址`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SettingsValidationError(`${field} 必须是合法的 http(s) 地址`);
  }
}

function validateTextInput(raw: Record<string, unknown>): Omit<PersistedSettings, KeyField | 'mcpServers'> {
  const provider = raw.provider;
  if (provider !== 'mock' && provider !== 'openai') {
    throw new SettingsValidationError('provider 必须是 mock 或 openai');
  }
  if (raw.modelVendor !== undefined && raw.modelVendor !== null && raw.modelVendor !== '' && !isVendorId(raw.modelVendor)) {
    throw new SettingsValidationError('modelVendor 不是受支持的模型厂商');
  }
  const result: Record<string, string> = {};
  for (const field of TEXT_FIELDS) {
    const value = raw[field];
    if (typeof value !== 'string') {
      throw new SettingsValidationError(`字段 ${field} 必须是字符串`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLengthFor(field)) {
      throw new SettingsValidationError(`字段 ${field} 超过长度上限`);
    }
    if (hasControlChar(trimmed)) {
      throw new SettingsValidationError(`字段 ${field} 包含非法控制字符`);
    }
    if (trimmed.length === 0) {
      if (REQUIRED_FIELDS.has(field)) {
        throw new SettingsValidationError(`字段 ${field} 不能为空`);
      }
      if (!EMPTY_ALLOWED_FIELDS.has(field)) {
        throw new SettingsValidationError(`字段 ${field} 不能为空`);
      }
    }
    if (URL_FIELDS.has(field) && trimmed.length > 0) validateUrl(field, trimmed);
    result[field] = trimmed;
  }
  const modelVendor: VendorId =
    raw.modelVendor !== undefined && raw.modelVendor !== null && raw.modelVendor !== ''
      ? (raw.modelVendor as VendorId)
      : inferVendor(result.modelBaseUrl ?? '');
  return { provider, modelVendor, ...result } as Omit<PersistedSettings, KeyField | 'mcpServers'>;
}

export interface ValidatedSettingsUpdate {
  textValues: Omit<PersistedSettings, KeyField | 'mcpServers'>;
  clearKeys: KeyField[];
  newKeys: Partial<Record<KeyField, string>>;
  /** 未提供时保留既有 mcpServers。 */
  mcpServers?: McpServerEntry[];
}

/** 纯函数：校验设置保存请求（文本字段、密钥、清除列表、MCP 配置）。 */
export function validateSettingsPayload(raw: unknown): ValidatedSettingsUpdate {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SettingsValidationError('请求体必须是 JSON 对象');
  }
  const body = raw as Record<string, unknown>;
  const textValues = validateTextInput(body);

  let clearKeys: KeyField[] = [];
  if (body.clearKeys !== undefined) {
    if (!Array.isArray(body.clearKeys) || body.clearKeys.some((item) => typeof item !== 'string')) {
      throw new SettingsValidationError('clearKeys 必须是字符串数组');
    }
    for (const item of body.clearKeys as string[]) {
      if (!KEY_FIELDS.includes(item as KeyField)) {
        throw new SettingsValidationError(`未知的密钥字段: ${item}`);
      }
    }
    clearKeys = [...new Set(body.clearKeys as KeyField[])];
  }

  const newKeys: Partial<Record<KeyField, string>> = {};
  for (const key of KEY_FIELDS) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      throw new SettingsValidationError(`字段 ${key} 必须是字符串`);
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MAX_KEY_LENGTH) {
      throw new SettingsValidationError(`字段 ${key} 超过长度上限`);
    }
    if (hasControlChar(trimmed)) {
      throw new SettingsValidationError(`字段 ${key} 包含非法控制字符`);
    }
    newKeys[key] = trimmed;
  }

  const mcpServers = body.mcpServers === undefined ? undefined : parseMcpServers(body.mcpServers);
  return { textValues, clearKeys, newKeys, ...(mcpServers !== undefined ? { mcpServers } : {}) };
}

/** 纯函数：把校验后的更新合并到既有持久化设置（密钥留空保持原值）。 */
export function mergeSettingsUpdate(
  existing: PartialSettings,
  update: ValidatedSettingsUpdate,
): PartialSettings {
  const mcpServers = update.mcpServers === undefined ? existing.mcpServers ?? [] : update.mcpServers;
  const merged: PartialSettings = { ...existing, ...update.textValues, mcpServers };
  for (const key of update.clearKeys) delete merged[key];
  for (const key of KEY_FIELDS) {
    const value = update.newKeys[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}
