/** Agent 运行模式：Agent 默认完整能力；Chat 只读解释；Builder 直接落地实现。 */
export type AgentMode = 'Agent' | 'Chat' | 'Builder';

export const AGENT_MODES: readonly AgentMode[] = ['Agent', 'Chat', 'Builder'];

export function normalizeAgentMode(raw: unknown): AgentMode {
  return raw === 'Chat' || raw === 'Builder' || raw === 'Agent' ? raw : 'Agent';
}

/** Chat 模式仅允许只读类工具（task_todo / tool_search 除外在运行时侧处理）。 */
export function isReadOnlyMode(mode: AgentMode): boolean {
  return mode === 'Chat';
}

/** 为有效提示词注入模式指令；不改变用户消息原文与展示文本。 */
export function applyModeDirective(prompt: string, mode: AgentMode): string {
  if (mode === 'Builder') {
    return `[运行模式：Builder]\n请直接落地实现用户需求：优先修改代码并运行必要校验，减少寒暄与重复确认，完成后简要汇报改动与验证结果。\n\n${prompt}`;
  }
  if (mode === 'Chat') {
    return `[运行模式：Chat（只读）]\n当前为只读对话模式：只进行阅读、检索、解释与分析，禁止修改文件、执行命令或发起网络请求。如果用户要求改动，请说明需要切换到 Agent 或 Builder 模式。\n\n${prompt}`;
  }
  return prompt;
}
