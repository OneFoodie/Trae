import type { ModelCapabilities } from '@loom/protocol';

export const DEFAULT_CAPABILITIES: ModelCapabilities = {
  nativeTools: true,
  parallelTools: true,
  promptCache: true,
  longContext: true,
  vision: false,
  thinking: false,
  streaming: true,
  jsonMode: true,
  maxContextTokens: 128_000,
};

interface CapabilityRule {
  pattern: RegExp;
  patch: Partial<ModelCapabilities>;
}

const RULES: readonly CapabilityRule[] = [
  {
    // DeepSeek 官网当前模型：deepseek-flash / deepseek-v4-pro（1M 上下文）。
    pattern: /^deepseek-flash$/i,
    patch: {
      nativeTools: true,
      parallelTools: true,
      promptCache: true,
      longContext: true,
      vision: true,
      thinking: true,
      streaming: true,
      jsonMode: true,
      maxContextTokens: 1_000_000,
    },
  },
  {
    pattern: /^deepseek-v4-pro$/i,
    patch: {
      nativeTools: true,
      parallelTools: true,
      promptCache: true,
      longContext: true,
      vision: false,
      thinking: true,
      streaming: true,
      jsonMode: true,
      maxContextTokens: 1_000_000,
    },
  },
  {
    pattern: /deepseek-(?:chat|v3)/i,
    patch: { nativeTools: true, parallelTools: false, promptCache: true, longContext: true, thinking: false, maxContextTokens: 128_000 },
  },
  {
    pattern: /deepseek-(?:reasoner|r1)/i,
    patch: { nativeTools: true, parallelTools: false, promptCache: true, longContext: true, thinking: true, maxContextTokens: 128_000 },
  },
  {
    pattern: /gpt-4o-mini/i,
    patch: { longContext: true, thinking: false, vision: true, maxContextTokens: 128_000 },
  },
  {
    pattern: /gpt-4\.1-mini/i,
    patch: { longContext: true, thinking: false, vision: true, maxContextTokens: 128_000 },
  },
  {
    pattern: /gpt-4o|gpt-4\.1|o3-mini|o4-mini/i,
    patch: { longContext: true, thinking: true, vision: true, maxContextTokens: 128_000 },
  },
  {
    pattern: /^claude/i,
    patch: {
      nativeTools: true,
      parallelTools: true,
      promptCache: true,
      longContext: true,
      vision: true,
      thinking: true,
      maxContextTokens: 200_000,
    },
  },
  {
    pattern: /moonshot-v1-(?:8k|32k)/i,
    patch: { longContext: false, maxContextTokens: 32_000, promptCache: false },
  },
  {
    pattern: /qwen-(?:turbo|plus)/i,
    patch: { longContext: true, maxContextTokens: 128_000, thinking: false },
  },
  {
    pattern: /glm-4-flash/i,
    patch: { longContext: false, maxContextTokens: 32_000, thinking: false },
  },
  {
    pattern: /glm-4/i,
    patch: { longContext: true, maxContextTokens: 128_000 },
  },
];

/** 根据模型名与协议解析能力表；未命中时返回保守默认值。 */
export function resolveModelCapabilities(model: string, protocol: 'openai' | 'anthropic' | string = 'openai'): ModelCapabilities {
  const caps: ModelCapabilities = { ...DEFAULT_CAPABILITIES };
  if (protocol === 'anthropic') {
    Object.assign(caps, {
      nativeTools: true,
      parallelTools: true,
      promptCache: true,
      longContext: true,
      vision: true,
      thinking: true,
      maxContextTokens: 200_000,
    });
  }
  const rules = [...RULES].sort((a, b) => b.pattern.source.length - a.pattern.source.length);
  for (const rule of rules) {
    if (rule.pattern.test(model)) {
      Object.assign(caps, rule.patch);
      break;
    }
  }
  return caps;
}

/** 能力缺口的降级建议（用于调度与 UI 提示）。 */
export function describeCapabilityDegradations(caps: ModelCapabilities): string[] {
  const notes: string[] = [];
  if (!caps.nativeTools) notes.push('不支持原生工具调用：退化为文本 DSL 解析');
  if (!caps.parallelTools) notes.push('不支持并行工具调用：按串行执行');
  if (!caps.promptCache) notes.push('不支持前缀缓存：加大上下文压缩力度');
  if (!caps.longContext) notes.push('非长上下文模型：更早触发压缩');
  if (!caps.vision) notes.push('不支持图片输入：需改用文本描述');
  if (!caps.streaming) notes.push('不支持流式输出：退化为一次性返回');
  if (!caps.jsonMode) notes.push('不支持 JSON 模式：使用 JSON 修复容错链');
  return notes;
}
