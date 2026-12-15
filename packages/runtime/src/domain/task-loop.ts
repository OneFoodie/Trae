import type { ToolCall, Usage } from '@loom/protocol';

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

export interface StallDetection {
  stalled: boolean;
  code: '' | 'error_wall' | 'loop';
  reason: string;
}

/**
 * 任务循环停滞检测（领域服务）：识别相同工具调用/结果连续重复与同一失败连续出现。
 * 纯状态机，不触碰 IO，便于在单测中覆盖重规划与终止判定。
 */
export class TurnStallDetector {
  private lastRoundSignature = '';
  private repeatCount = 0;
  private lastErrorSignature = '';
  private errorRepeatCount = 0;

  recordRound(roundSignature: string, errorSignature: string): StallDetection {
    if (roundSignature === this.lastRoundSignature) this.repeatCount += 1;
    else {
      this.lastRoundSignature = roundSignature;
      this.repeatCount = 1;
    }
    if (errorSignature.length > 0 && errorSignature === this.lastErrorSignature) this.errorRepeatCount += 1;
    else if (errorSignature.length > 0) {
      this.lastErrorSignature = errorSignature;
      this.errorRepeatCount = 1;
    } else {
      this.lastErrorSignature = '';
      this.errorRepeatCount = 0;
    }

    if (this.errorRepeatCount >= 3) {
      return { stalled: true, code: 'error_wall', reason: '同一失败连续出现 3 次' };
    }
    if (this.repeatCount >= 3) {
      return { stalled: true, code: 'loop', reason: '相同工具调用与结果连续重复 3 次' };
    }
    return { stalled: false, code: '', reason: '' };
  }

  resetAfterReplan(): void {
    this.repeatCount = 0;
    this.lastRoundSignature = '';
    this.errorRepeatCount = 0;
    this.lastErrorSignature = '';
  }
}
