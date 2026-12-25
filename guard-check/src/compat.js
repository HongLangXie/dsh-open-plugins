/**
 * DSH 版本适配：本机源码插件的 peer 范围并进当前运行时；第三方不改声明，只报告 + 符号级判定 + 宿主豁免临时放行 + 过期清理（口径见 README / AGENTS.md 铁律 8）。
 *
 * 判据与宿主一致（`@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`）：
 *   1. manifest 有自己的 `engines.dsh` → 它单独决定，peer 全部忽略；
 *   2. 否则检查所有名字为 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*` 的 peer，
 *      任意一条不满足即视为不兼容；`workspace:^` / `workspace:~` / `workspace:*` 按运行时版本算。
 *
 * 零依赖：不引 semver，下面自带最小可比对实现（够覆盖 ^ ~ >= <= > < = 与 || 与通配）。
 */
import { readFile, writeFile, rename, mkdir, copyFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, openSync, readSync, closeSync } from 'node:fs'
import path from 'node:path'
import { namedDshImports, probeAgainstAsar, describeVerdict } from './compat-probe.js'
import { planExemptions, grantExemptions, readExemptions, writeExemptions } from './exempt.js'
import { cleanupExpiredExemptions } from './cleanup.js'

/** 宿主认的 dsh 系 peer 名字。 */
export const DSH_DEPENDENCY = /^@deepseek-ai\/dsh(?:-.+)?$/

/** link: 指向本机目录 = 自己维护的源码插件（可自动适配）。 */
export const LOCAL_LINK = /^link:(.+)$/i

/** 扫源码时的上限：只看这些扩展名、不比这更大（防一个大包把自检拖死）。 */
const SCAN_EXT = /\.(?:m?js|cjs)$/i
const SCAN_SKIP_DIR = new Set(['node_modules', 'test', 'tests', '__tests__', 'docs', 'dist', 'build', 'assets'])
const SCAN_MAX_BYTES = 24 * 1024 * 1024

/**
 * 一个插件目录里从 `@deepseek-ai/*` 具名导入了哪些符号（Map<pkg, Set<symbol>>）。
 * 读不到就当没有；有字节上限，超了停止（结论会写明扫了多少）。
 */
export function scanPluginImports(dir, { maxBytes = SCAN_MAX_BYTES } = {}) {
  const imports = new Map()
  let bytes = 0
  let files = 0
  const walk = (current) => {
    if (bytes > maxBytes) return
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (bytes > maxBytes) return
      if (SCAN_SKIP_DIR.has(entry.name)) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!SCAN_EXT.test(entry.name)) continue
      let text
      try {
        text = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      bytes += text.length
      files += 1
      for (const [pkg, symbols] of namedDshImports(text)) {
        if (!imports.has(pkg)) imports.set(pkg, new Set())
        for (const symbol of symbols) imports.get(pkg).add(symbol)
      }
    }
  }
  walk(dir)
  return { imports, files, bytes, truncated: bytes > maxBytes }
}

/** 能自动适配的动作，其余一律只报告。 */
export const ACTIONS = Object.freeze({ ENTRY: 'entry', ADAPTED: 'adapted', REPORT: 'report' })

import { parseVersion, compareVersions, satisfies } from './range.js'
export { parseVersion, compareVersions, satisfies }
/**
 * 把当前运行时版本并进范围（保留原写法，只在后面追加）。已覆盖则原样返回。
 * `workspace:` 这类写法不追加——它本来就会按运行时版本解析。
 */
export function adaptRange(range, runtimeVersion) {
  const current = typeof range === 'string' ? range.trim() : ''
  if (!current) return `^${runtimeVersion}`
  if (/^workspace:/i.test(current)) return current
  if (satisfies(runtimeVersion, current)) return current
  return `${current} || ^${runtimeVersion}`
}

