import type { ModelMessage, ModelProvider, ToolCall, ToolResult } from '@loom/protocol';
import { wrapUntrusted } from '@loom/context';
import type { PatchEngine } from '@loom/patch';
import type { Sandbox } from '@loom/sandbox';
import {
  toModelSpec,
  type CodeSearcher,
  type LoadedSkill,
  type SpawnAgentInput,
  type ToolContext,
  type ToolRegistry,
} from '@loom/tools';
import { evaluateToolCall, type PolicyMode } from '../domain/policy.ts';
import {
  GENERAL_SUBAGENT_SYSTEM_PROMPT,
  parseSubagentConclusion,
  SUBAGENT_SYSTEM_PROMPT,
} from '../domain/subagent-conclusion.ts';
import type { ArtifactRepository } from '../domain/ports.ts';
import type { ApprovalHandler } from './contracts.ts';

export interface SubagentRunnerDeps {
  registry: ToolRegistry;
  sandbox: Sandbox;
  artifacts: ArtifactRepository;
  provider: ModelProvider;
  subagentProvider?: ModelProvider;
  patch?: PatchEngine;
  search?: CodeSearcher;
  approval?: ApprovalHandler;
  policyMode?: PolicyMode;
  platform?: NodeJS.Platform;
  skills?: ReadonlyMap<string, LoadedSkill>;
}

function errorToolResult(summary: string): ToolResult {
  return {
    ok: false,
    summary,
    content: [],
    retryable: false,
    metrics: { ms: 0, bytes: 0, truncated: false },
  };
}

/** 子代理执行器：readonly 仅开放只读工具；general 开放读写/执行工具并遵守主会话策略与审批。 */
export async function runSubagent(
  deps: SubagentRunnerDeps,
  input: SpawnAgentInput,
  signal: AbortSignal,
): Promise<ToolResult> {
  const startedAt = Date.now();
  const task = input.task.trim();
  const general = input.mode !== 'readonly';
  const maxSteps = Math.min(8, Math.max(1, input.maxSteps ?? (general ? 6 : 4)));
  const provider = deps.subagentProvider ?? deps.provider;
  const excluded = new Set(['spawn_agent', 'ask_user', 'tool_search', 'mcp_call']);
  const defs = deps.registry.all().filter((def) => {
    if (excluded.has(def.name)) return false;
    if (def.name === 'skill' && !deps.skills) return false;
    return general ? true : def.sideEffect === 'read';
  });
  const allowed = new Set(defs.map((def) => def.name));
  const specs = defs.map(toModelSpec);
  const messages: ModelMessage[] = [
    { role: 'system', content: general ? GENERAL_SUBAGENT_SYSTEM_PROMPT : SUBAGENT_SYSTEM_PROMPT },
    {
      role: 'user',
      content:
        input.paths && input.paths.length > 0
          ? `${task}\n限定目录: ${input.paths.join(', ')}`
          : task,
    },
  ];
  const baseCtx: ToolContext = {
    workspace: deps.sandbox.workspace,
    sandbox: deps.sandbox,
    artifacts: deps.artifacts,
    ...(deps.patch ? { patch: deps.patch } : {}),
    ...(deps.search ? { search: deps.search } : {}),
    ...(deps.skills
      ? {
          listSkills: () =>
            [...deps.skills!.values()].map((skill) => ({
              name: skill.name,
              description: skill.description,
            })),
          loadSkill: async (name: string) => deps.skills!.get(name) ?? null,
        }
      : {}),
    signal,
  };
  const executeCall = async (call: ToolCall): Promise<ToolResult> => {
    if (!allowed.has(call.tool)) {
      return errorToolResult(
        general
          ? `子代理不允许工具: ${call.tool}`
          : `子代理只允许只读工具，已拒绝: ${call.tool}`,
      );
    }
    if (general) {
      const def = deps.registry.get(call.tool);
      if (def) {
        const policy = evaluateToolCall(def, call.input, {
          ...(deps.platform ? { platform: deps.platform } : {}),
          ...(deps.policyMode ? { mode: deps.policyMode } : {}),
        });
        if (policy.decision === 'deny') return errorToolResult(`策略拒绝: ${policy.reason}`);
        if (policy.decision === 'ask') {
          if (!deps.approval) return errorToolResult(`需要审批的操作在子代理中被拒绝: ${policy.reason}`);
          let approved = false;
          try {
            const response = await deps.approval({
              callId: `subagent:${call.callId}`,
              tool: call.tool,
              input: call.input,
              reason: policy.reason,
            });
            approved = typeof response === 'boolean' ? response : response.approved;
          } catch {
            approved = false;
          }
          if (!approved) return errorToolResult(`审批被拒绝: ${policy.reason}`);
        }
      }
    }
    return deps.registry.execute(call.tool, call.input, {
      ...baseCtx,
      toolCallId: call.callId,
    });
  };
  let finalText = '';
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (signal.aborted) break;
      const calls: ToolCall[] = [];
      let text = '';
      for await (const event of provider.infer({ messages, tools: specs, signal })) {
        if (event.type === 'text') text += event.delta;
        else if (event.type === 'tool_use') calls.push(event.call);
      }
      if (text.length > 0 || calls.length > 0) {
        const assistantMsg: ModelMessage = { role: 'assistant', content: text };
        if (calls.length > 0) assistantMsg.toolCalls = calls;
        messages.push(assistantMsg);
      }
      finalText = text;
      if (calls.length === 0) break;
      const results = await Promise.all(
        calls.map(async (call) => ({ call, result: await executeCall(call) })),
      );
      for (const { call, result } of results) {
        messages.push({
          role: 'tool',
          toolCallId: call.callId,
          name: call.tool,
          content: wrapUntrusted(
            `tool:${call.tool}`,
            JSON.stringify({ ok: result.ok, summary: result.summary, content: result.content }),
          ),
        });
      }
    }
    const conclusion = parseSubagentConclusion(finalText);
    const payload = JSON.stringify(conclusion);
    return {
      ok: true,
      summary: `${general ? '子代理' : '只读子代理'}完成：${conclusion.summary.slice(0, 120)}`,
      content: [{ type: 'text', text: payload }],
      metrics: { ms: Date.now() - startedAt, bytes: Buffer.byteLength(payload), truncated: false },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorToolResult(`子代理执行失败: ${message}`);
  }
}
