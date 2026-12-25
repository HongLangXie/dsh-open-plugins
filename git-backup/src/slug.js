/**
 * 标识符转换：把任意字符串压成满足 `^[a-z][a-z0-9-]*$` 的段。
 *
 * 单独一个文件，是因为它同时被两个不相干的地方需要：凭据记录的 key 段（`token.js`）
 * 与工作目录名（`settings.js`）。放在任一边都会让另一边反向依赖。
 */
import { createHash } from 'node:crypto'

const SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

/** 段的最大长度：凭据服务的 key 段没有明说上限，我们自己也别写太长。 */
const MAX_HEAD = 36

/**
 * 规则：转小写 → 去掉结尾 `.git` → 非 `[a-z0-9]` 一律变 `-` → 折叠并去掉首尾连字符
 * → 不以字母开头则补 `r-` → 截断到 48 再清一次尾部连字符。
 * @param {string} raw
 * @returns {string}
 */
export function slugify(raw) {
  let slug = String(raw ?? '')
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  // 先判空再补前缀：否则空输入会被补成 'r-'，`|| 'unknown'` 这个兜底就永远轮不到
  if (!slug) return 'unknown'
  if (!/^[a-z]/.test(slug)) slug = `r-${slug}`
  return slug.slice(0, 48).replace(/-+$/, '') || 'unknown'
}

/** 段是否合法（拼凭据键前自检，免得服务抛类型错误时看不出是谁的错）。 */
export function isSegment(value) {
  return SEGMENT_PATTERN.test(String(value ?? ''))
}

/**
 * 仓库地址 → 稳定的段：**可读的头 + 短哈希尾**。
 *
 * 为什么不是简单地 slugify 整条 URL：
 * ① 整条 URL 压出来会以 `https-gitee-com-` 开头，把真正有信息量的 `owner/repo` 挤到后面；
 * ② 只截断不加哈希时，同一组织下的两个长仓库名可能撞成同一个段（截断点之后才不同的字符会被吃掉）。
 * 哈希取自**原始地址全文**，所以既唯一又稳定（同一地址永远同一段）。
 *
 * 例：`https://gitee.com/example-owner/dsh-backup.git`
 *   → `example-owner-dsh-backup-3f9a2c`
 * @param {string} repoUrl
 * @returns {string}
 */
export function repoId(repoUrl) {
  const raw = String(repoUrl ?? '')
  // 去掉协议与 `git@`，再把 scp 风格的 `host:owner/repo` 归一成 `host/owner/repo`
  const withoutScheme = raw
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^git@/i, '')
    .replace(/^([\w.-]+):/, '$1/')
  const parts = withoutScheme.split('/').filter(Boolean)
  // 第一段是主机名，丢掉；owner/repo 才是有信息量的部分
  const meaningful = parts.length > 1 ? parts.slice(1).join('-') : withoutScheme
  const head = slugify(meaningful).replace(/^r-/, '').slice(0, MAX_HEAD).replace(/-+$/, '') || 'repo'
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 6)
  return `${head}-${hash}`
}
