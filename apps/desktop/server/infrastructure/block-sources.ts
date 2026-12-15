import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EffectiveSettings } from '../domain/settings.ts';
import {
  extractBlockMarkers,
  firstContentLine,
  parseFrontMatter,
  type McpServerInfo,
  type SkillInfo,
} from '../domain/blocks.ts';

/** 输入块（文件 / Skill / MCP）的数据来源与提示词装配。 */

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Skill 搜索目录（按优先级）：当前工作区 .trae/skills → 用户目录 ~/.trae/skills → 仓库内置 .trae/skills。
 * 当前默认工作区 examples/sample-repo 本身没有 .trae，回退到仓库/用户目录可保证 Skill 块可用。
 */
function skillRoots(workspaceRoot: string): string[] {
  const candidates = [
    path.join(workspaceRoot, '.trae', 'skills'),
    path.join(os.homedir(), '.trae', 'skills'),
    path.join(REPO_ROOT, '.trae', 'skills'),
  ];
  const unique: string[] = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (!unique.includes(resolved)) unique.push(resolved);
  }
  return unique;
}

/** 扫描 .trae/skills/<name>/SKILL.md，解析 frontmatter 的 name/description；同名以高优先级目录为准。 */
export async function listSkills(workspaceRoot: string): Promise<SkillInfo[]> {
  const seen = new Map<string, SkillInfo>();
  for (const dir of skillRoots(workspaceRoot)) {
    let dirents;
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const file = path.join(dir, dirent.name, 'SKILL.md');
      try {
        const raw = await fs.readFile(file, 'utf8');
        const { meta, body } = parseFrontMatter(raw);
        const name = meta.name?.trim() || dirent.name;
        if (seen.has(name)) continue;
        seen.set(name, {
          name,
          description: meta.description?.trim() || firstContentLine(body),
          file,
        });
      } catch {
        // 缺少 SKILL.md 的目录直接跳过
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 按名称读取 Skill 正文；名称只允许字母数字与 ._-，防止路径穿越。 */
export async function readSkill(
  workspaceRoot: string,
  name: string,
): Promise<{ info: SkillInfo; content: string }> {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error('非法的 Skill 名称');
  }
  let file: string | undefined;
  for (const dir of skillRoots(workspaceRoot)) {
    const candidate = path.join(dir, trimmed, 'SKILL.md');
    try {
      await fs.access(candidate);
      file = candidate;
      break;
    } catch {
      // 继续下一个搜索目录
    }
  }
  if (!file) throw new Error(`未找到 Skill：${trimmed}`);
  const raw = await fs.readFile(file, 'utf8');
  const { meta, body } = parseFrontMatter(raw);
  return {
    info: {
      name: meta.name?.trim() || trimmed,
      description: meta.description?.trim() || firstContentLine(body),
      file,
    },
    content: body.trim(),
  };
}

/** MCP 服务器列表只暴露名称与传输方式，避免把 command/env/headers 等敏感配置带到前端。 */
export function listMcpServers(settings: EffectiveSettings): McpServerInfo[] {
  return settings.mcpServers.map((server) => ({
    name: server.name,
    transport: server.transport ?? 'stdio',
  }));
}

/**
 * 按「预加载内容」语义装配最终提示词：
 * - Skill 块注入 SKILL.md 正文；
 * - MCP 块注入可用服务器说明（真实 MCP 工具由运行时按设置注册）。
 */
export async function composePromptWithBlocks(
  prompt: string,
  options: { workspaceRoot: string; settings: EffectiveSettings },
): Promise<string> {
  const { text, skills, mcp } = extractBlockMarkers(prompt);
  const segments: string[] = [text.length > 0 ? text : '请使用已附加的上下文完成任务。'];
  for (const name of skills) {
    try {
      const skill = await readSkill(options.workspaceRoot, name);
      segments.push(`<skill name="${skill.info.name}">\n${skill.content}\n</skill>`);
    } catch {
      segments.push(`<skill name="${name}" missing="true" />`);
    }
  }
  const servers = listMcpServers(options.settings);
  const selected = mcp
    .map((name) => servers.find((server) => server.name === name))
    .filter((server): server is McpServerInfo => server !== undefined);
  if (selected.length > 0) {
    segments.push(
      ['<mcp-servers>', ...selected.map((server) => `- ${server.name} (${server.transport})`), '</mcp-servers>'].join(
        '\n',
      ),
    );
  }
  return segments.join('\n\n');
}
