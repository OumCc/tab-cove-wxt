/** 服务器源的校验与规范化，共用同一套主机权限规则。 */

/** 返回规范化的服务器源。开发环境可由调用方允许本机明文地址。 */
export function normalizeServerOrigin(input: string, { allowInsecureLocal = false } = {}): string | null {
  const trimmed = input.trim();
  // 先拒绝 URL 解析时会被折叠的路径、空查询、空片段和用户信息。
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/iu.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (allowInsecureLocal && local) ? url.origin : null;
  } catch {
    return null;
  }
}

/** 由合法的服务器源生成主机权限模式，主机名保留，端口省略。 */
export function hostPermissionPattern(origin: string): string {
  const { protocol, hostname } = new URL(origin);
  return `${protocol}//${hostname}/*`;
}
