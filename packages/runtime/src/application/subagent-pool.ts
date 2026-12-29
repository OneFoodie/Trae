import type { EventMap, EventType, ModelProvider, ToolResult } from '@loom/protocol';
import type { PatchEngine } from '@loom/patch';
import type { Sandbox } from '@loom/sandbox';
import type {
  CodeSearcher,
  LoadedSkill,
  SpawnAgentInput,
  ToolRegistry,
} from '@loom/tools';
import { parseSubagentPayload } from '../domain/harness/aggregation.ts';
import type { PolicyMode } from '../domain/policy.ts';
import type { ArtifactRepository } from '../domain/ports.ts';
import { resolveSubagentProfile } from '../domain/subagent-conclusion.ts';
import type { ApprovalHandler } from './contracts.ts';
import { runSubagent } from './subagent-runner.ts';

export interface SubagentPoolDeps {
  registry: ToolRegistry;
  sandbox: Sandbox;
  artifacts: ArtifactRepository;
  getProvider: () => ModelProvider;
  getSubagentProvider: () => ModelProvider | undefined;
  patch?: PatchEngine;
  search?: CodeSearcher;
  getPolicyMode: () => PolicyMode;
  getPlatform: () => NodeJS.Platform | undefined;
  approval: ApprovalHandler;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
}

export interface SubagentSpawnOptions {
  signal: AbortSignal;
  skills: ReadonlyMap<string, LoadedSkill>;
  /** 本轮预算授予的子代理步数上限（与池级上限取小）。 */
  maxStepsCap?: number;
  /** 影子仓库归因标签：透传到子代理内所有文件修改工具。 */
  patchTags?: readonly string[];
}

export interface SubagentPoolLimits {
  maxConcurrent?: number;
  maxSteps?: number;
}

/**
 * 子代理并发池（F-21）：统一管理并发信号量、步数预算、审批与轨迹事件。
 * 主会话 spawn_agent 与后续工作流节点共用同一实例，确保全局并发额度一致。
 */
export class SubagentPool {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private maxConcurrent = 2;
  private maxSteps = 6;

  constructor(
    private readonly deps: SubagentPoolDeps,
    limits: SubagentPoolLimits = {},
  ) {
    this.setLimits(limits);
  }

  setLimits(limits: SubagentPoolLimits): void {
    if (limits.maxConcurrent !== undefined) {
      this.maxConcurrent = Math.max(1, Math.min(16, Math.floor(limits.maxConcurrent)));
    }
    if (limits.maxSteps !== undefined) {
      this.maxSteps = Math.max(1, Math.min(12, Math.floor(limits.maxSteps)));
    }
  }

  private async acquire(): Promise<void> {
    const limit = Math.max(1, this.maxConcurrent);
    if (this.active < limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async spawn(input: SpawnAgentInput, opts: SubagentSpawnOptions): Promise<ToolResult> {
    const deps = this.deps;
    const id = `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const profile = resolveSubagentProfile({
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    });
    const budgetMax = Math.max(1, this.maxSteps);
    const requested = input.maxSteps !== undefined ? Math.floor(input.maxSteps) : undefined;
    const baseMaxSteps =
      requested !== undefined
        ? Math.min(budgetMax, Math.max(1, requested))
        : profile.mode === 'readonly'
          ? Math.min(budgetMax, 4)
          : budgetMax;
    const maxSteps =
      opts.maxStepsCap !== undefined
        ? Math.min(baseMaxSteps, Math.max(1, Math.floor(opts.maxStepsCap)))
        : baseMaxSteps;
    deps.emit('subagent.start', {
      id,
      kind: profile.kind,
      task: input.task.slice(0, 200),
      maxSteps,
    });
    let steps = 0;
    await this.acquire();
    try {
      const result = await runSubagent(
        {
          registry: deps.registry,
          sandbox: deps.sandbox,
          artifacts: deps.artifacts,
          provider: deps.getProvider(),
          ...(deps.getSubagentProvider() ? { subagentProvider: deps.getSubagentProvider() } : {}),
          ...(deps.patch ? { patch: deps.patch } : {}),
          ...(deps.search ? { search: deps.search } : {}),
          policyMode: deps.getPolicyMode(),
          ...(deps.getPlatform() ? { platform: deps.getPlatform() } : {}),
          skills: opts.skills,
          ...(opts.patchTags && opts.patchTags.length > 0
            ? { patchTags: [...opts.patchTags] }
            : {}),
          approval: deps.approval,
          onStep: (step) => {
            steps = Math.max(steps, step);
          },
          onThinking: (delta) => {
            if (delta.length > 0) {
              deps.emit('subagent.thinking', { id, kind: profile.kind, delta });
            }
          },
          onToolStart: (info) => {
            deps.emit('subagent.tool.start', {
              id,
              kind: profile.kind,
              callId: info.callId,
              tool: info.tool,
              input: info.input,
            });
          },
          onTool: (info) => {
            deps.emit('subagent.tool', {
              id,
              kind: profile.kind,
              callId: info.callId,
              tool: info.tool,
              input: info.input,
              ok: info.ok,
              summary: info.summary.slice(0, 200),
            });
            for (const change of info.changes ?? []) {
              if (change.hunks.length === 0) continue;
              deps.emit('edit.proposed', {
                callId: info.callId || `subagent:${id}`,
                file: change.path,
                beforeHash: change.beforeHash,
                afterHash: change.afterHash,
                hunks: change.hunks,
              });
            }
          },
        },
        { ...input, mode: profile.mode, kind: profile.kind, maxSteps },
        opts.signal,
      );
      const textBlock = result.content.find((block) => block.type === 'text') as
        | { type: 'text'; text?: string }
        | undefined;
      const parsed = parseSubagentPayload(textBlock?.text);
      deps.emit('subagent.finished', {
        id,
        kind: profile.kind,
        ok: result.ok,
        summary: parsed.summary ?? result.summary,
        steps,
        findings: parsed.findings,
        risks: parsed.risks,
      });
      return result;
    } catch (err) {
      deps.emit('subagent.finished', {
        id,
        kind: profile.kind,
        ok: false,
        summary: err instanceof Error ? err.message : String(err),
        steps,
        findings: [],
        risks: [],
      });
      throw err;
    } finally {
      this.release();
    }
  }
}