/** manifest 里 dsh 系 peer 里不满足当前运行时的那些：{ name: range }。 */
export function unmetRequirements(manifest, runtimeVersion) {
  if (!manifest || typeof manifest !== 'object' || !parseVersion(runtimeVersion)) return {}
  const engines = manifest.engines && typeof manifest.engines === 'object' ? manifest.engines : {}
  if (Object.hasOwn(engines, 'dsh')) {
    const range = engines.dsh
    if (typeof range !== 'string') return { 'engines.dsh': '(非字符串)' }
    return satisfies(runtimeVersion, range) ? {} : { 'engines.dsh': range }
  }
  const peers = manifest.peerDependencies && typeof manifest.peerDependencies === 'object' ? manifest.peerDependencies : {}
  const unmet = {}
  for (const [name, raw] of Object.entries(peers)) {
    if (!DSH_DEPENDENCY.test(name)) continue
    if (typeof raw !== 'string') { unmet[name] = '(非字符串)'; continue }
    const range = /^workspace:[\^~*]$/.test(raw.trim()) ? runtimeVersion : raw
    if (!satisfies(runtimeVersion, range)) unmet[name] = raw
  }
  return unmet
}

/** `link:D:/…` → 绝对目录；其它来源（registry / file: tgz / github:）→ null。 */
export function localLinkDir(spec) {
  if (typeof spec !== 'string') return null
  const m = LOCAL_LINK.exec(spec.trim())
  if (!m) return null
  const target = m[1].trim()
  return target ? path.resolve(target) : null
}

/** 读 JSON；坏文件返回 null（绝不抛）。 */
export async function readJson(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/**
 * 当前运行的 DSH 版本。
 *
 * 依次尝试：环境变量给的安装目录（Electron 里 asar 内的路径可读）→ 宿主自己装的
 * `@deepseek-ai/dsh-app-boot` → 已解析的 install dir。拿不到返回 null，**不猜**。
 */
/** asar 头里的数据区起点：JSON 长度按 4 字节对齐（Node 的 asar 读取器就是这么算的）。 */
function align4(size) {
  return (size + 3) & ~3
}

/** 把一个 `.asar` 里的文件读成文本；读不到返回 null。用于拿运行时版本（宿主打包在 asar 里）。 */
export function readFileFromAsar(asarPath, innerPath, depth = 0) {
  if (depth > 8) return null
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(12)
    const buf = Buffer.alloc(headerSize)
    readSync(fd, buf, 0, headerSize, 16)
    const header = JSON.parse(buf.toString('utf8').replace(/\0+$/, ''))
    const base = 16 + align4(headerSize)
    let node = header
    for (const part of String(innerPath).replace(/\\/g, '/').split('/').filter(Boolean)) {
      if (!node.files || !node.files[part]) return null
      node = node.files[part]
    }
    if (typeof node.link === 'string') {
      closeSync(fd)
      fd = undefined
      return readFileFromAsar(asarPath, node.link, depth + 1)
    }
    const offset = Number(node.offset)
    const size = Number(node.size)
    if (!Number.isFinite(offset) || !Number.isFinite(size)) return null
    const out = Buffer.alloc(size)
    readSync(fd, out, 0, size, base + offset)
    return out.toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 从安装目录 / 可执行文件路径推出 asar 文件与内部的包目录。 */
export function asarTargets({ installDir = process.env.DSH_INSTALL_DIR, execPath = process.execPath } = {}) {
  const targets = []
  const fromPath = (value) => {
    const parts = String(value || '').replace(/\\/g, '/').split('/')
    const index = parts.findIndex((part) => part.endsWith('.asar'))
    if (index < 0) return null
    return { asarPath: parts.slice(0, index + 1).join('/'), inner: parts.slice(index + 1).filter(Boolean).join('/') }
  }
  const fromInstall = fromPath(installDir)
  if (fromInstall) targets.push(fromInstall)
  const exe = fromPath(execPath)
  if (exe) targets.push({ ...exe, inner: 'dsh/node_modules/@deepseek-ai/dsh' })
  else if (typeof execPath === 'string' && execPath.trim() && !/electron/i.test(execPath)) {
    // Electron 默认布局：<安装目录>/resources/app.asar
    targets.push({
      asarPath: path.join(path.dirname(execPath.trim()), 'resources', 'app.asar').replace(/\\/g, '/'),
      inner: 'dsh/node_modules/@deepseek-ai/dsh',
    })
  }
  return targets
}

export function readRuntimeVersion({ installDir = process.env.DSH_INSTALL_DIR, execPath = process.execPath } = {}) {
  const candidates = []
  if (typeof installDir === 'string' && installDir.trim()) {
    candidates.push(path.join(installDir.trim(), 'package.json'))
    // DSH_INSTALL_DIR 指向 @deepseek-ai/dsh；app-boot 与它同层。
    candidates.push(path.join(path.dirname(installDir.trim()), 'dsh-app-boot', 'package.json'))
  }
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const manifest = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      if (typeof manifest.version === 'string' && parseVersion(manifest.version)) return manifest.version
    } catch {
      // 读不到就试下一个
    }
  }
  // 打包安装时包在 asar 里：外部 node（含 Electron 宿主里的普通 fs）不一定能读到，得自己解 asar。
  // 2026-12-22 修正：宿主进程里的 fs 被 Electron 接管后 `openSync(asar)` 会抛 ENOENT，
  // 于是旧路径永远返回 null → 自检报告「读不到 DSH 版本，跳过」。所以先试 resourcesPath 直读
  // （Electron 的 fs 能直接读 asar 内路径），再退回手解 asar。
  const direct = []
  if (typeof installDir === 'string' && installDir.trim()) direct.push(installDir.trim(), path.join(path.dirname(installDir.trim()), 'dsh-app-boot'))
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) direct.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const dir of direct) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
      if (typeof manifest.version === 'string' && parseVersion(manifest.version)) return manifest.version
    } catch {
      // 读不到就试下一个
    }
  }
  for (const target of asarTargets({ installDir, execPath })) {
    for (const inner of [`${target.inner}/package.json`, 'dsh/node_modules/@deepseek-ai/dsh/package.json']) {
      const text = readFileFromAsar(target.asarPath, inner)
      if (!text) continue
      try {
        const manifest = JSON.parse(text)
        if (typeof manifest.version === 'string' && parseVersion(manifest.version)) return manifest.version
      } catch {
        // 继续试
      }
    }
  }
  return null
}

