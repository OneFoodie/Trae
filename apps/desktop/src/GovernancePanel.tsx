import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Icon } from './icons';

type SandboxTier = 'A' | 'B' | 'C';

interface GovernanceApproval {
  callId: string;
  command: string;
  reason: string;
  decision: 'approved' | 'rejected' | 'pending';
}

interface GovernanceReport {
  sessionId: string;
  generatedAt: number;
  sandbox: {
    tier: SandboxTier;
    platform: string;
    defaultTier: SandboxTier;
    highestAvailable: SandboxTier;
    untrustedTier: SandboxTier;
    backend: string;
    isolation: string;
    warnings: string[];
    tiers: Array<{ tier: SandboxTier; available: boolean; backend: string; reason?: string }>;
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

const TIER_LABEL: Record<SandboxTier, string> = {
  A: 'A · 本地受限进程',
  B: 'B · 容器隔离',
  C: 'C · 微虚拟机隔离',
};

function formatClock(ts: number): string {
  if (!Number.isFinite(ts)) return '-';
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function shortHash(hash: string): string {
  return hash.length > 8 ? hash.slice(0, 7) : hash || '-';
}

function approvalLabel(decision: GovernanceApproval['decision']): string {
  if (decision === 'approved') return '已批准';
  if (decision === 'rejected') return '已拒绝';
  return '待审批';
}

export function GovernancePanel({ onClose }: { onClose: () => void }) {
  const [report, setReport] = useState<GovernanceReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(api('/api/governance'));
      const data = (await res.json().catch(() => ({}))) as GovernanceReport & { error?: string };
      if (!res.ok) {
        setError(data.error ?? '读取治理数据失败');
        return;
      }
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const riskTotal = report
    ? report.policy.risks.allow + report.policy.risks.ask + report.policy.risks.deny + report.policy.risks.other
    : 0;
  const riskPercent = (count: number): string =>
    riskTotal > 0 ? `${Math.round((count / riskTotal) * 100)}%` : '0%';

  return (
    <div className="governance-overlay" role="dialog" aria-modal="true" aria-label="治理中心">
      <div className="governance-panel">
        <div className="settings-head">
          <div className="settings-title">
            <Icon name="shield" size={14} />
            治理中心
          </div>
          <div className="head-actions">
            <button
              type="button"
              className="icon-btn tiny"
              title="刷新治理数据"
              onClick={() => void load()}
            >
              <Icon name="refresh" size={12} />
            </button>
            <button type="button" className="icon-btn tiny" title="关闭" onClick={onClose}>
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
        <div className="governance-body">
          {loading && !report ? (
            <div className="settings-loading">
              <span className="spinner" />
              正在读取治理数据…
            </div>
          ) : error && !report ? (
            <div className="settings-banner error">
              {error}
              <button type="button" className="ghost-sm" onClick={() => void load()}>
                重试
              </button>
            </div>
          ) : report ? (
            <>
              {error && <div className="settings-banner error">{error}</div>}
              <div className="gov-summary">
                <div className="gov-stat-card">
                  <span className="gov-stat-label">沙箱档位</span>
                  <span className={`gov-tier-badge tier-${report.sandbox.tier}`}>{report.sandbox.tier}</span>
                  <span className="gov-stat-sub">{report.sandbox.backend}</span>
                </div>
                <div className="gov-stat-card">
                  <span className="gov-stat-label">工具调用</span>
                  <span className="gov-stat-value">{report.policy.toolCalls}</span>
                  <span className="gov-stat-sub">allow {report.policy.risks.allow} · ask {report.policy.risks.ask} · deny {report.policy.risks.deny}</span>
                </div>
                <div className="gov-stat-card">
                  <span className="gov-stat-label">审批</span>
                  <span className="gov-stat-value">
                    {report.policy.approvals.approved + report.policy.approvals.rejected}
                  </span>
                  <span className="gov-stat-sub">
                    通过 {report.policy.approvals.approved} · 拒绝 {report.policy.approvals.rejected} · 待处理 {report.policy.approvals.pending}
                  </span>
                </div>
                <div className="gov-stat-card">
                  <span className="gov-stat-label">用量</span>
                  <span className="gov-stat-value">
                    {report.usage.inputTokens + report.usage.outputTokens}
                  </span>
                  <span className="gov-stat-sub">
                    {report.usage.turns} 回合 · 入 {report.usage.inputTokens} / 出 {report.usage.outputTokens}
                  </span>
                </div>
              </div>

              <section className="settings-section">
                <div className="settings-section-title">沙箱隔离与能力矩阵</div>
                <div className="gov-sandbox-head">
                  <span className={`gov-tier-badge tier-${report.sandbox.tier}`}>{TIER_LABEL[report.sandbox.tier]}</span>
                  <span className="gov-meta">平台 {report.sandbox.platform}</span>
                  <span className="gov-meta">默认档 {report.sandbox.defaultTier} · 最高可用 {report.sandbox.highestAvailable} · 不可信仓库 {report.sandbox.untrustedTier}</span>
                </div>
                <div className="gov-isolation">{report.sandbox.isolation}</div>
                {report.sandbox.warnings.length > 0 && (
                  <div className="gov-warnings">
                    {report.sandbox.warnings.map((warning, index) => (
                      <div key={`${warning}-${index}`} className="gov-warning">
                        <Icon name="alert" size={12} />
                        {warning}
                      </div>
                    ))}
                  </div>
                )}
                <div className="gov-tier-list">
                  {report.sandbox.tiers.map((item) => (
                    <div key={item.tier} className={`gov-tier-row ${item.tier === report.sandbox.tier ? 'current' : ''}`}>
                      <span className={`gov-tier-tag tier-${item.tier}`}>{item.tier}</span>
                      <span className="gov-tier-backend">{item.backend}</span>
                      <span className={`gov-avail ${item.available ? 'ok' : 'no'}`}>
                        {item.available ? '可用' : '不可用'}
                      </span>
                      {item.reason && <span className="gov-tier-reason">{item.reason}</span>}
                    </div>
                  ))}
                </div>
              </section>

              <section className="settings-section">
                <div className="settings-section-title">策略与审批</div>
                <div className="gov-risk-bars">
                  {(
                    [
                      ['allow', report.policy.risks.allow],
                      ['ask', report.policy.risks.ask],
                      ['deny', report.policy.risks.deny],
                      ['other', report.policy.risks.other],
                    ] as Array<[string, number]>
                  ).map(([key, count]) => (
                    <div key={key} className="gov-risk-row">
                      <span className={`gov-risk-label risk-${key}`}>{key}</span>
                      <div className="gov-risk-track">
                        <div className={`gov-risk-fill risk-${key}`} style={{ width: riskPercent(count) }} />
                      </div>
                      <span className="gov-risk-count">{count}</span>
                    </div>
                  ))}
                </div>
                {report.policy.approvals.history.length === 0 ? (
                  <div className="settings-note">当前会话暂无审批请求。</div>
                ) : (
                  <div className="gov-list">
                    {report.policy.approvals.history.map((item) => (
                      <div key={item.callId} className="gov-list-row">
                        <span className={`gov-decision decision-${item.decision}`}>
                          {approvalLabel(item.decision)}
                        </span>
                        <span className="gov-row-main" title={item.command}>
                          {item.command || item.callId}
                        </span>
                        <span className="gov-row-sub">{item.reason}</span>
                      </div>
                    ))}
                  </div>
                )}
                {report.policy.deniedActions.length > 0 && (
                  <div className="gov-denied">
                    <div className="gov-subtitle">被拒动作</div>
                    {report.policy.deniedActions.map((item) => (
                      <div key={`${item.callId}-${item.tool}`} className="gov-list-row">
                        <span className="gov-decision decision-rejected">拒绝</span>
                        <span className="gov-row-main">{item.tool}</span>
                        <span className="gov-row-sub">{item.reason}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="settings-section">
                <div className="settings-section-title">变更与错误</div>
                <div className="gov-inline-stats">
                  <span>编辑 {report.usage.edits}</span>
                  <span>撤销 {report.changes.undoneCount}</span>
                  <span>错误 {report.usage.errors}</span>
                </div>
                {report.changes.editedFiles.length === 0 ? (
                  <div className="settings-note">当前会话暂无文件改动。</div>
                ) : (
                  <div className="gov-list">
                    {report.changes.editedFiles.map((item) => (
                      <div key={item.file} className="gov-list-row">
                        <span className="gov-row-main gov-mono">{item.file}</span>
                        <span className="gov-row-sub gov-mono">
                          {shortHash(item.beforeHash)} → {shortHash(item.afterHash)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {report.errors.length > 0 && (
                  <div className="gov-denied">
                    {report.errors.map((item, index) => (
                      <div key={`${item.code}-${index}`} className="gov-list-row">
                        <span className="gov-decision decision-rejected">{item.code}</span>
                        <span className="gov-row-sub">{item.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="settings-section">
                <div className="settings-section-title">审计记录</div>
                <div className="gov-audit-meta">
                  <span>记录数 {report.audit.recordCount}</span>
                  {report.audit.file && (
                    <span className="gov-audit-path" title={report.audit.file}>
                      {report.audit.file}
                    </span>
                  )}
                </div>
                {report.audit.recent.length === 0 ? (
                  <div className="settings-note">当前会话尚无已完成的审计记录。</div>
                ) : (
                  <div className="gov-audit-list">
                    {[...report.audit.recent].reverse().map((item) => (
                      <div key={item.runId} className="gov-audit-row">
                        <span className="gov-audit-time">{formatClock(item.startedAt)}</span>
                        <span className={`gov-decision ${item.outcome === 'completed' ? 'decision-approved' : 'decision-rejected'}`}>
                          {item.outcome}
                        </span>
                        <span className="gov-row-sub">
                          {item.durationMs}ms · {item.inputTokens} in / {item.outputTokens} out · 变更 {item.changedFiles} · 审批 {item.approvals} · 拒绝 {item.denied} · 错误 {item.errors}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              <div className="settings-note">生成时间 {formatClock(report.generatedAt)} · 会话 {report.sessionId}</div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
