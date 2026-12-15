export interface SkillDocument {
  name: string;
  description: string;
  body: string;
}

/**
 * 解析 SKILL.md：支持 YAML 风格 frontmatter（name / description，支持单引号、双引号与缩进续行），
 * 缺失时回退到目录名。纯函数，便于在运行时与测试中复用。
 */
export function parseSkillDocument(raw: string, fallbackName: string): SkillDocument {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!match) {
    return { name: fallbackName, description: '', body: raw.trim() };
  }
  const meta: Record<string, string> = {};
  let currentKey: string | null = null;
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (pair) {
      currentKey = pair[1]!;
      meta[currentKey] = pair[2]!.trim().replace(/^['"]|['"]$/g, '');
    } else if (currentKey && /^\s+/.test(line)) {
      meta[currentKey] = `${meta[currentKey] ?? ''}\n${line.trim()}`;
    }
  }
  const name = (meta.name || fallbackName).trim();
  const description = (meta.description ?? '').replace(/\s+/g, ' ').trim();
  return {
    name,
    description,
    body: raw.slice(match[0].length).trim(),
  };
}

export function isSensitiveSkillName(name: string): boolean {
  return name.length === 0 || /[\\/]|\.\./.test(name);
}
