import type { Usage } from '@loom/protocol';
import type { LoadedSkill, SpawnAgentInput } from '@loom/tools';
import { parseSubagentPayload } from '../../domain/harness/aggregation.ts';
import type { WorkflowAgentProfile } from '../../domain/harness/workflow/definition.ts';
import type { WorkflowMapItemState } from '../../domain/harness/workflow/state.ts';
import type { SubagentPool } from '../subagent-pool.ts';

/** 工作流节点执行请求：调度器完成模板渲染/输入解析后交给执行器。 */
export interface WorkflowAgentRequest {
  runId: string;
  workflowId: string;
  nodeId: string;
  nodeType: 'agent' | 'map';
  attempt: number;
  generation: number;
  task: string;
  item?: unknown;
  index?: number;
  profile?: WorkflowAgentProfile;
  mode?: 'readonly' | 'general';
  paths?: readonly string[];
  maxSteps?: number;
  feedback?: string;
  /** 影子仓库归因标签（runId:nodeId:attempt 与 runId:nodeId）。 */
  tag: string;
  signal?: AbortSignal;
  skills?: ReadonlyMap<string, LoadedSkill>;
}

export interface WorkflowAgentResult {
  ok: boolean;
  output?: string;
  error?: string;
  usage?: Usage;
  steps?: number;
  /** map 节点项级状态（由调度器执行 map 时填充）。 */
  items?: WorkflowMapItemState[];
}

/** 应用端口：工作流节点执行器（可替换为真实子代理或测试桩）。 */
export interface WorkflowNodeExecutor {
  execute(request: WorkflowAgentRequest): Promise<WorkflowAgentResult>;
}

export interface WorkflowNodeRunnerDeps {
  subagentPool: SubagentPool;
}

/**
 * 默认节点执行器：复用 SubagentPool 的配置/并发/预算与审批，按节点类型驱动子代理，
 * 并通过 patchTags 把本次执行的文件修改归因到 `runId:nodeId:attempt`。
 */
export class WorkflowNodeRunner implements WorkflowNodeExecutor {
  constructor(private readonly deps: WorkflowNodeRunnerDeps) {}

  async execute(request: WorkflowAgentRequest): Promise<WorkflowAgentResult> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (request.signal?.aborted) controller.abort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const task = request.feedback
        ? `${request.task}\n\n[上次执行反馈]\n${request.feedback}`
        : request.task;
      const input: SpawnAgentInput = {
        task,
        ...(request.profile ? { kind: request.profile } : {}),
        ...(request.mode ? { mode: request.mode } : {}),
        ...(request.paths && request.paths.length > 0 ? { paths: [...request.paths] } : {}),
        ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
      };
      const result = await this.deps.subagentPool.spawn(input, {
        signal: controller.signal,
        skills: request.skills ?? new Map<string, LoadedSkill>(),
        ...(request.maxSteps !== undefined ? { maxStepsCap: request.maxSteps } : {}),
        patchTags: [request.tag, `${request.runId}:${request.nodeId}`],
      });
      const textBlock = result.content.find((block) => block.type === 'text') as
        | { type: 'text'; text?: string }
        | undefined;
      const parsed = parseSubagentPayload(textBlock?.text);
      const output = parsed.summary ?? result.summary;
      if (!result.ok) {
        return { ok: false, error: result.summary };
      }
      // 子代理结果不携带真实 token 计数，按输出字节估算消耗作为预算口径。
      const estimatedTokens = Math.max(1, Math.ceil(result.metrics.bytes / 4));
      return {
        ok: true,
        output,
        usage: { inputTokens: 0, outputTokens: estimatedTokens },
        steps: 1,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
