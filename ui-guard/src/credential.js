/**
 * ⑥ 破解凭据的判据（2026-12-05，使用者定的边界）。
 *
 * **只拦"破解"，不拦"碰凭据文件"**：读、拷贝、生成、删除凭据文件都允许；
 * 禁止的是解密受保护的数据、绕过 App-Bound/DPAPI 保护、暴力尝试。
 *
 * 单独成文件的原因：`decide.js` 已经到 600 行上限（仓库规矩：单文件 ≤600 行），
 * 这条判据与 UI 那几条没有耦合，拆出来两边都清爽。
 */

/** 命中即拦：只认"调用位"（函数名带括号），检索/文档里出现不算。 */
export const R_CRACK = [
  /CryptUnprotectData\s*\(/i,
  /ProtectedData[\s\S]{0,8}Unprotect\s*\(/i,
  /CryptDecrypt\s*\(|BCryptDecrypt\s*\(/i,
  // 受保护密钥 + 解密动作（两种顺序都认）；单独出现 `app_bound_encrypted_key` 不算（读它允许）。
  /(os_crypt|v20|dpapi|app_bound)[\s\S]{0,120}(decrypt|unprotect|brute)/i,
  /(decrypt|unprotect|brute)[\s\S]{0,120}(os_crypt|v20|dpapi|app_bound)/i,
]

/** 拒绝理由：写清"允许什么、禁止什么、替代是什么"。 */
export const CRACK_REASON = [
  '拒绝：不许破解系统凭据（解密受保护的数据 / 绕过 App-Bound、DPAPI 保护）。',
  '',
  '边界（使用者 2026-12-05 定）：**读、拷贝、生成、删除凭据文件都允许**；',
  '禁止的是"破解"——解密受保护的数据、绕过保护机制、暴力尝试。',
  '',
  '改成：',
  '- 要登录态 → 用内嵌浏览器自己的 cookie vault（~/.dsh/webview/cookies.json），或让使用者登录一次',
  '- 要读/拷/删凭据文件 → 直接做，不需要解密',
  '- 确实必须解密 → 停下来说明用途，由使用者决定是否解禁（guard_unlock）',
].join('\n')

/**
 * 判定一段命令/脚本内容是不是在**破解**凭据。
 *
 * @param {string} text
 * @returns {{ action: 'allow' } | { action: 'deny', reason: string, kind: string }}
 */
export function decideCredential(text) {
  if (typeof text !== 'string' || text === '') return { action: 'allow' }
  for (const re of R_CRACK) {
    if (re.test(text)) return { action: 'deny', reason: CRACK_REASON, kind: 'credential-crack' }
  }
  return { action: 'allow' }
}
