/** 解析出网域名白名单（环境变量 LOOM_EGRESS_ALLOWLIST，逗号/空白分隔）。 */
export function parseEgressAllowlist(raw: string | undefined = process.env.LOOM_EGRESS_ALLOWLIST): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((item) =>
      item
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .split('/')[0]!
        .replace(/:\d+$/, '')
        .replace(/^\.+/, '')
        .replace(/\.+$/, ''),
    )
    .filter((item) => item.length > 0);
}

/** Gateway 是唯一出网点：校验模型端点是否在允许域名内（未配置白名单时不限制）。 */
export function assertEgressAllowed(endpoint: string, allowlist: string[] = parseEgressAllowlist()): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`模型端点地址无效: ${endpoint}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`模型端点仅支持 http/https: ${url.protocol}`);
  }
  if (allowlist.length > 0) {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const allowed = allowlist.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!allowed) {
      throw new Error(`模型出网域名不在白名单内: ${host}`);
    }
  }
  return url;
}
