import { CONTRACT_V1 } from './contract-v1.ts';
import { CONTRACT_V2 } from './contract-v2.ts';
import { CONTRACT_V3 } from './contract-v3.ts';

export interface PromptContract {
  version: string;
  description: string;
  contract: string;
}

export const PROMPT_VERSIONS: Record<string, PromptContract> = {
  v1: {
    version: 'v1',
    description: '基线系统契约',
    contract: CONTRACT_V1,
  },
  v2: {
    version: 'v2',
    description: '补充 glob/search_code 定位与编辑前确认最新内容约束',
    contract: CONTRACT_V2,
  },
  v3: {
    version: 'v3',
    description: '对齐 Trae 技能与证据链思考逻辑：按需 skill 加载、候选方案/风险/锚点证据',
    contract: CONTRACT_V3,
  },
};

export const DEFAULT_PROMPT_VERSION = 'v3';

export function resolvePromptContract(version?: string): PromptContract {
  if (version && PROMPT_VERSIONS[version]) return PROMPT_VERSIONS[version]!;
  return PROMPT_VERSIONS[DEFAULT_PROMPT_VERSION]!;
}

export { CONTRACT_V1, CONTRACT_V2, CONTRACT_V3 };