/**
 * 规划这一轮要做什么（纯函数，好测）：给 profile 的依赖表 + 运行时版本，返回分类结论。
 *
 * @param {{dependencies?: Record<string, string>, runtimeVersion: string, manifests: Record<string, object|null>}} input
 * @returns {Array<{name: string, spec: string, kind: 'link'|'registry'|'file', dir: string|null,
 *   unmet: Record<string, string>, action: string, reason: string}>}
 */
export function planCompat({ dependencies = {}, runtimeVersion, manifests = {} }) {
  const rows = []
  for (const [name, spec] of Object.entries(dependencies)) {
    if (typeof name !== 'string' || !name.trim()) continue
    const manifest = manifests[name] ?? null
    if (!manifest) {
      rows.push({ name, spec, kind: 'unknown', dir: null, unmet: {}, action: ACTIONS.REPORT, reason: '读不到插件 manifest，宿主那边同样会加载失败' })
      continue
    }
    const unmet = unmetRequirements(manifest, runtimeVersion)
    const dir = localLinkDir(spec)
    const kind = dir ? 'link' : (/^(?:file|portal|workspace):/i.test(String(spec)) ? 'file' : 'registry')
    if (Object.keys(unmet).length === 0) {
      rows.push({ name, spec, kind, dir, unmet, action: ACTIONS.ENTRY, reason: '与当前运行时兼容' })
      continue
    }
    if (Object.hasOwn(unmet, 'engines.dsh')) {
      rows.push({ name, spec, kind, dir, unmet, action: ACTIONS.REPORT, reason: '作者用 engines.dsh 明确限定范围，不自动改（要改就是改作者意图）' })
      continue
    }
    if (kind === 'link') {
      rows.push({ name, spec, kind, dir, unmet, action: ACTIONS.ADAPTED, reason: '本机源码插件：把当前运行时版本并进 peer 范围，下次重启生效' })
      continue
    }
    rows.push({ name, spec, kind, dir, unmet, action: ACTIONS.REPORT, reason: '第三方包：不自动放宽版本门槛（未知风险），等作者更新或 vendor 自建' })
  }
  return rows
}

