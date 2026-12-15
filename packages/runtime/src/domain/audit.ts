import type { AnyLoomEvent, Usage } from '@loom/protocol';

export interface AuditToolCall {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  risk: string;
}

export interface AuditRecord {
  version: 1;
  sessionId: string;
  runId: string;
  user: string;
  model: string;
  startedAt: number;
  durationMs: number;
  outcome: string;
  usage: Usage;
  toolCalls: AuditToolCall[];
  toolResults: Array<{ callId: string; ok: boolean; summary: string }>;
  approvals: Array<{ callId: string; command: string; reason: string; decision: 'approved' | 'rejected' }>;
  deniedActions: Array<{ callId: string; tool: string; reason: string }>;
  changedFiles: Array<{ file: string; beforeHash: string; afterHash: string }>;
  undos: Array<{ restored: string[]; skipped: string[]; mode: string }>;
  errors: Array<{ code: string; message: string }>;
}

/** 领域端口：审计记录写入。 */
export interface AuditLogPort {
  append(record: AuditRecord): void;
}

export function buildAuditRecord(input: {
  sessionId: string;
  runId: string;
  user: string;
  model: string;
  events: readonly AnyLoomEvent[];
  startedAt: number;
  durationMs: number;
  outcome: string;
  usage: Usage;
}): AuditRecord {
  const events = input.events;
  const toolCalls: AuditToolCall[] = [];
  const toolResults: Array<{ callId: string; ok: boolean; summary: string }> = [];
  const resultByCall = new Map<string, { ok: boolean; summary: string }>();
  for (const event of events) {
    if (event.type === 'tool.call') {
      toolCalls.push({
        callId: event.data.callId,
        tool: event.data.tool,
        input: event.data.input,
        risk: event.data.risk,
      });
    } else if (event.type === 'tool.result') {
      const result = { callId: event.data.callId, ok: event.data.ok, summary: event.data.summary };
      toolResults.push(result);
      resultByCall.set(result.callId, { ok: result.ok, summary: result.summary });
    }
  }
  const approvals: AuditRecord['approvals'] = [];
  const deniedActions: AuditRecord['deniedActions'] = toolCalls
    .filter((call) => call.risk === 'deny')
    .map((call) => ({ callId: call.callId, tool: call.tool, reason: '策略拒绝' }));
  for (const event of events) {
    if (event.type === 'approval.request') {
      const result = resultByCall.get(event.data.callId);
      const rejected =
        result !== undefined && !result.ok && result.summary.includes('审批被拒绝');
      approvals.push({
        callId: event.data.callId,
        command: event.data.command,
        reason: event.data.reason,
        decision: rejected ? 'rejected' : 'approved',
      });
      if (rejected) {
        deniedActions.push({
          callId: event.data.callId,
          tool: toolCalls.find((call) => call.callId === event.data.callId)?.tool ?? 'unknown',
          reason: result?.summary ?? '审批被拒绝',
        });
      }
    }
  }
  const changedFiles: AuditRecord['changedFiles'] = [];
  const undos: AuditRecord['undos'] = [];
  const errors: AuditRecord['errors'] = [];
  for (const event of events) {
    if (event.type === 'edit.proposed') {
      changedFiles.push({
        file: event.data.file,
        beforeHash: event.data.beforeHash,
        afterHash: event.data.afterHash,
      });
    } else if (event.type === 'edit.undone') {
      undos.push({
        restored: event.data.restored,
        skipped: event.data.skipped,
        mode: event.data.mode,
      });
    } else if (event.type === 'error') {
      errors.push({ code: event.data.code, message: event.data.message });
    }
  }
  return {
    version: 1,
    sessionId: input.sessionId,
    runId: input.runId,
    user: input.user,
    model: input.model,
    startedAt: input.startedAt,
    durationMs: input.durationMs,
    outcome: input.outcome,
    usage: input.usage,
    toolCalls,
    toolResults,
    approvals,
    deniedActions,
    changedFiles,
    undos,
    errors,
  };
}
