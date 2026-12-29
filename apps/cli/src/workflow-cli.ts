import { promises as fs } from 'node:fs';
import type { WorkflowControlAction, WorkflowControlInput, WorkflowToolResult } from '@loom/runtime';

const ACTIONS = new Set<WorkflowControlAction>([
  'pause',
  'resume',
  'cancel',
  'skip',
  'retry',
  'rewind',
  'restore',
  'fork',
]);

const FILE_MODES = new Set(['subtree', 'snapshot', 'none']);

function pickString(raw: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function pickBoolean(raw: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/** 解析 CLI/HTTP 使用的工作流控制 JSON（兼容 camelCase 与 snake_case）。 */
export function parseWorkflowControlInput(raw: Record<string, unknown>): WorkflowControlInput {
  const runId = pickString(raw, 'runId', 'run_id');
  if (!runId) throw new Error('缺少 runId');
  const actionRaw = pickString(raw, 'action');
  if (!actionRaw) throw new Error('缺少 action');
  if (!ACTIONS.has(actionRaw as WorkflowControlAction)) {
    throw new Error(`不支持的控制动作: ${actionRaw}（可选: ${[...ACTIONS].join('/')}）`);
  }
  const action = actionRaw as WorkflowControlAction;
  const input: WorkflowControlInput = { runId, action };
  const nodeId = pickString(raw, 'nodeId', 'node_id');
  const toNode = pickString(raw, 'toNode', 'to_node');
  const fromNode = pickString(raw, 'fromNode', 'from_node');
  const newRunId = pickString(raw, 'newRunId', 'new_run_id');
  const reason = pickString(raw, 'reason');
  const feedback = pickString(raw, 'feedback');
  if (nodeId) input.nodeId = nodeId;
  if (toNode) input.toNode = toNode;
  if (fromNode) input.fromNode = fromNode;
  if (newRunId) input.newRunId = newRunId;
  if (reason) input.reason = reason;
  if (feedback) input.feedback = feedback;
  const rerunTarget = pickBoolean(raw, 'rerunTarget', 'rerun_target');
  const autoResume = pickBoolean(raw, 'autoResume', 'auto_resume');
  if (rerunTarget !== undefined) input.rerunTarget = rerunTarget;
  if (autoResume !== undefined) input.autoResume = autoResume;
  const files = pickString(raw, 'files');
  if (files !== undefined) {
    if (!FILE_MODES.has(files)) {
      throw new Error(`files 非法: ${files}（可选: subtree/snapshot/none）`);
    }
    input.files = files as 'subtree' | 'snapshot' | 'none';
  }
  const snapshotSeqRaw = raw.snapshotSeq ?? raw.snapshot_seq;
  if (snapshotSeqRaw !== undefined) {
    if (typeof snapshotSeqRaw !== 'number' || !Number.isInteger(snapshotSeqRaw) || snapshotSeqRaw < 0) {
      throw new Error('snapshotSeq 必须是非负整数');
    }
    input.snapshotSeq = snapshotSeqRaw;
  }
  if (raw.overrides !== undefined) {
    if (raw.overrides === null || typeof raw.overrides !== 'object' || Array.isArray(raw.overrides)) {
      throw new Error('overrides 必须是 JSON 对象');
    }
    input.overrides = raw.overrides as Record<string, unknown>;
  }
  return input;
}

export function parseWorkflowInputs(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`--workflow-input 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--workflow-input 必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export async function readWorkflowDefinitionFile(filePath: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    throw new Error(`读取工作流定义文件失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(`工作流定义文件不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function formatWorkflowResult(result: WorkflowToolResult): string {
  const lines: string[] = [result.summary];
  const meta: string[] = [];
  if (result.runId) meta.push(`runId=${result.runId}`);
  if (result.status) meta.push(`status=${result.status}`);
  if (result.newRunId) meta.push(`newRunId=${result.newRunId}`);
  if (result.files && result.files.length > 0) meta.push(`files=${result.files.join(',')}`);
  if (result.conflicts && result.conflicts.length > 0) meta.push(`conflicts=${result.conflicts.join(',')}`);
  if (meta.length > 0) lines.push(meta.join(' · '));
  if (result.output && result.output.trim().length > 0) lines.push(result.output);
  return lines.join('\n');
}
