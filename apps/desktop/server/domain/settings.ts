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
import type { AccessMode } from '@loom/protocol';
import {
  AGENT_DESCRIPTION_MAX_LENGTH,
  AGENT_INSTRUCTION_MAX_LENGTH,
  AGENT_NAME_MAX_LENGTH,
  MAX_AGENTS,
  cloneDefaultAgents,
  type AgentProfile,
} from '../../shared/agent-profiles.ts';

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

/** 可选扩展字符串配置（设置请求中可省略，省略时保留既有值）。 */
export const OPTIONAL_TEXT_FIELDS = [
  'webSearchEndpoint',
  'fetchAllowlist',
  'classifierModel',
  'criticModel',
  'explorerModel',
] as const;
export type OptionalTextField = (typeof OPTIONAL_TEXT_FIELDS)[number];
/** F-20 角色模型配置（空字符串表示继承主模型/摘要模型）。 */
export const ROLE_MODEL_FIELDS = ['classifierModel', 'criticModel', 'explorerModel'] as const;

/** 费用与配额（0 表示未配置/不限）。 */
export const NUMERIC_SETTINGS_FIELDS = [
  'modelInputPricePerMillion',
  'modelOutputPricePerMillion',
  'quotaMaxTokens',
  'quotaMaxToolCalls',
  'quotaMaxDurationMs',
  'approvalTimeoutMs',
  'subagentMaxConcurrent',
  'subagentMaxSteps',
] as const;
export type NumericSettingsField = (typeof NUMERIC_SETTINGS_FIELDS)[number];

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
  agents: AgentProfile[];
  defaultAgent: string;
  accessMode?: AccessMode;
  webSearchEnabled?: boolean;
  webSearchEndpoint?: string;
  fetchAllowlist?: string;
  classifierModel?: string;
  criticModel?: string;
  explorerModel?: string;
  modelInputPricePerMillion?: number;
  modelOutputPricePerMillion?: number;
  quotaMaxTokens?: number;
  quotaMaxToolCalls?: number;
  quotaMaxDurationMs?: number;
  approvalTimeoutMs?: number;
  subagentMaxConcurrent?: number;
  subagentMaxSteps?: number;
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
  agents: AgentProfile[];
  defaultAgent: string;
  accessMode: AccessMode;
  webSearchEnabled: boolean;
  webSearchEndpoint: string;
  fetchAllowlist: string;
  classifierModel: string;
  criticModel: string;
  explorerModel: string;
  modelInputPricePerMillion: number;
  modelOutputPricePerMillion: number;
  quotaMaxTokens: number;
  quotaMaxToolCalls: number;
  quotaMaxDurationMs: number;
  approvalTimeoutMs: number;
  subagentMaxConcurrent: number;
  subagentMaxSteps: number;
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

export const ACCESS_MODES: readonly AccessMode[] = ['manual', 'auto', 'full'];

export function isAccessMode(value: unknown): value is AccessMode {
  return value === 'manual' || value === 'auto' || value === 'full';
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
const MAX_OPTIONAL_TEXT_LENGTH = 1024;
const MAX_NUMERIC_SETTING = 1e12;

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
  accessMode: 'manual' as AccessMode,
};

function normalizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const AGENT_INSTRUCTION_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** 校验并规范化智能体数组（至少 1 个、最多 MAX_AGENTS 个、id 唯一）。 */
export function parseAgentProfiles(raw: unknown): AgentProfile[] {
  if (!Array.isArray(raw)) throw new SettingsValidationError('agents 必须是数组');
  if (raw.length === 0 || raw.length > MAX_AGENTS) {
    throw new SettingsValidationError(`agents 数量需为 1-${MAX_AGENTS} 个`);
  }
  const result: AgentProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new SettingsValidationError('agents 每一项必须是对象');
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!AGENT_ID_PATTERN.test(id)) throw new SettingsValidationError('智能体 id 无效（仅允许字母、数字、下划线与连字符）');
    if (seen.has(id)) throw new SettingsValidationError(`智能体 id 重复: ${id}`);
    seen.add(id);
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (name.length === 0 || name.length > AGENT_NAME_MAX_LENGTH) {
      throw new SettingsValidationError(`智能体名称长度需为 1-${AGENT_NAME_MAX_LENGTH} 个字符`);
    }
    const description = typeof obj.description === 'string' ? obj.description.trim() : '';
    if (description.length > AGENT_DESCRIPTION_MAX_LENGTH) {
      throw new SettingsValidationError(`智能体说明不能超过 ${AGENT_DESCRIPTION_MAX_LENGTH} 个字符`);
    }
    const instruction = typeof obj.instruction === 'string' ? obj.instruction.trim() : '';
    if (instruction.length > AGENT_INSTRUCTION_MAX_LENGTH) {
      throw new SettingsValidationError(`智能体附加指令不能超过 ${AGENT_INSTRUCTION_MAX_LENGTH} 个字符`);
    }
    if (AGENT_INSTRUCTION_FORBIDDEN.test(instruction)) {
      throw new SettingsValidationError(`智能体 ${name} 的附加指令包含非法控制字符`);
    }
    let model: string | undefined;
    if (obj.model !== undefined) {
      if (typeof obj.model !== 'string') {
        throw new SettingsValidationError(`智能体 ${name} 的模型名必须是字符串`);
      }
      const trimmed = obj.model.trim();
      if (trimmed.length > 128) {
        throw new SettingsValidationError(`智能体 ${name} 的模型名不能超过 128 个字符`);
      }
      if (AGENT_INSTRUCTION_FORBIDDEN.test(trimmed)) {
        throw new SettingsValidationError(`智能体 ${name} 的模型名包含非法控制字符`);
      }
      if (trimmed.length > 0) model = trimmed;
    }
    result.push({ id, name, description, instruction, ...(model ? { model } : {}) });
  }
  return result;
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
  if (obj.agents !== undefined) {
    try {
      out.agents = parseAgentProfiles(obj.agents);
    } catch {
      // 忽略损坏的智能体配置，回退到默认预设。
    }
  }
  if (typeof obj.defaultAgent === 'string' && AGENT_ID_PATTERN.test(obj.defaultAgent.trim())) {
    out.defaultAgent = obj.defaultAgent.trim();
  }
  if (isAccessMode(obj.accessMode)) out.accessMode = obj.accessMode;
  if (typeof obj.webSearchEnabled === 'boolean') out.webSearchEnabled = obj.webSearchEnabled;
  for (const field of OPTIONAL_TEXT_FIELDS) {
    const value = obj[field];
    if (typeof value === 'string' && value.length <= MAX_OPTIONAL_TEXT_LENGTH && !hasControlChar(value)) {
      out[field] = value;
    }
  }
  for (const field of NUMERIC_SETTINGS_FIELDS) {
    const value = obj[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_NUMERIC_SETTING) {
      out[field] = value;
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
  const agents =
    Array.isArray(persisted.agents) && persisted.agents.length > 0
      ? persisted.agents.map((agent) => ({ ...agent }))
      : cloneDefaultAgents();
  const defaultAgent =
    typeof persisted.defaultAgent === 'string' &&
    agents.some((agent) => agent.id === persisted.defaultAgent)
      ? persisted.defaultAgent
      : agents[0]!.id;
  const accessMode: AccessMode = isAccessMode(persisted.accessMode)
    ? persisted.accessMode
    : isAccessMode(env.LOOM_ACCESS_MODE)
      ? env.LOOM_ACCESS_MODE
      : DEFAULTS.accessMode;
  const webSearchEnabled =
    typeof persisted.webSearchEnabled === 'boolean'
      ? persisted.webSearchEnabled
      : !/^(0|false|off)$/i.test((env.LOOM_WEB_SEARCH_ENABLED ?? '').trim());
  const webSearchEndpoint =
    typeof persisted.webSearchEndpoint === 'string'
      ? persisted.webSearchEndpoint
      : nonEmpty(env.LOOM_WEB_SEARCH_ENDPOINT) ?? '';
  const fetchAllowlist =
    typeof persisted.fetchAllowlist === 'string'
      ? persisted.fetchAllowlist
      : nonEmpty(env.LOOM_FETCH_ALLOWLIST) ?? '';
  const classifierModel =
    typeof persisted.classifierModel === 'string'
      ? persisted.classifierModel
      : nonEmpty(env.LOOM_CLASSIFIER_MODEL) ?? '';
  const criticModel =
    typeof persisted.criticModel === 'string'
      ? persisted.criticModel
      : nonEmpty(env.LOOM_CRITIC_MODEL) ?? '';
  const explorerModel =
    typeof persisted.explorerModel === 'string'
      ? persisted.explorerModel
      : nonEmpty(env.LOOM_EXPLORER_MODEL) ?? '';
  const numericValue = (field: NumericSettingsField): number => {
    const value = persisted[field];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  };

  return {
    provider,
    modelVendor,
    mcpServers,
    agents,
    defaultAgent,
    accessMode,
    webSearchEnabled,
    webSearchEndpoint,
    fetchAllowlist,
    classifierModel,
    criticModel,
    explorerModel,
    modelInputPricePerMillion: numericValue('modelInputPricePerMillion'),
    modelOutputPricePerMillion: numericValue('modelOutputPricePerMillion'),
    quotaMaxTokens: numericValue('quotaMaxTokens'),
    quotaMaxToolCalls: numericValue('quotaMaxToolCalls'),
    quotaMaxDurationMs: numericValue('quotaMaxDurationMs'),
    approvalTimeoutMs:
      numericValue('approvalTimeoutMs') >= 1000 ? numericValue('approvalTimeoutMs') : 120_000,
    subagentMaxConcurrent:
      numericValue('subagentMaxConcurrent') > 0
        ? Math.min(16, Math.floor(numericValue('subagentMaxConcurrent')))
        : 2,
    subagentMaxSteps:
      numericValue('subagentMaxSteps') > 0
        ? Math.min(12, Math.floor(numericValue('subagentMaxSteps')))
        : 6,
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

type SettingsTextValues = Omit<PersistedSettings, KeyField | 'mcpServers' | 'agents' | 'defaultAgent' | 'accessMode'>;

function validateTextInput(raw: Record<string, unknown>): SettingsTextValues {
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
  return { provider, modelVendor, ...result } as SettingsTextValues;
}

export interface ValidatedSettingsUpdate {
  textValues: SettingsTextValues;
  clearKeys: KeyField[];
  newKeys: Partial<Record<KeyField, string>>;
  /** 未提供时保留既有 mcpServers。 */
  mcpServers?: McpServerEntry[];
  /** 未提供时保留既有智能体列表。 */
  agents?: AgentProfile[];
  /** 未提供时保留既有默认智能体。 */
  defaultAgent?: string;
  /** 未提供时保留既有访问权限模式。 */
  accessMode?: AccessMode;
  /** 未提供时保留既有 Web 搜索开关与配置。 */
  webSearchEnabled?: boolean;
  webSearchEndpoint?: string;
  fetchAllowlist?: string;
  classifierModel?: string;
  criticModel?: string;
  explorerModel?: string;
  /** 未提供时保留既有费用与配额配置。 */
  modelInputPricePerMillion?: number;
  modelOutputPricePerMillion?: number;
  quotaMaxTokens?: number;
  quotaMaxToolCalls?: number;
  quotaMaxDurationMs?: number;
  approvalTimeoutMs?: number;
  subagentMaxConcurrent?: number;
  subagentMaxSteps?: number;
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

  const agents = body.agents === undefined ? undefined : parseAgentProfiles(body.agents);
  let defaultAgent: string | undefined;
  if (body.defaultAgent !== undefined) {
    const value = typeof body.defaultAgent === 'string' ? body.defaultAgent.trim() : '';
    if (!AGENT_ID_PATTERN.test(value)) {
      throw new SettingsValidationError('defaultAgent 必须是有效的智能体 id');
    }
    if (agents && !agents.some((agent) => agent.id === value)) {
      throw new SettingsValidationError('defaultAgent 不在 agents 列表中');
    }
    defaultAgent = value;
  }

  let accessMode: AccessMode | undefined;
  if (body.accessMode !== undefined) {
    if (!isAccessMode(body.accessMode)) {
      throw new SettingsValidationError('accessMode 必须是 manual / auto / full');
    }
    accessMode = body.accessMode;
  }

  let webSearchEnabled: boolean | undefined;
  if (body.webSearchEnabled !== undefined) {
    if (typeof body.webSearchEnabled !== 'boolean') {
      throw new SettingsValidationError('webSearchEnabled 必须是布尔值');
    }
    webSearchEnabled = body.webSearchEnabled;
  }

  let webSearchEndpoint: string | undefined;
  if (body.webSearchEndpoint !== undefined) {
    if (typeof body.webSearchEndpoint !== 'string') {
      throw new SettingsValidationError('字段 webSearchEndpoint 必须是字符串');
    }
    const trimmed = body.webSearchEndpoint.trim();
    if (trimmed.length > MAX_OPTIONAL_TEXT_LENGTH) {
      throw new SettingsValidationError('字段 webSearchEndpoint 超过长度上限');
    }
    if (hasControlChar(trimmed)) {
      throw new SettingsValidationError('字段 webSearchEndpoint 包含非法控制字符');
    }
    if (trimmed.length > 0) {
      const probe = trimmed.replaceAll('{query}', 'test').replaceAll('{limit}', '5');
      validateUrlValue('字段 webSearchEndpoint', probe);
    }
    webSearchEndpoint = trimmed;
  }

  let fetchAllowlist: string | undefined;
  if (body.fetchAllowlist !== undefined) {
    if (typeof body.fetchAllowlist !== 'string') {
      throw new SettingsValidationError('字段 fetchAllowlist 必须是字符串');
    }
    const trimmed = body.fetchAllowlist.trim();
    if (trimmed.length > MAX_OPTIONAL_TEXT_LENGTH) {
      throw new SettingsValidationError('字段 fetchAllowlist 超过长度上限');
    }
    if (hasControlChar(trimmed)) {
      throw new SettingsValidationError('字段 fetchAllowlist 包含非法控制字符');
    }
    fetchAllowlist = trimmed;
  }

  const roleModels: Partial<Record<(typeof ROLE_MODEL_FIELDS)[number], string>> = {};
  for (const field of ROLE_MODEL_FIELDS) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'string') {
      throw new SettingsValidationError(`字段 ${field} 必须是字符串`);
    }
    const trimmed = (body[field] as string).trim();
    if (trimmed.length > MAX_TEXT_LENGTH) {
      throw new SettingsValidationError(`字段 ${field} 超过长度上限`);
    }
    if (hasControlChar(trimmed)) {
      throw new SettingsValidationError(`字段 ${field} 包含非法控制字符`);
    }
    roleModels[field] = trimmed;
  }

  const numeric: Partial<Record<NumericSettingsField, number>> = {};
  for (const field of NUMERIC_SETTINGS_FIELDS) {
    if (body[field] === undefined) continue;
    const value = body[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_NUMERIC_SETTING) {
      throw new SettingsValidationError(`字段 ${field} 必须是非负数字`);
    }
    numeric[field] = value;
  }

  return {
    textValues,
    clearKeys,
    newKeys,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(defaultAgent !== undefined ? { defaultAgent } : {}),
    ...(accessMode !== undefined ? { accessMode } : {}),
    ...(webSearchEnabled !== undefined ? { webSearchEnabled } : {}),
    ...(webSearchEndpoint !== undefined ? { webSearchEndpoint } : {}),
    ...(fetchAllowlist !== undefined ? { fetchAllowlist } : {}),
    ...roleModels,
    ...numeric,
  };
}

/** 纯函数：把校验后的更新合并到既有持久化设置（密钥留空保持原值）。 */
export function mergeSettingsUpdate(
  existing: PartialSettings,
  update: ValidatedSettingsUpdate,
): PartialSettings {
  const mcpServers = update.mcpServers === undefined ? existing.mcpServers ?? [] : update.mcpServers;
  const agents = update.agents === undefined ? existing.agents : update.agents;
  const merged: PartialSettings = {
    ...existing,
    ...update.textValues,
    mcpServers,
    ...(agents !== undefined ? { agents } : {}),
  };
  if (agents && agents.length > 0) {
    const requestedDefault = update.defaultAgent ?? existing.defaultAgent;
    merged.defaultAgent =
      requestedDefault && agents.some((agent) => agent.id === requestedDefault)
        ? requestedDefault
        : agents[0]!.id;
  } else if (update.defaultAgent !== undefined) {
    merged.defaultAgent = update.defaultAgent;
  }
  if (update.accessMode !== undefined) merged.accessMode = update.accessMode;
  if (update.webSearchEnabled !== undefined) merged.webSearchEnabled = update.webSearchEnabled;
  if (update.webSearchEndpoint !== undefined) merged.webSearchEndpoint = update.webSearchEndpoint;
  if (update.fetchAllowlist !== undefined) merged.fetchAllowlist = update.fetchAllowlist;
  for (const field of ROLE_MODEL_FIELDS) {
    if (update[field] !== undefined) merged[field] = update[field];
  }
  for (const field of NUMERIC_SETTINGS_FIELDS) {
    const value = update[field];
    if (value !== undefined) merged[field] = value;
  }
  for (const key of update.clearKeys) delete merged[key];
  for (const key of KEY_FIELDS) {
    const value = update.newKeys[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}
