import type { AnyLoomEvent } from '@loom/protocol';

export type GovernanceSandboxTier = 'A' | 'B' | 'C';

/** 治理报告所需的审计记录最小契约（与运行时审计记录结构兼容）。 */
export interface GovernanceAuditRecord {
  runId: string;
  startedAt: number;
  durationMs: number;
  outcome: string;
  usage: { inputTokens: number; outputTokens: number };
  changedFiles: unknown[];
  approvals: unknown[];
  deniedActions: unknown[];
  errors: unknown[];
}

/** 治理报告所需的沙箱能力最小契约（与沙箱包能力报告结构兼容）。 */
export interface GovernanceCapability {
  platform: NodeJS.Platform;
  defaultTier: GovernanceSandboxTier;
  highestAvailable: GovernanceSandboxTier;
  untrustedTier: GovernanceSandboxTier;
  warnings: string[];
  tiers: Record<
    GovernanceSandboxTier,
    { tier: GovernanceSandboxTier; available: boolean; backend: string; reason?: string }
  >;
}

export interface GovernanceApproval {
  callId: string;
  command: string;
  reason: string;
  decision: 'approved' | 'rejected' | 'pending';
}

export interface GovernanceReport {
  sessionId: string;
  generatedAt: number;
  sandbox: {
    tier: GovernanceSandboxTier;
    platform: NodeJS.Platform;
    defaultTier: GovernanceSandboxTier;
    highestAvailable: GovernanceSandboxTier;
    untrustedTier: GovernanceSandboxTier;
    backend: string;
    isolation: string;
    warnings: string[];
    tiers: Array<{
      tier: GovernanceSandboxTier;
      available: boolean;
      backend: string;
      reason?: string;
    }>;
  };
  policy: {
    toolCalls: number;
    risks: { allow: number; ask: number; deny: number; other: number };
    approvals: {
      total: number;
      approved: number;
      rejected: number;
      pending: number;
      history: GovernanceApproval[];
    };
    deniedActions: Array<{ callId: string; tool: string; reason: string }>;
  };
  usage: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    toolCalls: number;
    edits: number;
    undos: number;
    errors: number;
  };
  changes: {
    editedFiles: Array<{ file: string; beforeHash: string; afterHash: string }>;
    undoneCount: number;
  };
  errors: Array<{ code: string; message: string }>;
  audit: {
    file: string | null;
    recordCount: number;
    recent: Array<{
      runId: string;
      startedAt: number;
      durationMs: number;
      outcome: string;
      inputTokens: number;
      outputTokens: number;
      changedFiles: number;
      approvals: number;
      denied: number;
      errors: number;
    }>;
  };
}

const ISOLATION_DESCRIPTIONS: Record<GovernanceSandboxTier, string> = {
  A: '本地受限进程：工作区边界、环境变量白名单与资源限制；无内核级命名空间隔离',
  B: '容器隔离：无网络、只读根文件系统、去除 capabilities 与资源配额',
  C: '微虚拟机隔离：独立内核，基于 Cloud Hypervisor / 平台虚拟化',
};

function asRecord(data: unknown): Record<string, unknown> {
  return data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {};
}

