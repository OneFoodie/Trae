export type JsonParseOutcome =
  | { ok: true; value: unknown; candidate: string; repaired: boolean }
  | { ok: false; error: string };

/** 从模型输出中抽取 JSON 候选：支持围栏 JSON、前后夹带说明文本、截取首个完整对象/数组。 */
export function extractJsonCandidate(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced ? fenced[1]!.trim() : trimmed;
  try {
    JSON.parse(body);
    return body;
  } catch {
    // 继续尝试截取首个平衡的 { } / [ ]。
  }
  const starts = [body.indexOf('{'), body.indexOf('[')].filter((index) => index >= 0);
  if (starts.length === 0) return null;
  const start = Math.min(...starts);
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return body.slice(start, i + 1).trim();
    }
  }
  return null;
}

/** 保守 JSON 修复：去尾逗号、补全未闭合的括号/引号。 */
export function repairJsonText(candidate: string): string {
  let text = candidate.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  text = text.replace(/,\s*([}\]])/g, '$1');
  // 去掉字符串外部的注释行。
  text = text
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
  // 平衡未闭合字符串与括号。
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) text += '"';
  while (stack.length > 0) text += stack.pop();
  return text;
}

export function tryParseJsonWithRepair(text: string): JsonParseOutcome {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, error: '模型返回空内容' };
  try {
    return { ok: true, value: JSON.parse(trimmed), candidate: trimmed, repaired: false };
  } catch {
    // 进入抽取与修复链。
  }
  const candidate = extractJsonCandidate(trimmed) ?? trimmed;
  try {
    return { ok: true, value: JSON.parse(candidate), candidate, repaired: false };
  } catch {
    // 继续修复。
  }
  const repaired = repairJsonText(candidate);
  try {
    return { ok: true, value: JSON.parse(repaired), candidate: repaired, repaired: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface TextToolCall {
  tool: string;
  input: Record<string, unknown>;
}

/** 文本 DSL 兜底：解析 <tool>{...}</tool> / <tool_call> 或围栏 JSON 中的工具调用。 */
export function parseTextToolCalls(text: string): TextToolCall[] {
  const calls: TextToolCall[] = [];
  const pushCall = (raw: string): void => {
    const outcome = tryParseJsonWithRepair(raw);
    if (!outcome.ok || outcome.value === null || typeof outcome.value !== 'object' || Array.isArray(outcome.value)) return;
    const obj = outcome.value as Record<string, unknown>;
    const tool = typeof obj.tool === 'string' ? obj.tool : typeof obj.name === 'string' ? obj.name : '';
    if (tool.length === 0) return;
    const rawInput = obj.input ?? obj.arguments ?? obj.parameters ?? {};
    let input: Record<string, unknown> = {};
    if (typeof rawInput === 'string') {
      const parsed = tryParseJsonWithRepair(rawInput);
      if (parsed.ok && parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
        input = parsed.value as Record<string, unknown>;
      }
    } else if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
      input = rawInput as Record<string, unknown>;
    }
    calls.push({ tool, input });
  };
  for (const match of text.matchAll(/<tool(?:_call)?>\s*([\s\S]*?)\s*<\/tool(?:_call)?>/gi)) {
    pushCall(match[1] ?? '');
  }
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)) {
    const body = match[1] ?? '';
    const outcome = tryParseJsonWithRepair(body);
    if (!outcome.ok) continue;
    const value = outcome.value;
    if (Array.isArray(value)) {
      for (const item of value) pushCall(JSON.stringify(item));
    } else {
      pushCall(body);
    }
  }
  return calls;
}