/** 读 profile 目录下的插件 manifest（`node_modules/<name>/package.json`）。 */
export async function readPluginManifest(profileDir, name) {
  return readJson(path.join(profileDir, 'node_modules', name, 'package.json'))
}

/** 备份目录：改之前先留一份原样。 */
export function backupDir(dshHome) {
  return path.join(dshHome, 'guard-check', 'compat-backup')
}

/**
 * 执行一次适配：备份 → 改 peer 范围 → 重读复核。只改 `peerDependencies` 里 dsh 系那几条，
 * 其余字段一个字节不动；写回保持 2 空格缩进（这是仓库所有 manifest 的写法）。
 *
 * @returns {Promise<{ok: boolean, changed: Record<string, {from: string, to: string}>,
 *   backup: string|null, error?: string}>}
 */
export async function adaptManifest({ dshHome, name, dir, runtimeVersion, now = new Date() }) {
  const file = path.join(dir, 'package.json')
  const manifest = await readJson(file)
  if (!manifest) return { ok: false, changed: {}, backup: null, error: 'manifest 读不出来' }
  const unmet = unmetRequirements(manifest, runtimeVersion)
  if (Object.keys(unmet).length === 0) return { ok: true, changed: {}, backup: null }

  const stamp = now.toISOString().replace(/[:.]/g, '-')
  await mkdir(backupDir(dshHome), { recursive: true })
  const backup = path.join(backupDir(dshHome), `${name.replace(/[/@]/g, '_')}@${manifest.version ?? 'unknown'}-${stamp}.json`)
  try {
    await copyFile(file, backup)
  } catch (error) {
    return { ok: false, changed: {}, backup: null, error: `备份失败，没敢改：${String(error?.message ?? error)}` }
  }

  const changed = {}
  const peers = { ...(manifest.peerDependencies ?? {}) }
  for (const peerName of Object.keys(unmet)) {
    const before = peers[peerName]
    const after = adaptRange(before, runtimeVersion)
    if (after === before) continue
    peers[peerName] = after
    changed[peerName] = { from: before, to: after }
  }
  if (Object.keys(changed).length === 0) return { ok: true, changed, backup }

  const next = { ...manifest, peerDependencies: peers }
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    return { ok: false, changed: {}, backup, error: `写回失败：${String(error?.message ?? error)}` }
  }

  const verify = await readJson(file)
  const left = unmetRequirements(verify, runtimeVersion)
  if (Object.keys(left).length) {
    // 复核不过就把原样写回去，不留半改状态。
    await copyFile(backup, file).catch(() => {})
    return { ok: false, changed: {}, backup, error: `复核仍不满足：${JSON.stringify(left)}（已还原）` }
  }
  return { ok: true, changed, backup }
}

/**
 * 一轮适配：读 profile → 规划 → 有界执行（只对 link 包）+ 出人话报告。
 * 不抛：任何一步失败都变成报告里的一行。
 */
