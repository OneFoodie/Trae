import type {
  AnyLoomEvent,
  EventMap,
  EventType,
  TodoItem,
  VerifyIssue,
  VerifyResultData,
  VerifySource,
} from '@loom/protocol';
import type { ResolvedVerifyPolicy } from '../../domain/harness/verify-policy.ts';
import type { CriticInput, CriticResult } from '../contracts.ts';

export interface VerifyCommandResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
}

export interface VerifyStageDeps {
  critic?: (input: CriticInput) => Promise<CriticResult | null>;
  emit: <T extends EventType>(type: T, data: EventMap[T]) => void;
}

export interface VerifyEvaluationInput {
  /** 当前验证轮次（1 起）。 */
  round: number;
  events: readonly AnyLoomEvent[];
  finalText: string;
  todo: readonly TodoItem[];
  policy: ResolvedVerifyPolicy;
  signal: AbortSignal;
  runCommand: (command: string, signal: AbortSignal) => Promise<VerifyCommandResult>;
}

export interface VerifyEvaluation {
  ok: boolean;
  /** 是否真正执行了验证（无任何验证源时不发事件、直接放行）。 */
  executed: boolean;
  sources: VerifySource[];
  issues: VerifyIssue[];
}

/**
 * 验证阶段（verify gate）：最终答复前合并三路结果——todo 完成度、Critic 审阅、诊断命令。
 * 仅当存在验证源时执行并发 verify.started / verify.result；未通过由调用方回灌修复轮。
 */
export class VerifyStage {
  constructor(private readonly deps: VerifyStageDeps) {}

  async evaluate(input: VerifyEvaluationInput): Promise<VerifyEvaluation> {
    const files = new Set<string>();
    const parts: string[] = [];
    for (const event of input.events) {
      if (event.type !== 'edit.proposed') continue;
      const data = event.data as {
        file?: string;
        hunks?: Array<{ lines?: Array<{ kind: string; text: string }> }>;
      };
      if (typeof data.file !== 'string' || data.file.length === 0) continue;
      files.add(data.file);
      const lines = (data.hunks ?? [])
        .flatMap((hunk) => hunk.lines ?? [])
        .map((line) => `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`);
      if (lines.length > 0) parts.push(`### ${data.file}\n${lines.slice(0, 160).join('\n')}`);
    }

    const sources: VerifySource[] = [];
    if (input.policy.requireTodoDone && input.todo.length > 0) sources.push('todo');
    if (input.policy.useCritic && this.deps.critic && files.size > 0) sources.push('critic');
    if (input.policy.diagnostics.length > 0 && files.size > 0) sources.push('diagnostics');
    if (sources.length === 0) {
      return { ok: true, executed: false, sources: [], issues: [] };
    }
    this.deps.emit('verify.started', { round: input.round, sources });

    const issues: VerifyIssue[] = [];

    if (sources.includes('todo')) {
      const pending = input.todo.filter((item) => item.status !== 'done');
      if (pending.length > 0) {
        issues.push({
          source: 'todo',
          message: `计划仍有未完成项：${pending.map((item) => item.text).join('；')}`,
        });
      }
    }

    if (sources.includes('critic')) {
      try {
        const review = await this.deps.critic!({
          files: [...files],
          diffSummary: parts.join('\n\n').slice(0, 6000),
          outcome: 'completed',
          finalText: input.finalText,
        });
        if (review) {
          this.deps.emit('critic.review', {
            ok: review.ok,
            summary: review.summary,
            issues: review.issues,
            files: [...files],
          });
          if (!review.ok) {
            issues.push({
              source: 'critic',
              message: review.issues.length > 0 ? review.issues.join('；') : review.summary,
              files: [...files],
            });
          }
        }
      } catch (err) {
        console.error('[loom] Critic 审阅失败:', err instanceof Error ? err.message : err);
      }
    }

    if (sources.includes('diagnostics')) {
      for (const command of input.policy.diagnostics) {
        if (input.signal.aborted) break;
        try {
          const result = await input.runCommand(command, input.signal);
          if (!result.ok) {
            const output = result.output.trim().slice(-800);
            issues.push({
              source: 'diagnostics',
              command,
              message: `诊断命令失败（exit=${result.exitCode ?? 'null'}）：${command}${output ? `\n${output}` : ''}`,
            });
          }
        } catch (err) {
          issues.push({
            source: 'diagnostics',
            command,
            message: `诊断命令执行异常：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    const data: VerifyResultData = {
      ok: issues.length === 0,
      round: input.round,
      sources,
      issues,
    };
    this.deps.emit('verify.result', data);
    return { ok: data.ok, executed: true, sources, issues };
  }
}
