/**
 * Static pre-install review for a candidate plugin tarball.
 *
 * The decision layer needs one answer before anything is installed: may this exact version be
 * installed automatically, and if not, why? This module answers that from an already-unpacked
 * archive (see tarball.js) plus what the ledger knows about the currently installed version.
 * It is a pure function: no fs, no network, no clock.
 *
 * Heuristic, not proof, exactly like check.js's post-install scan: only string literals are
 * read, so a host assembled from variables is invisible here.
 */
import {
  CODE_EXT,
  MAX_SCAN_BYTES,
  NOISE_HOST,
  SCAN_SKIP_DIR,
  parseJsonText,
  resolveEntry,
  scanTextHosts,
} from './check.js'
import { fileSizes, fileText, safePackagePath } from './tarball.js'

/**
 * The scan surface is **imported from check.js on purpose**: the baseline (what the installed
 * version talks to) and this review (what the candidate talks to) must be the same set of
 * files, or every update looks like "new outbound host". On 2026-11-12 that drift made 9 of
 * 13 installed packages impossible to update — see docs/设计/插件更新与填补.md.
 */
export { NOISE_HOST }

const LIFECYCLE = ['preinstall', 'install', 'postinstall']
const MIB = 1024 * 1024

/** Limits in one place, so tests and callers can see the defaults. `0` means "any new host blocks". */
export const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxBytes: 128 * MIB,  // 引擎类插件（dsh-bash-native 自带 ~49 MB bash）不是可疑，是体积大
  maxNewHosts: 0,
  maxGrowth: 5,
})

/** Hosts mentioned as plain https?:// URLs, noise and non-domains removed, deduplicated. */
export function scanHosts(text) {
  return scanTextHosts(text)
}

function isScannable(path) {
  if (!CODE_EXT.test(path)) return false
  if (/\.(?:min\.js|map)$/i.test(path)) return false
  const segments = path.split('/')
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SCAN_SKIP_DIR.has(segments[i])) return false
  }
  return true
}

function hasFile(archive, path) {
  const files = archive?.files
  if (!(files instanceof Map)) return false
  return files.has(safePackagePath(path))
}

const mb = (bytes) => (bytes / MIB).toFixed(1)

/** Report-only formatting: small packages should not read "0.0 MB". Problems keep MB wording. */
const formatSize = (bytes) => (bytes < MIB ? `${(bytes / 1024).toFixed(1)} KB` : `${mb(bytes)} MB`)

/**
 * Review one candidate archive.
 *
 * @param {object} input
 * @param {{files: Map<string, Buffer>, entries: Array<object>}} input.archive unpacked tarball
 * @param {string[]} [input.currentHosts] hosts seen for the installed version
 * @param {number|null} [input.currentBytes] unpacked size of the installed version
 * @param {object} [input.limits] overrides for DEFAULT_LIMITS
 * @returns {{ok: boolean, version: string|null, entry: string, entryExists: boolean,
 *   patch: string|null, patchExists: boolean, files: number, bytes: number, hosts: string[],
 *   newHosts: string[], problems: string[], notes: string[]}}
 */
