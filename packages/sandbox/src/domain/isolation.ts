export type AIsolationBackend = 'none' | 'bubblewrap' | 'sandbox-exec';

export interface AIsolationProfile {
  backend: AIsolationBackend;
  enabled: boolean;
  reason?: string;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sandboxExecProfile(workspaceRoot: string): string {
  const workspace = workspaceRoot.replace(/"/g, '\\"');
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow file-read*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    `(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (subpath "${workspace}"))`,
  ].join('');
}

/** 把原始 shell 命令包装进 A 档隔离执行器；无可用包装器时原样返回。 */
export function wrapCommandForIsolation(
  command: string,
  cwd: string,
  workspaceRoot: string,
  profile: AIsolationProfile,
): string {
  if (!profile.enabled) return command;
  if (profile.backend === 'bubblewrap') {
    const args = [
      '--die-with-parent',
      '--unshare-net',
      '--unshare-pid',
      '--ro-bind',
      '/',
      '/',
      '--bind',
      workspaceRoot,
      workspaceRoot,
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--chdir',
      cwd,
      '--',
      '/bin/sh',
      '-lc',
      command,
    ];
    return `bwrap ${args.map(shellQuote).join(' ')}`;
  }
  if (profile.backend === 'sandbox-exec') {
    return `sandbox-exec -p ${shellQuote(sandboxExecProfile(workspaceRoot))} /bin/sh -lc ${shellQuote(command)}`;
  }
  return command;
}
