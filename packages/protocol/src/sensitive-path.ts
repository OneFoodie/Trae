const SENSITIVE_PATH = /(^|\/)(\.env(\.|$)|id_rsa(\.|$)|id_ed25519(\.|$)|\.ssh(\/|$)|\.aws\/credentials(\.|$))/i;

/** 共享内核谓词：敏感路径判定（.env、SSH/AWS 密钥等）默认禁止进入 Agent 上下文与检索索引。 */
export function isSensitivePath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return SENSITIVE_PATH.test(normalized);
}
