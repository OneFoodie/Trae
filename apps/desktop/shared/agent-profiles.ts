/** 智能体配置：常规预设与自定义智能体共用同一结构，所有智能体均具备完整开发能力。 */

export interface AgentProfile {
  /** 稳定唯一标识（仅允许字母、数字、下划线、连字符）。 */
  id: string;
  name: string;
  description: string;
  /** 可选附加指令：留空时不做任何额外处理（默认开发模式即为空）。 */
  instruction: string;
  /** F-20 可选模型名覆盖：留空时继承全局模型，填写后该智能体任务使用指定模型。 */
  model?: string;
}

export const DEFAULT_AGENT_ID = 'development';
export const MAX_AGENTS = 20;
export const AGENT_NAME_MAX_LENGTH = 40;
export const AGENT_DESCRIPTION_MAX_LENGTH = 200;
export const AGENT_INSTRUCTION_MAX_LENGTH = 8000;

export const DEFAULT_AGENTS: AgentProfile[] = [
  {
    id: 'development',
    name: '开发',
    description: '默认开发模式：完整读写与命令执行能力，不附加额外指令',
    instruction: '',
  },
  {
    id: 'review',
    name: '代码审查',
    description: '聚焦代码审查：检查正确性、边界条件与风险',
    instruction:
      '请以代码审查者视角审查相关代码：优先指出正确性、边界条件、安全与可维护性问题，并给出具体可执行的修改建议。',
  },
  {
    id: 'debug',
    name: '调试',
    description: '定位问题根因并给出最小修复',
    instruction:
      '请先复现并定位问题的根本原因，再以最小改动修复，并说明验证方式。',
  },
  {
    id: 'docs',
    name: '文档',
    description: '梳理结构并编写清晰的说明文档',
    instruction:
      '请以清晰、简洁的结构编写或完善文档，突出使用方式、边界与示例。',
  },
];

export function cloneDefaultAgents(): AgentProfile[] {
  return DEFAULT_AGENTS.map((agent) => ({ ...agent }));
}