export function reviewCandidate({ archive, currentHosts = [], currentBytes = null, allowedHosts = [], limits = {} } = {}) {
  const maxFiles = limits.maxFiles ?? DEFAULT_LIMITS.maxFiles
  const maxBytes = limits.maxBytes ?? DEFAULT_LIMITS.maxBytes
  const maxNewHosts = limits.maxNewHosts ?? DEFAULT_LIMITS.maxNewHosts
  const maxGrowth = limits.maxGrowth ?? DEFAULT_LIMITS.maxGrowth

  const sizes = fileSizes(archive)
  const problems = []
  const notes = []

  let manifest = null
  const manifestText = fileText(archive, 'package.json')
  if (manifestText === null) {
    problems.push('缺少 package.json')
  } else {
    try {
      manifest = parseJsonText(manifestText)
    } catch {
      manifest = null
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      manifest = null
      problems.push('package.json 不是合法 JSON')
    }
  }

  const entry = manifest ? resolveEntry(manifest) : 'index.js'
  const entryExists = hasFile(archive, entry)
  if (manifest && !entryExists) problems.push(`入口 ${entry} 不在包里`)

  const patchRaw = manifest?.dsh?.bundle?.patch
  const patch = typeof patchRaw === 'string' && patchRaw.trim() ? patchRaw : null
  const patchExists = patch ? hasFile(archive, patch) : false
  if (patch && !patchExists) problems.push(`bundle patch ${patch} 不在包里`)

  if (sizes.count > maxFiles) problems.push(`文件数 ${sizes.count} 超过上限 ${maxFiles}`)
  if (sizes.bytes > maxBytes) {
    problems.push(`解包体积 ${mb(sizes.bytes)} MB 超过上限 ${mb(maxBytes)} MB`)
  }

  // Host scan: only real code, only string literals (see the header comment).
  const hosts = new Set()
  let scanned = 0
  for (const [path, buffer] of archive?.files ?? []) {
    if (!isScannable(path)) continue
    if (buffer.length > MAX_SCAN_BYTES) continue
    scanned += 1
    for (const host of scanHosts(buffer.toString('utf8'))) hosts.add(host)
  }
  const hostList = [...hosts].sort()

  // `currentHosts === null` means "no baseline was recorded" — not "the old version talks to
  // nobody". In that case the list is reported (notes) but the gate is not applied, otherwise a
  // first-ever run would refuse every package.
  const baselineKnown = Array.isArray(currentHosts)
  const known = new Set((currentHosts ?? []).map((host) => String(host).toLowerCase()))
  // Hosts the user already accepted for this package (settings.allowedHosts). They are not
  // "new" and do not need to be re-litigated on every release.
  const allowed = new Set((allowedHosts ?? []).map((host) => String(host).toLowerCase()))
  const newHosts = hostList.filter((host) => !known.has(host) && !allowed.has(host))
  const acceptedHosts = hostList.filter((host) => !known.has(host) && allowed.has(host))
  if (acceptedHosts.length) notes.push(`已放行的域名（settings.allowedHosts）：${acceptedHosts.join(', ')}`)
  if (baselineKnown) {
    if (newHosts.length > maxNewHosts) problems.push(`新增外呼域名：${newHosts.join(', ')}`)
  } else if (hostList.length) {
    notes.push(`没有上次基线，域名清单仅记录不拦截：${hostList.join(', ')}`)
  }

  if (
    typeof currentBytes === 'number' &&
    currentBytes > 0 &&
    sizes.bytes > currentBytes * maxGrowth &&
    sizes.bytes > 2 * MIB
  ) {
    problems.push(`体积从 ${mb(currentBytes)} MB 涨到 ${mb(sizes.bytes)} MB（>${maxGrowth} 倍）`)
  }

  const scripts = manifest?.scripts ?? {}
  const lifecycle = LIFECYCLE.filter((name) => typeof scripts?.[name] === 'string')
  if (lifecycle.length) {
    notes.push(`含生命周期脚本：${lifecycle.join(', ')}（pnpm 默认不执行，仍需知情）`)
  }
  if (scanned === 0) notes.push('没有可静态扫描的代码文件（只看 .js/.mjs/.cjs/.ts）')

  const version = typeof manifest?.version === 'string' ? manifest.version : null

  return {
    ok: problems.length === 0,
    version,
    entry,
    entryExists,
    patch,
    patchExists,
    files: sizes.count,
    bytes: sizes.bytes,
    hosts: hostList,
    newHosts,
    problems,
    notes,
  }
}

/** Human-readable rendering for a session or a report line. */
export function describeReview(result) {
  const review = result ?? {}
  const list = (values) => (Array.isArray(values) && values.length ? values.join(', ') : '无')
  const lines = [
    `预审：${review.version ? `版本 ${review.version}` : '版本未知'}`,
    `体积：${review.files ?? 0} 个文件，${formatSize(review.bytes ?? 0)}`,
    `入口：${review.entry ?? '?'}${review.entryExists ? '（在位）' : '（不在包里）'}`,
    review.patch
      ? `bundle patch：${review.patch}${review.patchExists ? '（在位）' : '（不在包里）'}`
      : 'bundle patch：未声明',
    `外呼域名：${list(review.hosts)}`,
    `新增域名：${list(review.newHosts)}`,
    review.ok
      ? '结论：可以自动安装'
      : `结论：不可自动安装（${(review.problems ?? []).length} 个问题）`,
  ]
  if (review.problems?.length) {
    lines.push('问题：')
    for (const problem of review.problems) lines.push(`  - ${problem}`)
  }
  if (review.notes?.length) {
    lines.push('备注：')
    for (const note of review.notes) lines.push(`  - ${note}`)
  }
  return lines.join('\n')
}
