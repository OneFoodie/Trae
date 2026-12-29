export interface SubagentFindingPayload {
  file: string;
  line?: number;
  note: string;
}

export interface ParsedSubagentPayload {
  summary?: string;
  findings: SubagentFindingPayload[];
  risks: string[];
}

/** 解析子代理结论 JSON（与 subagent-runner 输出契约一致）；格式异常时降级为空结论。 */
export function parseSubagentPayload(rawText: string | undefined): ParsedSubagentPayload {
  let parsed: { summary?: unknown; findings?: unknown; risks?: unknown } = {};
  try {
    parsed = JSON.parse(rawText ?? '{}') as typeof parsed;
  } catch {
    parsed = {};
  }
  const findings = Array.isArray(parsed.findings)
    ? parsed.findings
        .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
        .map((item) => ({
          file: String(item.file ?? ''),
          ...(typeof item.line === 'number' ? { line: item.line } : {}),
          note: String(item.note ?? ''),
        }))
    : [];
  const risks = Array.isArray(parsed.risks) ? parsed.risks.map((item) => String(item)) : [];
  const summary =
    typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
      ? parsed.summary.trim()
      : undefined;
  return { ...(summary !== undefined ? { summary } : {}), findings, risks };
}

/** 将 findings 按文件归并为 文件 → 结论集合（空路径的条目忽略）。 */
export function groupFindingsByFile(
  findings: readonly SubagentFindingPayload[],
): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const item of findings) {
    if (item.file.length === 0) continue;
    const notes = files.get(item.file) ?? new Set<string>();
    notes.add(item.note);
    files.set(item.file, notes);
  }
  return files;
}

export interface SubagentAggregateItem {
  summary: string;
  files: Map<string, Set<string>>;
}

export interface SubagentAggregateResult {
  count: number;
  summary: string;
  conflicts: string[];
  resolution: 'consistent' | 'manual_review';
}

/** 汇总多个子代理结论并检测同一文件上的冲突结论。 */
export function aggregateSubagentOutcomes(
  items: readonly SubagentAggregateItem[],
): SubagentAggregateResult {
  const allFiles = new Set<string>();
  for (const item of items) for (const file of item.files.keys()) allFiles.add(file);
  const conflicts: string[] = [];
  for (const file of allFiles) {
    const involved = items.filter((item) => item.files.has(file));
    if (involved.length < 2) continue;
    const notes = new Set<string>();
    for (const item of involved) {
      for (const note of item.files.get(file) ?? []) notes.add(note);
    }
    if (notes.size > 1) conflicts.push(`${file}: ${involved.length} 个子代理结论不一致`);
  }
  return {
    count: items.length,
    summary: items.map((item) => item.summary).join('；').slice(0, 500),
    conflicts,
    resolution: conflicts.length > 0 ? 'manual_review' : 'consistent',
  };
}