/** 被版本门槛挡着的第三方插件：做一次**符号级**判定（只读，绝不改声明）。 */
export function probeThirdParty({ profileDir, rows = [], asarPath = null, maxBytes } = {}) {
  const targets = rows.filter((row) => row.action === ACTIONS.REPORT && row.kind === 'registry')
  if (!targets.length) return []
  const plugins = targets.map((row) => {
    const dir = path.join(profileDir, 'node_modules', row.name)
    const scan = existsSync(dir) ? scanPluginImports(dir, { maxBytes }) : { imports: new Map(), files: 0, bytes: 0 }
    return { name: row.name, imports: scan.imports, scannedFiles: scan.files, scannedBytes: scan.bytes }
  })
  const target = asarPath ?? asarTargets()[0]?.asarPath ?? null
  const results = target ? probeAgainstAsar({ asarPath: target, plugins }) : null
  if (!results) {
    return plugins.map((plugin) => ({
      name: plugin.name,
      verdict: 'no-install-index',
      checked: [],
      packages: [],
      scannedFiles: plugin.scannedFiles,
      text: '读不到 DSH 安装包（asar），没能做符号级判定',
    }))
  }
  const byName = new Map(results.map((result) => [result.name, result]))
  return plugins.map((plugin) => {
    const result = byName.get(plugin.name) ?? { name: plugin.name, verdict: 'no-dsh-imports', checked: [], packages: [] }
    return { ...result, scannedFiles: plugin.scannedFiles, scannedBytes: plugin.scannedBytes, text: describeVerdict(result) }
  })
}

export async function runCompatPhase({ dshHome, profileDir, settings = {}, runtimeVersion = null, now = new Date(), ctx = null }) {
  const version = runtimeVersion ?? readRuntimeVersion()
  const empty = { text: '', adapted: [], needRestart: [], reports: [], version, ok: true }
  if (!version) return { ...empty, ok: false, text: '\n版本适配：读不到当前 DSH 版本，跳过（不猜）。' }
  // autoAdaptCompat 只管「自己维护的 link 插件」那一半；第三方临时放行由 autoExemptCompat 单独控制，
  // 两者互不连坐（2026-12-22：管理页的自动移除/过期清理也要在任一半开着时继续跑）。
  const adaptOn = settings.autoAdaptCompat !== false
  const exemptOn = settings.autoExemptCompat !== false
  if (!adaptOn && !exemptOn) return { ...empty, text: '\n版本适配：已按设置关闭。' }

  const pkg = await readJson(path.join(profileDir, 'package.json'))
  if (!pkg) return { ...empty, ok: false, text: '\n版本适配：读不到 profile 的 package.json，跳过。' }

  const manifests = {}
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    manifests[name] = await readPluginManifest(profileDir, name)
  }
  const rows = planCompat({ dependencies: pkg.dependencies ?? {}, runtimeVersion: version, manifests })
  const adaptable = rows.filter((row) => row.action === ACTIONS.ADAPTED)
  const limit = Math.max(1, Math.min(20, Number(settings.maxAdapts) || 10))

  const adapted = []
  const needRestart = []
  const failed = []
  for (const row of (adaptOn ? adaptable.slice(0, limit) : [])) {
    if (!row.dir) continue
    const result = await adaptManifest({ dshHome, name: row.name, dir: row.dir, runtimeVersion: version, now })
    if (result.ok) {
      if (Object.keys(result.changed).length) {
        adapted.push({ name: row.name, dir: row.dir, changed: result.changed, backup: result.backup })
        needRestart.push(row.name)
      }
    } else {
      failed.push({ name: row.name, error: result.error })
    }
  }
  const reports = rows.filter((row) => row.action === ACTIONS.REPORT)
  const probes = probeThirdParty({ profileDir, rows, asarPath: asarTargets()[0]?.asarPath ?? null })

  // 第三方临时放行（使用者 2026-12-22 定的方向）：证据到位的走宿主原生精确版本豁免，
  // 崩了由 crash-guard 只关这几个；不改任何第三方 manifest。
  const exemption = { granted: [], failed: [], already: [], skipped: [], plan: [], revoked: [], cleanupErrors: [] }
  if (typeof ctx?.get === 'function') {
    try {
      const pm = ctx.get('pluginManager') ?? null
      const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
      const current = typeof pm?.listVersionExemptions === 'function' ? (await pm.listVersionExemptions())?.exemptions ?? {} : {}
      const ledger = await readExemptions(dshHome)
      // 版本符合 / 已升级 / 已卸载 → 自动撤销过期豁免并从放行台账里移除（管理列表按 unmetRequirements 自动排除它）。
      const cleanup = await cleanupExpiredExemptions({ pm, dshHome, profileDir, manifests, exemptions: current, ledger, runtimeVersion: version, unmetOf: unmetRequirements, now })
      Object.assign(exemption, { revoked: cleanup.revoked, cleanupErrors: cleanup.errors })
      if (exemption.revoked.length) await writeExemptions(dshHome, ledger).catch((error) => exemption.cleanupErrors.push(String(error?.message ?? error)))
      if (exemptOn) {
        const maxExempts = Math.max(1, Math.min(20, Number(settings.maxExempts) || 5))
        const plan = planExemptions({ rows, probes, bundles, manifests, exemptions: current, ledger, runtimeVersion: version })
        exemption.plan = plan
        const grant = plan.filter((i) => i.action === 'grant')
        const rest = grant.slice(maxExempts).map((item) => ({ ...item, action: 'skip', reason: '本轮名额用满，下一轮再放行' }))
        const ordered = [...grant.slice(0, maxExempts), ...plan.filter((i) => i.action !== 'grant'), ...rest]
        const result = await grantExemptions({ pm, plan: ordered, runtimeVersion: version, dshHome, now, ledger })
        Object.assign(exemption, result)
      }
    } catch (error) {
      exemption.error = String(error?.message ?? error)
    }
  }

  return { text: renderCompat({ version, rows, adapted, failed, reports, needRestart, probes, exemption }), adapted, needRestart, reports, probes, exemption, version, ok: true, rows }
}

