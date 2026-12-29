import type { ToolCall, Usage } from '@loom/protocol';

export {
  TurnStallDetector,
  type StallDetection,
  type StallOptions,
} from './harness/stall.ts';

export function describeCall(call: ToolCall): string {
  if (typeof call.input.command === 'string') return call.input.command;
  return JSON.stringify(call.input).slice(0, 200);
}

export function addUsage(a: Usage, b: Usage): Usage {
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

export function approvalKey(call: ToolCall): string {
  return `${call.tool}:${stableStringify(call.input)}`;
}
