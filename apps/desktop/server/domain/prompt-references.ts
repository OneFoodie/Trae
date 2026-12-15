export interface PromptRefToken {
  marker: '@' | '#';
  value: string;
}

/** 解析用户输入中的 @文件/@目录/@git:staged 与 #符号 引用；忽略邮箱等非空白前缀场景。 */
export function parsePromptReferences(prompt: string): PromptRefToken[] {
  const tokens: PromptRefToken[] = [];
  const seen = new Set<string>();
  const regex = /(^|\s)([@#])([^\s@#，。；：！？,;]+)/g;
  for (const match of prompt.matchAll(regex)) {
    const marker = match[2] as '@' | '#';
    const value = (match[3] ?? '').replace(/[),.;!?，。；：！？、]+$/u, '');
    if (value.length === 0) continue;
    if (marker === '#' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) continue;
    if (marker === '@' && value === 'workspace') continue;
    const key = `${marker}${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push({ marker, value });
  }
  return tokens.slice(0, 8);
}