/** 人话报告：只写该看的（兼容的包不占行）。 */
export function renderCompat({ version, rows = [], adapted = [], failed = [], reports = [], needRestart = [], probes = [], exemption = null }) {
  const incompatible = rows.filter((row) => row.action !== ACTIONS.ENTRY)
  const ex = exemption ?? { granted: [], failed: [], already: [], skipped: [] }
  if (incompatible.length === 0 && adapted.length === 0 && failed.length === 0 && ex.granted.length === 0) {
    return `\n版本适配：${rows.length} 个插件全部与 DSH ${version} 兼容。`
  }
  const lines = ['']
  lines.push(ex.granted.length || ex.already.length || ex.failed.length
    ? `版本适配（DSH ${version}）：${incompatible.length} 个插件被版本门槛挡着，临时放行 ${ex.granted.length + ex.already.length} 个`
    : `版本适配（DSH ${version}）：${incompatible.length} 个插件被版本门槛挡着`)
  for (const item of adapted) {
    const parts = Object.entries(item.changed).map(([peer, ch]) => `${peer} ${ch.from} → ${ch.to}`)
    lines.push(`  已适配 ${item.name}：${parts.join('；')}`)
  }
  for (const item of failed) lines.push(`  适配失败 ${item.name}：${item.error}`)
  for (const item of ex.granted) lines.push(`  ✅ 已临时放行 ${item.key}：${item.reason}（宿主精确版本豁免，DSH ${version}；崩溃时 crash-guard 只关它）`)
  for (const item of ex.already) lines.push(`  ↺ ${item.name}：${item.reason}`)
  for (const item of ex.failed) lines.push(`  ⚠ 放行失败 ${item.name}：${item.error}`)
  for (const item of ex.skipped.filter((i) => i.name)) lines.push(`  · 未自动放行 ${item.name}：${item.reason}`)
  for (const item of ex.revoked ?? []) lines.push(`  🧹 已自动移除过期管理 ${item.key}：版本已符合/已变化，撤销了它的精确版本豁免`)
  for (const err of ex.cleanupErrors ?? []) lines.push(`  ⚠ 清理过期豁免：${err}`)
  if (exemption?.error) lines.push(`  ⚠ 临时放行异常：${exemption.error}`)
  for (const row of reports) {
    lines.push(`  版本门槛不符 ${row.name}：${row.reason}（要 ${JSON.stringify(row.unmet)}）`)
    const probe = probes.find((item) => item.name === row.name)
    if (probe) lines.push(`      符号判定：${probe.text}`)
  }
  if (needRestart.length) lines.push('', `需要重启一次让适配生效：${needRestart.join('、')}`)
  return lines.join('\n')
}
