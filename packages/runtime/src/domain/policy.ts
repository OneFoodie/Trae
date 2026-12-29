import { isSensitivePath, type PolicyDecision } from '@loom/protocol';

export type PolicyMode = 'interactive' | 'ci';

export interface PolicyContext {
  platform?: NodeJS.Platform;
  mode?: PolicyMode;
}

export interface PolicyResult {
  decision: PolicyDecision;
  reason: string;
}

export interface PolicyToolShape {
  name: string;
  sideEffect: 'read' | 'write' | 'exec' | 'network';
  approval: 'never' | 'once' | 'always';
}

const SHELL_META = /[;&|`$()><\n\r]/;

const UNIX_DANGEROUS =
  /(^|[\s;&|])(rm|mv|dd|chmod|chown|sudo|shutdown|reboot|curl|wget|nc|ssh|scp)(\s|$)/;
const WINDOWS_DANGEROUS =
  /(^|[\s;&|])(del|erase|rmdir|rd|format|takeown|cipher|taskkill)(\s|$)/i;
const WINDOWS_ENCODED_PS = /(^|[\s;&|])powershell(\.exe)?\s+.*(-enc|-encodedcommand)\b/i;
const GIT_DANGEROUS = /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)/i;

const SAFE_COMMAND =
  /^\s*(git\s+(status|diff|log|show|branch|rev-parse)\b|ls(\s|$)|dir(\s|$)|pwd(\s|$)|cat(\s|$)|type(\s|$)|echo(\s|$)|node\s+(-v|--version)(\s|$))/;

const MEMORY_PATH = /(^|\/)\.loom\/memory(\.md)?$/i;

/** 项目记忆写入需经审批（设计 5.6）：检查路径或补丁头是否命中 .loom/memory(.md)。 */
export function touchesMemoryFile(input: Record<string, unknown>): boolean {
  const rawPath = input.path;
  if (typeof rawPath === 'string' && MEMORY_PATH.test(rawPath.replace(/\\/g, '/'))) return true;
  if (typeof input.patch === 'string') {
    for (const line of input.patch.split('\n')) {
      const match = /^(?:---|\+\+\+) [ab]\/(.+)$/.exec(line);
      if (match && MEMORY_PATH.test(match[1]!.replace(/\\/g, '/'))) return true;
    }
  }
  return false;
}

export function evaluateCommand(
  command: string,
  opts: PolicyContext = {},
): PolicyResult {
  const trimmed = command.trim();
  if (trimmed.length === 0) return { decision: 'deny', reason: '空命令' };
  const platform = opts.platform ?? process.platform;
  // Windows 下大小写不敏感，并去掉 .exe 后缀后再匹配危险命令。
  const normalized = platform === 'win32' ? trimmed.replace(/\.exe\b/gi, '').toLowerCase() : trimmed;

  if (UNIX_DANGEROUS.test(normalized)) {
    return { decision: 'ask', reason: '破坏性或出网命令，需要确认目标与范围' };
  }
  if (platform === 'win32' && (WINDOWS_DANGEROUS.test(normalized) || WINDOWS_ENCODED_PS.test(normalized))) {
    return { decision: 'ask', reason: 'Windows 破坏性命令，需要确认目标与范围' };
  }
  if (GIT_DANGEROUS.test(normalized)) {
    return { decision: 'ask', reason: '会修改远端或破坏工作区的 git 命令' };
  }
  if (SHELL_META.test(trimmed)) {
    return { decision: 'ask', reason: '命令包含 shell 元字符（管道/重定向/连接），需要人工确认' };
  }
  if (SAFE_COMMAND.test(normalized)) {
    return { decision: 'allow', reason: '只读命令' };
  }
  return { decision: 'ask', reason: '命令不在只读白名单内，需要确认' };
}

export function evaluateToolCall(
  def: PolicyToolShape | undefined,
  input: Record<string, unknown>,
  opts: PolicyContext = {},
): PolicyResult {
  const mode = opts.mode ?? 'interactive';
  const result = evaluateInner(def, input, opts);
  if (mode === 'ci' && result.decision === 'ask') {
    return { decision: 'deny', reason: `CI 模式无人值守，拒绝需审批的动作：${result.reason}` };
  }
  return result;
}

function evaluateInner(
  def: PolicyToolShape | undefined,
  input: Record<string, unknown>,
  opts: PolicyContext,
): PolicyResult {
  if (!def) return { decision: 'deny', reason: '未知工具' };

  const rawPath = input.path;
  if (typeof rawPath === 'string' && isSensitivePath(rawPath)) {
    return { decision: 'deny', reason: '禁止访问敏感文件（.env / 密钥）' };
  }
  if (def.name === 'apply_patch' && typeof input.patch === 'string') {
    for (const match of input.patch.matchAll(/^(?:---|\+\+\+) [ab]\/(.+)$/gm)) {
      if (isSensitivePath(match[1] ?? '')) {
        return { decision: 'deny', reason: '禁止通过补丁修改敏感文件（.env / 密钥）' };
      }
    }
  }

  if (def.name === 'ask_user' && opts.mode === 'ci') {
    return { decision: 'deny', reason: 'CI 模式无人值守，无法向用户提问' };
  }
  if (def.name === 'fetch_url' || def.sideEffect === 'network') {
    return { decision: 'ask', reason: '出网访问，需要确认目标域名与数据范围' };
  }
  if (def.sideEffect === 'read') return { decision: 'allow', reason: '只读操作' };
  if (def.name === 'task_todo') return { decision: 'allow', reason: '会话内计划，无文件副作用' };
  if (def.name === 'run_workflow' || def.name === 'workflow_control') {
    return { decision: 'allow', reason: '工作流编排（子代理内部工具仍逐调用审批，受保护/不可逆控制另经审批）' };
  }
  if (def.name === 'edit_file' || def.name === 'apply_patch' || def.name === 'write_file' || def.name === 'delete_file') {
    if (touchesMemoryFile(input)) {
      return { decision: 'ask', reason: '修改项目记忆 .loom/memory.md 需要确认' };
    }
    return { decision: 'allow', reason: '工作区内源码编辑（留痕，可撤销）' };
  }
  if (def.name === 'run_command') {
    return evaluateCommand(String(input.command ?? ''), opts);
  }
  return { decision: 'ask', reason: '未分类的写操作，需要确认' };
}
