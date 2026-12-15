import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoadedSkill } from '@loom/tools';
import { isSensitiveSkillName, parseSkillDocument } from '../domain/skill.ts';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.venv', '__pycache__']);
const MAX_REFERENCE_CHARS = 40_000;

/** 默认的本地 Trae 全局技能目录：用户技能、内置技能与插件技能（不存在时自动忽略）。 */
export function defaultGlobalSkillRoots(): string[] {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.trae-cn', 'skills'),
    path.join(home, '.trae-cn', 'builtin_skills'),
    path.join(home, '.trae-cn', 'plugins'),
  ];
  return candidates.filter((dir) => fs.existsSync(dir));
}

function collectSkillFiles(root: string): string[] {
  const files: string[] = [];
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return files;
  }
  if (stat.isFile()) return path.basename(root) === 'SKILL.md' ? [root] : [];
  if (!stat.isDirectory()) return files;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name === 'SKILL.md') {
        files.push(path.join(dir, entry.name));
      }
    }
  }
  return files.sort();
}

function loadSkillFile(file: string): LoadedSkill | null {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const skillDir = path.dirname(file);
    const parsed = parseSkillDocument(raw, path.basename(skillDir));
    if (isSensitiveSkillName(parsed.name)) return null;
    const references: string[] = [];
    const referenceDocs: Array<{ path: string; content: string }> = [];
    const refDir = path.join(skillDir, 'references');
    if (fs.existsSync(refDir)) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(refDir).filter((name) => /\.(md|txt)$/i.test(name)).sort();
      } catch {
        names = [];
      }
      for (const name of names) {
        const rel = `references/${name}`;
        references.push(rel);
        try {
          const content = fs.readFileSync(path.join(refDir, name), 'utf8');
          referenceDocs.push({ path: rel, content: content.slice(0, MAX_REFERENCE_CHARS) });
        } catch {
          // 参考文件不可读时只保留文件名。
        }
      }
    }
    return {
      name: parsed.name,
      description: parsed.description,
      content: raw,
      references,
      referenceDocs,
      path: file,
    };
  } catch {
    return null;
  }
}

/**
 * 同步加载全局技能目录下的所有 SKILL.md（按 roots 顺序去重，前者优先）。
 * 仅在组合根显式传入目录时调用，避免测试环境读取用户主目录造成不确定性。
 */
export function loadGlobalSkillsFromRoots(roots: readonly string[]): LoadedSkill[] {
  const result: LoadedSkill[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const file of collectSkillFiles(root)) {
      const skill = loadSkillFile(file);
      if (!skill || seen.has(skill.name)) continue;
      seen.add(skill.name);
      result.push(skill);
    }
  }
  return result;
}
