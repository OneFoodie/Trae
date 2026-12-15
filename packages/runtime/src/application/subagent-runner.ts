import type { ModelMessage, ModelProvider, ToolCall, ToolResult } from '@loom/protocol';
import { wrapUntrusted } from '@loom/context';
import type { Sandbox } from '@loom/sandbox';
import { toModelSpec, type SpawnAgentInput, type ToolContext, type ToolRegistry } from '@loom/tools';
import {
  parseSubagentConclusion,
  SUBAGENT_SYSTEM_PROMPT,
} from '../domain/subagent-conclusion.ts';
import type { ArtifactRepository } from '../domain/ports.ts';

export interface SubagentRunnerDeps {
  registry: ToolRegistry;
  sandbox: Sandbox;
  artifacts: ArtifactRepository;
  provider: ModelProvider;
  subagentProvider?: ModelProvider;
}

/** 只读子代理用例：限定只读工具集合并最多迭代 N 步，返回结构化结论。 */
export async function runSubagent(
  deps: SubagentRunnerDeps,
  input: SpawnAgentInput,
  signal: AbortSignal,
): Promise<ToolResult> {
  const startedAt = Date.now();
  const task = input.task.trim();
  const maxSteps = Math.min(8, Math.max(1, input.maxSteps ?? 4));
  const provider = deps.subagentProvider ?? deps.provider;
  const defs = deps.registry
    .all()
    .filter(
      (def) =>
        def.sideEffect === 'read' &&
        def.name !== 'spawn_agent' &&
        def.name !== 'ask_user' &&
        def.name !== 'tool_search' &&
        def.name !== 'mcp_call',
    );
  const allowed = new Set(defs.map((def) => def.name));
  const specs = defs.map(toModelSpec);
  const messages: ModelMessage[] = [
    { role: 'system', content: SUBAGENT_SYSTEM_PROMPT },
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
    signal,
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
        calls.map(async (call) => {
          if (!allowed.has(call.tool)) {
            const result: ToolResult = {
              ok: false,
              summary: `子代理只允许只读工具，已拒绝: ${call.tool}`,
              content: [],
              retryable: false,
              metrics: { ms: 0, bytes: 0, truncated: false },
            };
            return { call, result };
          }
          return {
            call,
            result: await deps.registry.execute(call.tool, call.input, {
              ...baseCtx,
              toolCallId: call.callId,
            }),
          };
        }),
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
      summary: `子代理完成：${conclusion.summary.slice(0, 120)}`,
      content: [{ type: 'text', text: payload }],
      metrics: { ms: Date.now() - startedAt, bytes: Buffer.byteLength(payload), truncated: false },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summary: `子代理执行失败: ${message}`,
      content: [],
      retryable: false,
      metrics: { ms: Date.now() - startedAt, bytes: Buffer.byteLength(message), truncated: false },
    };
  }
}
