import type {
  EventMap,
  EventType,
  ModelMessage,
  TodoItem,
  ToolCall,
  ToolResult,
  Usage,
} from '@loom/protocol';
import type { PatchEngine } from '@loom/patch';
import type { Sandbox, Workspace } from '@loom/sandbox';
import type {
  AskUserInput,
  CodeSearcher,
  LoadedSkill,
  McpManager,
  RunWorkflowInput,
  SkillCatalogItem,
  SpawnAgentInput,
  ToolContext,
  ToolRegistry,
  ToolSearchEntry,
  WorkflowControlInput,
  WorkflowToolResult,
} from '@loom/tools';
import type { CheckpointStatus, PendingToolCall } from '../../domain/checkpoint.ts';
import {
  aggregateSubagentOutcomes,
  groupFindingsByFile,
  parseSubagentPayload,
  type SubagentAggregateItem,
} from '../../domain/harness/aggregation.ts';
import type { ArtifactRepository } from '../../domain/ports.ts';
import type { QuotaLedger } from '../../domain/quota.ts';
import type { ProcessedToolResult } from '../contracts.ts';
import type { ToolExecutionService } from '../tool-executor.ts';
import type { TurnState } from './turn-host.ts';

export interface ToolContextInput {
  workspace: Workspace;
  sandbox: Sandbox;
  artifacts: ArtifactRepository;
  patch: PatchEngine;
  search: CodeSearcher;
  spawnAgent: (input: SpawnAgentInput) => Promise<ToolResult>;
  askUser: (input: AskUserInput) => Promise<string | null>;
  skills: ReadonlyMap<string, LoadedSkill>;
  webSearchConfig: { endpoint?: string; allowlist?: string };
  registry: ToolRegistry;
  getMcpManager: () => McpManager | undefined;
  activatedTools: Set<string>;
  signal: AbortSignal;
  setTodo: (items: TodoItem[]) => void;
  runWorkflow?: (input: RunWorkflowInput) => Promise<WorkflowToolResult>;
  workflowControl?: (input: WorkflowControlInput) => Promise<WorkflowToolResult>;
}

/** 组装单轮工具上下文：工作区能力、技能目录、联网配置、MCP 与按需工具发现。 */
export function createToolContext(input: ToolContextInput): ToolContext {
  const skillCatalog: SkillCatalogItem[] = [...input.skills.values()].map((skill) => ({
    name: skill.name,
    description: skill.description,
  }));
  return {
    workspace: input.workspace,
    sandbox: input.sandbox,
    artifacts: input.artifacts,
    patch: input.patch,
    search: input.search,
    spawnAgent: input.spawnAgent,
    askUser: input.askUser,
    ...(input.runWorkflow ? { runWorkflow: input.runWorkflow } : {}),
    ...(input.workflowControl ? { workflowControl: input.workflowControl } : {}),
    listSkills: () => skillCatalog,
    loadSkill: async (name) => input.skills.get(name) ?? null,
    webSearch: input.webSearchConfig,
    toolSearch: async (query) => {
      const results: ToolSearchEntry[] = [];
      for (const def of input.registry.searchDeferred(query)) {
        input.activatedTools.add(def.name);
        results.push({
          name: def.name,
          title: def.title,
          description: def.description,
          inputSchema: def.inputSchema,
          kind: 'builtin',
        });
      }
      const mcpManager = input.getMcpManager();
      if (mcpManager) {
        const mcpTools = mcpManager.search(query);
        if (mcpTools.length > 0) input.activatedTools.add('mcp_call');
        for (const tool of mcpTools) {
          results.push({
            name: `mcp:${tool.server}/${tool.name}`,
            title: `MCP ${tool.server}/${tool.name}`,
            description: tool.description,
            inputSchema: tool.inputSchema,
            kind: 'mcp',
            server: tool.server,
            tool: tool.name,
          });
        }
      }
      return results;
    },
    mcpCall: async (server, tool, args) => {
      const mcpManager = input.getMcpManager();
      return mcpManager
        ? mcpManager.callTool(server, tool, args)
        : { ok: false, text: '当前会话未配置 MCP 服务器' };
    },
    signal: input.signal,
    setTodo: input.setTodo,
  };
}

