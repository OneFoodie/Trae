export const SUBAGENT_SYSTEM_PROMPT = `你是 Loom 的只读子代理 Explorer。你只能使用只读工具（read_file / list_dir / grep / search_code 等）探索代码，禁止修改文件或执行命令。
完成任务后只输出一个 JSON 对象，格式：
{"summary":"一句话结论","findings":[{"file":"路径","line":行号,"note":"结论"}],"risks":["风险或不确定项"]}`;

export const GENERAL_SUBAGENT_SYSTEM_PROMPT = `你是 Loom 的通用并行任务子代理 Worker，在独立上下文中完成分配的开发子任务。
你可以使用读写/检索/计划工具修改工作区文件，执行命令与出网操作必须遵守主会话策略与审批；不要越权修改任务范围之外的代码，遵循最小改动原则。
完成任务后只输出一个 JSON 对象，格式：
{"summary":"一句话结论","findings":[{"file":"路径","line":行号,"note":"改动或结论"}],"risks":["风险或不确定项"]}`;

export const REVIEWER_SUBAGENT_SYSTEM_PROMPT = `你是 Loom 的只读子代理 Reviewer。你只能使用只读工具（read_file / list_dir / grep / search_code 等）审阅代码，禁止修改文件或执行命令。
请从正确性、边界条件、安全性与可维护性角度给出审阅意见；不要臆测未读到的代码。
完成任务后只输出一个 JSON 对象，格式：
{"summary":"一句话结论","findings":[{"file":"路径","line":行号,"note":"审阅意见"}],"risks":["风险或不确定项"]}`;

export const EDITOR_SUBAGENT_SYSTEM_PROMPT = `你是 Loom 的通用并行任务子代理 Editor，在独立上下文中只做分配的编辑子任务，遵循最小改动原则。
你可以使用读写/检索/计划工具修改工作区文件，执行命令与出网操作必须遵守主会话策略与审批；不要越权修改任务范围之外的代码。
完成任务后只输出一个 JSON 对象，格式：
{"summary":"一句话结论","findings":[{"file":"路径","line":行号,"note":"改动或结论"}],"risks":["风险或不确定项"]}`;

export type SubagentKind = 'explorer' | 'reviewer' | 'editor' | 'general';

/** 根据显式类型或兼容 mode 选择子代理系统提示与模式。 */
export function resolveSubagentProfile(input: {
  kind?: SubagentKind;
  mode?: 'readonly' | 'general';
}): { kind: SubagentKind; mode: 'readonly' | 'general'; systemPrompt: string } {
  const kind: SubagentKind =
    input.kind ??
    (input.mode === 'readonly' ? 'explorer' : 'general');
  const readonly = kind === 'explorer' || kind === 'reviewer';
  const systemPrompt =
    kind === 'explorer'
      ? SUBAGENT_SYSTEM_PROMPT
      : kind === 'reviewer'
        ? REVIEWER_SUBAGENT_SYSTEM_PROMPT
        : kind === 'editor'
          ? EDITOR_SUBAGENT_SYSTEM_PROMPT
          : GENERAL_SUBAGENT_SYSTEM_PROMPT;
  return { kind, mode: readonly ? 'readonly' : 'general', systemPrompt };
}

export interface SubagentConclusion {
  summary: string;
  findings: Array<{ file: string; line?: number; note: string }>;
  risks: string[];
}

export function normalizeConclusion(raw: Record<string, unknown>): SubagentConclusion {
  const summary = typeof raw.summary === 'string' && raw.summary.trim().length > 0 ? raw.summary.trim() : '子代理完成';
  const findings = Array.isArray(raw.findings)
    ? raw.findings
        .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
        .map((item) => ({
          file: typeof item.file === 'string' ? item.file : '',
          ...(typeof item.line === 'number' ? { line: item.line } : {}),
          note: typeof item.note === 'string' ? item.note : '',
        }))
    : [];
  const risks = Array.isArray(raw.risks)
    ? raw.risks.filter((item): item is string => typeof item === 'string')
    : [];
  return { summary, findings, risks };
}

export function parseSubagentConclusion(text: string): SubagentConclusion {
  let trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fence) trimmed = fence[1]!.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return normalizeConclusion(parsed as Record<string, unknown>);
    }
  } catch {
    // 继续尝试截取第一个 JSON 对象。
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(first, last + 1));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeConclusion(parsed as Record<string, unknown>);
      }
    } catch {
      // 回退为纯文本 summary。
    }
  }
  return { summary: trimmed.slice(0, 500) || '子代理未返回结论', findings: [], risks: [] };
}