/** 纯领域服务：从事件流与审计记录生成治理报告。 */
export function buildGovernanceReport(input: {
  sessionId: string;
  tier: GovernanceSandboxTier;
  capability: GovernanceCapability;
  events: readonly AnyLoomEvent[];
  auditRecords: readonly GovernanceAuditRecord[];
  auditFile?: string | null;
  generatedAt?: number;
}): GovernanceReport {
  const { sessionId, tier, capability, events, auditRecords } = input;
  const risks = { allow: 0, ask: 0, deny: 0, other: 0 };
  const toolCalls = new Map<string, { tool: string; risk: string }>();
  const results = new Map<string, { ok: boolean; summary: string }>();
  const approvalRequests: Array<{ callId: string; command: string; reason: string }> = [];
  const editedMap = new Map<string, { file: string; beforeHash: string; afterHash: string }>();
  const errors: Array<{ code: string; message: string }> = [];
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let edits = 0;
  let undos = 0;

  for (const event of events) {
    const data = asRecord(event.data);
    switch (event.type) {
      case 'tool.call': {
        const callId = String(data.callId ?? '');
        const tool = String(data.tool ?? '');
        const riskRaw = typeof data.risk === 'string' ? data.risk : String(data.risk ?? '');
        const risk = riskRaw === 'allow' || riskRaw === 'ask' || riskRaw === 'deny' ? riskRaw : 'other';
        risks[risk] += 1;
        if (callId.length > 0) toolCalls.set(callId, { tool, risk: riskRaw });
        break;
      }
      case 'tool.result': {
        const callId = String(data.callId ?? '');
        if (callId.length > 0) {
          results.set(callId, { ok: data.ok === true, summary: String(data.summary ?? '') });
        }
        break;
      }
      case 'approval.request': {
        approvalRequests.push({
          callId: String(data.callId ?? ''),
          command: String(data.command ?? ''),
          reason: String(data.reason ?? ''),
        });
        break;
      }
      case 'edit.proposed': {
        edits += 1;
        const file = String(data.file ?? '');
        if (file.length > 0) {
          editedMap.set(file, {
            file,
            beforeHash: String(data.beforeHash ?? ''),
            afterHash: String(data.afterHash ?? ''),
          });
        }
        break;
      }
      case 'edit.undone': {
        undos += 1;
        break;
      }
      case 'turn.finished': {
        turns += 1;
        const usage = asRecord(data.usage);
        inputTokens += Number(usage.inputTokens ?? 0) || 0;
        outputTokens += Number(usage.outputTokens ?? 0) || 0;
        break;
      }
      case 'error': {
        errors.push({ code: String(data.code ?? 'ERROR'), message: String(data.message ?? '') });
        break;
      }
      default:
        break;
    }
  }

  const history: GovernanceApproval[] = approvalRequests.map((request) => {
    const result = results.get(request.callId);
    let decision: GovernanceApproval['decision'] = 'pending';
    if (result) {
      decision = !result.ok && result.summary.includes('审批被拒绝') ? 'rejected' : 'approved';
    }
    return { ...request, decision };
  });
  const deniedActions: Array<{ callId: string; tool: string; reason: string }> = [];
  for (const [callId, info] of toolCalls) {
    if (info.risk === 'deny') {
      deniedActions.push({ callId, tool: info.tool, reason: '策略拒绝' });
    }
  }
  for (const item of history) {
    if (item.decision === 'rejected') {
      const call = toolCalls.get(item.callId);
      deniedActions.push({
        callId: item.callId,
        tool: call?.tool ?? 'unknown',
        reason: results.get(item.callId)?.summary ?? '审批被拒绝',
      });
    }
  }
  const approved = history.filter((item) => item.decision === 'approved').length;
  const rejected = history.filter((item) => item.decision === 'rejected').length;
  const pending = history.filter((item) => item.decision === 'pending').length;

  const tierReport = capability.tiers[tier];
  const recentAudit = auditRecords.slice(-20).map((record) => ({
    runId: record.runId,
    startedAt: record.startedAt,
    durationMs: record.durationMs,
    outcome: record.outcome,
    inputTokens: record.usage.inputTokens,
    outputTokens: record.usage.outputTokens,
    changedFiles: record.changedFiles.length,
    approvals: record.approvals.length,
    denied: record.deniedActions.length,
    errors: record.errors.length,
  }));

  return {
    sessionId,
    generatedAt: input.generatedAt ?? Date.now(),
    sandbox: {
      tier,
      platform: capability.platform,
      defaultTier: capability.defaultTier,
      highestAvailable: capability.highestAvailable,
      untrustedTier: capability.untrustedTier,
      backend: tierReport.backend,
      isolation: ISOLATION_DESCRIPTIONS[tier],
      warnings: [...capability.warnings],
      tiers: (['A', 'B', 'C'] as GovernanceSandboxTier[]).map((item) => {
        const status = capability.tiers[item];
        return {
          tier: item,
          available: status.available,
          backend: status.backend,
          ...(status.reason ? { reason: status.reason } : {}),
        };
      }),
    },
    policy: {
      toolCalls: toolCalls.size,
      risks,
      approvals: { total: history.length, approved, rejected, pending, history },
      deniedActions,
    },
    usage: {
      turns,
      inputTokens,
      outputTokens,
      toolCalls: toolCalls.size,
      edits,
      undos,
      errors: errors.length,
    },
    changes: {
      editedFiles: [...editedMap.values()],
      undoneCount: undos,
    },
    errors,
    audit: {
      file: input.auditFile ?? null,
      recordCount: auditRecords.length,
      recent: recentAudit,
    },
  };
}