export interface ActionHost {
  getHistory(): ModelMessage[];
  getToolExecutor(): ToolExecutionService;
  getSessionToolCalls(): number;
  setSessionToolCalls(count: number): void;
  recordConsumption(delta: Partial<QuotaLedger>): void;
  saveCheckpoint(status: CheckpointStatus, localUsage: Usage, openCalls: PendingToolCall[]): void;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
}

/** 配额超限时统一拒绝本轮工具调用：写入错误观察并发出 QUOTA_EXCEEDED 事件。 */
export function rejectCallsForQuota(
  host: Pick<ActionHost, 'getHistory' | 'getToolExecutor' | 'emit'>,
  calls: readonly ToolCall[],
  reason: string,
): void {
  for (const call of calls) {
    const processed = host.getToolExecutor().processRejectedCall(call, `配额超限，未执行: ${reason}`);
    host.getHistory().push({
      role: 'tool',
      toolCallId: call.callId,
      name: call.tool,
      content: processed.observation,
    });
  }
  host.emit('error', { code: 'QUOTA_EXCEEDED', message: reason, retryable: false });
}

/**
 * F-21 多子代理结果汇总与冲突检测：同一文件出现不同结论时标记冲突并注入主代理提示。
 */
export function aggregateSubagentRound(
  host: Pick<ActionHost, 'getHistory' | 'emit'>,
  calls: readonly ToolCall[],
  results: ReadonlyMap<string, ProcessedToolResult>,
): void {
  const subagentCalls = calls.filter((call) => call.tool === 'spawn_agent');
  if (subagentCalls.length < 2) return;
  const perAgent: SubagentAggregateItem[] = [];
  for (const call of subagentCalls) {
    const processed = results.get(call.callId);
    if (!processed || !processed.result.ok) continue;
    const textBlock = processed.result.content.find((block) => block.type === 'text') as
      | { type: 'text'; text?: string }
      | undefined;
    const parsed = parseSubagentPayload(textBlock?.text);
    perAgent.push({
      summary: parsed.summary ?? processed.result.summary,
      files: groupFindingsByFile(parsed.findings),
    });
  }
  if (perAgent.length === 0) return;
  const aggregate = aggregateSubagentOutcomes(perAgent);
  host.emit('subagent.aggregate', {
    count: aggregate.count,
    summary: aggregate.summary,
    conflicts: aggregate.conflicts,
    resolution: aggregate.resolution,
  });
  if (aggregate.conflicts.length > 0) {
    host.getHistory().push({
      role: 'system',
      content: `[多代理冲突] 以下文件存在不同判断：${aggregate.conflicts.join('；')}。请先核对相关文件与证据，再决定采纳哪一结论或继续修改，不要盲目依赖单一子代理结果。`,
    });
  }
}

export interface ToolRoundInput {
  calls: ToolCall[];
  toolCtx: ToolContext;
  signal: AbortSignal;
  usage: Usage;
  state: TurnState;
}

/**
 * 工具执行阶段：统计调用数 → 持久化待执行调用 → 执行 → 写入观察历史 → 清空待执行 → 聚合子代理结果。
 */
export async function processToolRound(
  host: ActionHost,
  input: ToolRoundInput,
): Promise<Map<string, ProcessedToolResult>> {
  host.setSessionToolCalls(host.getSessionToolCalls() + input.calls.length);
  host.recordConsumption({ toolCalls: input.calls.length });

  input.state.openCalls = await host.getToolExecutor().buildPendingCalls(input.calls);
  host.saveCheckpoint('running', input.usage, input.state.openCalls);
  const results = await host.getToolExecutor().processToolCalls(
    input.calls,
    input.toolCtx,
    input.signal,
  );
  for (const call of input.calls) {
    const processed = results.get(call.callId);
    if (!processed) continue;
    host.getHistory().push({
      role: 'tool',
      toolCallId: call.callId,
      name: call.tool,
      content: processed.observation,
    });
  }
  input.state.openCalls = [];
  host.saveCheckpoint('running', input.usage, input.state.openCalls);

  aggregateSubagentRound(host, input.calls, results);
  return results;
}
