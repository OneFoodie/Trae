import type { ToolResult } from '@loom/protocol';
import { resultMetric, truncateUtf8, type ToolDef } from '../../domain/tool.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;

/** 加载项目技能（.trae/skills 或 .loom/skills）：按需读取 SKILL.md，复刻 Trae 的 Skill 思考/工作流机制。 */
export const skillTool: ToolDef = {
  name: 'skill',
  title: '加载技能',
  description:
    '按名称加载项目技能（.trae/skills 或 .loom/skills 下的 SKILL.md），返回技能工作流、检查清单、输出要求与参考文件列表。当任务匹配上下文“可用技能（Skills）”中的描述时，先调用本工具加载技能，再严格按技能流程执行；不要凭记忆臆造技能步骤。',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '技能名，如 code-review-standards / dev-standards' },
      reference: { type: 'string', description: '可选：读取技能的指定参考文件，如 references/checklist.md' },
    },
    required: ['name'],
  },
  sideEffect: 'read',
  parallelSafe: true,
  approval: 'never',
  timeoutMs: 3000,
  maxOutputBytes: MAX_OUTPUT_BYTES,
  async execute(input, ctx): Promise<ToolResult> {
    const startedAt = Date.now();
    const name = String(input.name ?? '').trim();
    if (!ctx.loadSkill) throw new Error('当前会话未配置技能加载器');
    const skill = await ctx.loadSkill(name);
    if (!skill) {
      const available = (ctx.listSkills?.() ?? []).map((item) => item.name).join(', ');
      throw new Error(`未找到技能: ${name}${available ? `（可用技能: ${available}）` : ''}`);
    }
    const reference = typeof input.reference === 'string' ? input.reference.trim() : '';
    if (reference.length > 0) {
      const normalized = reference.replace(/\\/g, '/').replace(/^\.\//, '');
      const candidates = [normalized, normalized.replace(/^references\//, '')];
      const doc = (skill.referenceDocs ?? []).find((item) => {
        const path = item.path.replace(/\\/g, '/').replace(/^references\//, '');
        return candidates.some((candidate) => candidate === item.path || candidate === path);
      });
      if (!doc) {
        throw new Error(
          `技能 ${skill.name} 未找到参考文件: ${reference}${skill.references.length > 0 ? `（可用: ${skill.references.join(', ')}）` : ''}`,
        );
      }
      const docText = truncateUtf8(doc.content, MAX_OUTPUT_BYTES);
      return {
        ok: true,
        summary: `加载技能参考：${skill.name}/${doc.path}`,
        content: [{ type: 'text', text: docText.text }],
        metrics: resultMetric(startedAt, docText.text, docText.truncated),
      };
    }
    const sections = [`# 技能：${skill.name}`];
    if (skill.description) sections.push(skill.description);
    sections.push('', skill.content.trim());
    if (skill.references.length > 0) {
      sections.push('', '## 参考文件（按需读取，不要一次全读）', ...skill.references.map((file) => `- ${file}`));
    }
    const full = sections.join('\n');
    const clipped = truncateUtf8(full, MAX_OUTPUT_BYTES);
    return {
      ok: true,
      summary: `加载技能：${skill.name}（${skill.references.length} 个参考文件）`,
      content: [{ type: 'text', text: clipped.text }],
      metrics: resultMetric(startedAt, clipped.text, clipped.truncated),
    };
  },
};
