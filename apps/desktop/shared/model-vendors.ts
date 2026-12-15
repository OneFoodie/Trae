export type VendorId =
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'moonshot'
  | 'qwen'
  | 'zhipu'
  | 'siliconflow'
  | 'custom';

export interface VendorModel {
  id: string;
  label: string;
}

export interface ModelVendor {
  id: VendorId;
  label: string;
  baseUrl: string;
  models: VendorModel[];
  defaultModel: string;
  apiKeyHint: string;
}

/** DeepSeek 官方当前推荐模型（2026-12 官网模型页：deepseek-flash / deepseek-v4-pro）。 */
export const DEFAULT_SUMMARY_MODEL = 'deepseek-flash';

export const MODEL_VENDORS: readonly ModelVendor[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek（默认）',
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      { id: 'deepseek-flash', label: 'deepseek-flash（DeepSeek-V4.1-Flash，1M 上下文，支持思考）' },
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro（DeepSeek-V4-Pro，1M 上下文）' },
    ],
    defaultModel: 'deepseek-flash',
    apiKeyHint: '在 DeepSeek 开放平台创建 API Key（platform.deepseek.com）',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      { id: 'gpt-4o-mini', label: 'gpt-4o-mini' },
      { id: 'gpt-4o', label: 'gpt-4o' },
      { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
      { id: 'gpt-4.1', label: 'gpt-4.1' },
    ],
    defaultModel: 'gpt-4o-mini',
    apiKeyHint: '在 OpenAI 平台创建 API Key（platform.openai.com）',
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    models: [
      { id: 'claude-sonnet-4-20250514', label: 'claude-sonnet-4-20250514' },
      { id: 'claude-opus-4-20250514', label: 'claude-opus-4-20250514' },
      { id: 'claude-3-5-haiku-20241022', label: 'claude-3-5-haiku-20241022' },
    ],
    defaultModel: 'claude-sonnet-4-20250514',
    apiKeyHint: '在 Anthropic Console 创建 API Key（console.anthropic.com）',
  },
  {
    id: 'moonshot',
    label: 'Moonshot（Kimi）',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [
      { id: 'kimi-latest', label: 'kimi-latest' },
      { id: 'moonshot-v1-8k', label: 'moonshot-v1-8k' },
      { id: 'moonshot-v1-32k', label: 'moonshot-v1-32k' },
      { id: 'moonshot-v1-128k', label: 'moonshot-v1-128k' },
    ],
    defaultModel: 'kimi-latest',
    apiKeyHint: '在 Moonshot 开放平台创建 API Key（platform.moonshot.cn）',
  },
  {
    id: 'qwen',
    label: '通义千问（DashScope）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { id: 'qwen-plus', label: 'qwen-plus' },
      { id: 'qwen-max', label: 'qwen-max' },
      { id: 'qwen-turbo', label: 'qwen-turbo' },
    ],
    defaultModel: 'qwen-plus',
    apiKeyHint: '在阿里云百炼控制台创建 API Key（bailian.console.aliyun.com）',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [
      { id: 'glm-4-plus', label: 'glm-4-plus' },
      { id: 'glm-4-flash', label: 'glm-4-flash' },
      { id: 'glm-4-long', label: 'glm-4-long' },
    ],
    defaultModel: 'glm-4-plus',
    apiKeyHint: '在智谱开放平台创建 API Key（open.bigmodel.cn）',
  },
  {
    id: 'siliconflow',
    label: '硅基流动（SiliconFlow）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [
      { id: 'deepseek-ai/DeepSeek-V3', label: 'deepseek-ai/DeepSeek-V3' },
      { id: 'deepseek-ai/DeepSeek-R1', label: 'deepseek-ai/DeepSeek-R1' },
      { id: 'Qwen/Qwen2.5-72B-Instruct', label: 'Qwen/Qwen2.5-72B-Instruct' },
    ],
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    apiKeyHint: '在硅基流动控制台创建 API Key（cloud.siliconflow.cn）',
  },
  {
    id: 'custom',
    label: '自定义（OpenAI 兼容）',
    baseUrl: '',
    models: [],
    defaultModel: '',
    apiKeyHint: '填写兼容 OpenAI Chat Completions 协议的服务地址、模型名与 API Key',
  },
];

export const DEFAULT_VENDOR: VendorId = 'deepseek';

/** 官方已弃用的 DeepSeek 旧模型名映射（2026-07-24 退役），用于迁移本地旧配置。 */
export const LEGACY_DEEPSEEK_MODEL_ALIASES: Readonly<Record<string, string>> = {
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
};

/** 按厂商归一模型名：DeepSeek 旧模型名自动迁移到官网当前可用模型。 */
export function normalizeModelNameForVendor(vendor: VendorId, model: string): string {
  if (vendor !== 'deepseek') return model;
  return LEGACY_DEEPSEEK_MODEL_ALIASES[model] ?? model;
}

/** 针对使用 DeepSeek 官方地址的摘要/重排模型，也迁移旧模型名。 */
export function normalizeDeepSeekLegacyModel(model: string, baseUrl: string): string {
  const alias = LEGACY_DEEPSEEK_MODEL_ALIASES[model];
  if (!alias) return model;
  if (!/deepseek/i.test(baseUrl)) return model;
  return alias;
}

const VENDOR_IDS = new Set<string>(MODEL_VENDORS.map((vendor) => vendor.id));

export function isVendorId(value: unknown): value is VendorId {
  return typeof value === 'string' && VENDOR_IDS.has(value);
}

export function findVendor(id: VendorId): ModelVendor {
  return MODEL_VENDORS.find((vendor) => vendor.id === id) ?? MODEL_VENDORS[0]!;
}

function normalizeUrl(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, '');
}

/** 根据 Base URL 推断厂商；不匹配任何官方地址时归为自定义。 */
export function inferVendor(baseUrl: string): VendorId {
  const normalized = normalizeUrl(baseUrl);
  if (normalized.length === 0) return DEFAULT_VENDOR;
  for (const vendor of MODEL_VENDORS) {
    if (vendor.id !== 'custom' && normalizeUrl(vendor.baseUrl) === normalized) return vendor.id;
  }
  if (normalized.includes('deepseek')) return 'deepseek';
  if (normalized.includes('openai.com')) return 'openai';
  if (normalized.includes('anthropic')) return 'anthropic';
  if (normalized.includes('moonshot')) return 'moonshot';
  if (normalized.includes('dashscope') || normalized.includes('aliyuncs')) return 'qwen';
  if (normalized.includes('bigmodel.cn')) return 'zhipu';
  if (normalized.includes('siliconflow')) return 'siliconflow';
  return 'custom';
}
