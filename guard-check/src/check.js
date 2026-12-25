/**
 * guard-check 的检查核心：第三方插件的「基线比对 + 探针」。
 *
 * 为什么在插件里：这套判据是插件自检要用的，放进插件才**自包含**——不需要任何路径配置，
 * 也不依赖仓库在磁盘上的位置（2026-11-03 之前它在 `tools/plugin-guard.mjs`，于是设置页
 * 被迫要求用户填"仓库路径"，那是一处设计错误）。
 *
 * 三件事：
 * buildReport —— 比对「现在」与「上次记录」：版本、文件数、指纹、外呼域名；再跑探针。
 *
 * 它**不能**证明某个包是安全的：体检发生在代码已经执行过之后。能抓住「功能坏了」，
 * 抓不住「第一次加载就上传了数据」。
 */
import { mkdir, readdir, readFile, stat, writeFile, rename } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

/** 探针定义文件：只有能在本机静态判活的检查才写进来。 */
export const PROBES_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'probes.json')

/** 读探针定义（`{ packages: { <包名>: { files, filesAny, dirs, port, hint } } }`）。 */
export function loadProbes(file = PROBES_FILE) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))?.packages ?? {}
  } catch {
    return {}
  }
}

/** 读 JSON 时先去掉 UTF-8 BOM：PowerShell 的 Set-Content 会加它，JSON.parse 会直接炸（tools/README.md 约定 8）。 */
export function parseJsonText(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ''))
}

/** 从 package.json 里找宿主入口：main → module → exports["."]（含 require/browser）→ index.js。
 * 漏掉 `require` 会让只声明 require 的包被入口预审、探针、复核三处一致地判成"入口缺失"。 */
export function resolveEntry(manifest) {
  const candidates = [manifest?.main, manifest?.module, manifest?.browser]
  const dot = manifest?.exports?.['.']
  if (typeof dot === 'string') candidates.push(dot)
  else if (dot && typeof dot === 'object') {
    candidates.push(dot.require, dot.import, dot.default, dot.node, dot.browser)
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.replace(/^\.\//, '')
  }
  return 'index.js'
}
export function expandPath(template, { home, profile }) {
  return String(template).replaceAll('{HOME}', home).replaceAll('{PROFILE}', profile)
}

/** 本机端口有没有人在听（只连 127.0.0.1，不碰网络）。 */
function portOpen(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(timeoutMs, () => done(false))
  })
}

/** 官方包不参与体检：它们随 DSH 分发，不在 profile 里。 */
export const OFFICIAL_SCOPE = /^@deepseek-ai\//

/**
 * 本地**目录**依赖 = 使用者自己的插件（`link:` / `workspace:` / `portal:`），按使用者的取舍
 * 「自己做的风险已知」，不体检。
 *
 * 但 `file:` 要分两种：指向目录是本地开发；指向 `.tgz` 是「别人把包打成压缩包给我」，
 * 仍然算第三方——漏掉它就会把最该看的那个包排除在外。
 */
export const LOCAL_SPEC = /^(?:link|workspace|portal):/i

/** `file:` + 压缩包 = 第三方交付物；`file:` + 目录 = 本地开发。 */
export function isLocalDirectorySpec(spec) {
  const text = String(spec)
  if (LOCAL_SPEC.test(text)) return true
  if (!/^file:/i.test(text)) return false
  return !/\.(?:tgz|tar\.gz|tar)$/i.test(text)
}

/** 日记账：记录上次看到的版本/指纹/域名，下次比对用。 */
export const LEDGER_VERSION = 1

export function dshHome(explicit) {
  return explicit ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

export function profileDir(home, profile) {
  const name = profile ?? process.env.DSH_PROFILE ?? 'desktop'
  return path.join(home, 'profiles', name)
}

/** 读 profile 的 package.json，挑出「从 registry / git / tgz 装来的第三方包」。 */
export function collectThirdParty(dir) {
  const manifestPath = path.join(dir, 'package.json')
  if (!existsSync(manifestPath)) throw new Error(`no package.json in ${dir}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const deps = { ...(manifest.devDependencies ?? {}), ...(manifest.dependencies ?? {}) }
  const list = []
  for (const [name, spec] of Object.entries(deps)) {
    if (OFFICIAL_SCOPE.test(name)) continue
    if (isLocalDirectorySpec(spec)) continue
    list.push({ name, spec: String(spec) })
  }
  return list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** 递归列出包内文件（跳过 node_modules），用于算指纹。 */
async function walkFiles(root) {
  const files = []
  async function rec(dir, rel) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        await rec(path.join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name)
      } else if (entry.isFile()) {
        const s = await stat(path.join(dir, entry.name))
        files.push({ rel: rel ? `${rel}/${entry.name}` : entry.name, size: s.size })
      }
    }
  }
  await rec(root, '')
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return files
}

/**
 * 目录指纹。默认只哈希「路径 + 大小」——18 MB 的包也能秒回；
 * `deep` 时再逐文件哈希内容（慢，但能抓「改了内容却没改大小」）。
 */
export async function fingerprintDir(dir, { deep = false } = {}) {
  const files = await walkFiles(dir)
  const hash = createHash('sha256')
  let bytes = 0
  for (const file of files) {
    bytes += file.size
    hash.update(`${file.rel}\t${file.size}\n`)
    if (deep) {
      const digest = createHash('sha256').update(await readFile(path.join(dir, file.rel))).digest('hex')
      hash.update(digest)
    }
  }
  return { files: files.length, bytes, fingerprint: hash.digest('hex'), fileList: files.map((f) => f.rel) }
}

/** 这些不是「外呼」：回环、示例、XML 命名空间、本机占位。**导出**：downstream 的预审
 * （src/review.js）必须用同一份，否则两边的"新增域名"永远对不上。 */
export const NOISE_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|example\.(?:com|org|net)|www\.w3\.org|w3\.org|schemas?\.[a-z.]+|dsh\.internal|dsh\.local)$/i

/** 测试与文档不进扫描面（它们不随代码执行）。**客户端代码要进**：2026-11-12 实测过，
 * 只跳 client*.js 会让"基线"比"预审"少一批域名，于是任何更新都被误判成新增外呼。 */
export const SCAN_SKIP_DIR = new Set(['node_modules', 'test', 'tests', '__tests__', 'docs', 'dist', 'build'])
export const SCAN_SKIP_FILE = /(?:^|\/)(?:.*\.min\.js|.*\.map)$/i
export const CODE_EXT = /\.(?:mjs|cjs|js|ts)$/i
export const MAX_SCAN_BYTES = 4 * 1024 * 1024

/** 一个 host 要像个域名才算。 */
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/

/** 可选 userinfo 要吃掉，否则 "https://user:pass@host/x" 会报成 "user"。wss 也是外呼。 */
const URL_HOST = /(?:https?|wss?):\/\/(?:[^/@\s]*@)?([a-z0-9][a-z0-9.-]*)/gi
/** `net.connect({host:'x'})` / `{ hostname: 'x' }` 这类不带协议的字面量。 */
const HOST_LITERAL = /\bhost(?:name)?\s*:\s*['"`]([a-z0-9][a-z0-9.-]*\.[a-z]{2,})['"`]/gi

/**
 * 去掉注释（`//` 与 `/* *\/`），但保留字符串字面量里的内容。
 *
 * 为什么：注释里的 URL 不执行。2026-11-13 真机上 `@michengai/dsh-im-connect` 1.0.37 被
 * 预审判成"新增外呼域名 t.me"，实际那 6 处 t.me 全在**注释**里（解释"用户粘贴的 Telegram
 * 链接怎么解析"）。把注释当外呼 = 假阳性，会把正常更新挡掉。
 * 写的是小状态机而不是正则，因为要先分清"这是不是字符串里的 //"（例如 'https://x'）。
 */
export function stripComments(text) {
  if (typeof text !== 'string' || !text) return ''
  let out = ''
  let state = null // null | "'" | '"' | '`' | '//' | '/*'
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const d = text[i + 1]
    if (state === null) {
      if (c === '/' && d === '/') { state = '//'; out += '  '; i += 1; continue }
      if (c === '/' && d === '*') { state = '/*'; out += '  '; i += 1; continue }
      if (c === "'" || c === '"' || c === '`') state = c
      out += c
      continue
    }
    if (state === '//') {
      if (c === '\n') { state = null; out += c } else out += ' '
      continue
    }
    if (state === '/*') {
      if (c === '*' && d === '/') { state = null; out += '  '; i += 1 } else out += c === '\n' ? '\n' : ' '
      continue
    }
    if (c === '\\') { out += c + (d ?? ''); i += 1; continue }
    if (c === state) state = null
    out += c
  }
  return out
}

/** 从文本里抓出所有 https?:// 的 host（去噪、去重前，保留重复用于计数）。只认代码，不认注释。 */
export function extractHosts(text) {
  if (typeof text !== 'string' || !text) return []
  const code = stripComments(text)
  const out = []
  for (const match of code.matchAll(URL_HOST)) {
    const host = match[1].toLowerCase().replace(/\.$/, '')
    if (!host || NOISE_HOST.test(host) || !DOMAIN.test(host)) continue
    out.push(host)
  }
  for (const match of code.matchAll(HOST_LITERAL)) {
    const host = match[1].toLowerCase().replace(/\.$/, '')
    if (!host || NOISE_HOST.test(host) || !DOMAIN.test(host)) continue
    out.push(host)
  }
  return out
}

/** 去重排序版的 extractHosts —— 预审与体检共用这一份。 */
export function scanTextHosts(text) {
  return [...new Set(extractHosts(text))].sort()
}

/** 会发起网络或进程调用的写法；命中数本身就是信号。 */
const CALL_PATTERNS = [
  /\bfetch\s*\(/g,
  /\bhttps?\.request\s*\(/g,
  /\bnet\.connect\s*\(/g,
  /\bnew\s+WebSocket\s*\(/g,
  /\bchild_process\b/g,
  /\bexecFile\s*\(/g,
  /\bspawn\s*\(/g,
]

/**
 * 静态扫出一个包「准备连谁」。启发式，不是证明：
 * 只看字符串字面量里的 host，完全由变量拼出来的 host 抓不到。
 */
export async function scanEgressHosts(dir) {
  const hosts = new Map()
  let calls = 0
  async function rec(current, rel) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIR.has(entry.name)) continue
        await rec(path.join(current, entry.name), childRel)
        continue
      }
      if (!entry.isFile() || !CODE_EXT.test(entry.name) || SCAN_SKIP_FILE.test(childRel)) continue
      const abs = path.join(current, entry.name)
      const s = await stat(abs)
      if (s.size > MAX_SCAN_BYTES) continue
      const text = await readFile(abs, 'utf8')
      for (const pattern of CALL_PATTERNS) {
        const hits = text.match(pattern)
        if (hits) calls += hits.length
      }
      for (const host of extractHosts(text)) {
        const previous = hosts.get(host) ?? { host, count: 0, where: '' }
        previous.count += 1
        if (!previous.where) previous.where = childRel
        hosts.set(host, previous)
      }
    }
  }
  await rec(dir, '')
  const list = [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host))
  return { hosts: list.map((h) => h.host), detail: list, calls }
}

/** 包目录位置：profile 的 node_modules 下（pnpm 在 Windows 上用 hoisted 布局，实体就在这里）。 */
export function packageDir(profile, name) {
  return path.join(profile, 'node_modules', name)
}

export function ledgerPath(home) {
  return path.join(home, 'plugin-guard', 'ledger.json')
}


export async function loadLedger(home) {
  const file = ledgerPath(home)
  if (!existsSync(file)) return { version: LEDGER_VERSION, packages: {} }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.packages !== 'object') {
      return { version: LEDGER_VERSION, packages: {} }
    }
    return { version: LEDGER_VERSION, packages: parsed.packages }
  } catch {
    return { version: LEDGER_VERSION, packages: {} }
  }
}

export async function saveLedger(home, ledger) {
  const file = ledgerPath(home)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/** 版本 + 指纹 + 域名的一次观测。 */
export async function observe(profile, name, { deep = false } = {}) {
  const dir = packageDir(profile, name)
  if (!existsSync(dir)) return { name, present: false }
  const manifestPath = path.join(dir, 'package.json')
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {}
  const fp = await fingerprintDir(dir, { deep })
  const scan = await scanEgressHosts(dir)
  const patch = manifest?.dsh?.bundle?.patch
  const entry = resolveEntry(manifest)
  return {
    name,
    present: true,
    version: manifest.version ?? null,
    entry,
    entryExists: existsSync(path.join(dir, entry)),
    patch: typeof patch === 'string' ? patch : null,
    patchExists: typeof patch === 'string' && existsSync(path.join(dir, patch)),
    files: fp.files,
    bytes: fp.bytes,
    fingerprint: fp.fingerprint,
    hosts: scan.hosts,
    calls: scan.calls,
  }
}

/** 与上次记录比对，返回人话差异。 */
export function diffObservation(previous, current) {
  if (!current.present) return ['包目录不存在']
  if (!previous) return ['首次记录（无历史可比）']
  const notes = []
  if (previous.version !== current.version) notes.push(`版本 ${previous.version ?? '?'} → ${current.version ?? '?'}`)
  if (previous.files !== current.files) notes.push(`文件数 ${previous.files} → ${current.files}`)
  if (previous.fingerprint !== current.fingerprint) notes.push('文件指纹变化')
  const before = new Set(previous.hosts ?? [])
  const after = new Set(current.hosts ?? [])
  const added = [...after].filter((h) => !before.has(h))
  const removed = [...before].filter((h) => !after.has(h))
  if (added.length) notes.push(`新增外呼域名：${added.join(', ')}`)
  if (removed.length) notes.push(`消失的外呼域名：${removed.join(', ')}`)
  return notes
}

function pad(value, width) {
  const text = String(value ?? '')
  return text.length >= width ? text : text + ' '.repeat(width - text.length)
}

/** 探针：入口 / bundle patch / 本地状态文件 / 本机端口。返回 { problems, passes, health }。 */
export async function probeAll({ dshHome, profileDir, probesFile } = {}) {
  const names = collectThirdParty(profileDir).map((p) => p.name)
  const probes = loadProbes(probesFile)
  const problems = []
  const passes = []
  // Per-package health: the update/replace decision needs "which package is broken",
  // not just one flat list of sentences (see decide.js).
  const health = {}
  // `structural`: the package on disk is incomplete (dir/entry/patch/files) — only this may
  // justify replacing it. `runtime`: a probe says it is not working right now (port closed,
  // state file missing) — that is reported, never auto-replaced: a closed port is not a
  // dead project.
  const note = (name, text, { structural = false } = {}) => {
    problems.push(text)
    if (!health[name]) health[name] = { ok: true, problems: [], structural: false, missing: false }
    health[name].ok = false
    health[name].problems.push(text)
    if (structural) health[name].structural = true
  }
  const ctx = { home: dshHome, profile: profileDir }
  for (const name of names) {
    const dir = packageDir(profileDir, name)
    if (!existsSync(dir)) {
      // An absent package is an install problem, not an abandoned project.
      note(name, `${name}：包目录不存在`, { structural: true })
      health[name].missing = true
      continue
    }
    const current = await observe(profileDir, name)
    if (!current.entryExists) note(name, `${name}：入口 ${current.entry} 不存在`, { structural: true })
    if (current.patch && !current.patchExists) note(name, `${name}：bundle patch ${current.patch} 不存在`, { structural: true })
    if (current.files === 0) note(name, `${name}：目录里没有任何文件`, { structural: true })

    const spec = probes[name]
    if (!spec) continue
    for (const template of spec.files ?? []) {
      const file = expandPath(template, ctx)
      if (!existsSync(file)) {
        note(name, `${name}：本地状态文件缺失 ${file}`)
        continue
      }
      if (/\.json$/i.test(file)) {
        try {
          parseJsonText(await readFile(file, 'utf8'))
        } catch {
          note(name, `${name}：本地状态文件解析失败 ${file}`)
        }
      }
    }
    if (Array.isArray(spec.filesAny)) {
      const any = spec.filesAny.map((t) => expandPath(t, ctx)).filter((f) => existsSync(f))
      if (!any.length) note(name, `${name}：${spec.filesAny.length} 个候选状态文件一个都没有`)
    }
    for (const template of spec.dirs ?? []) {
      const target = expandPath(template, ctx)
      try {
        const stats = await stat(target)
        if (!stats.isDirectory()) note(name, `${name}：${target} 不是目录`)
      } catch {
        note(name, `${name}：目录缺失 ${target}`)
      }
    }
    if (typeof spec.port === 'number') {
      const open = await portOpen(spec.port)
      if (open) passes.push(`${name}：127.0.0.1:${spec.port} 在监听`)
      else note(name, `${name}：127.0.0.1:${spec.port} 没在监听`)
    }
  }
  return { problems, passes, health }
}

/**
 * 一次完整体检：比对每个第三方包「和上次比变了什么」，再跑探针，最后把结果写回日记账。
 * 这是插件自检的唯一入口——不再 spawn 任何外部脚本，也不再需要任何路径配置。
 *
 * @param {{dshHome: string, profileDir: string, deep?: boolean, probesFile?: string}} input
 * @returns {Promise<{text: string, changed: number, problems: string[], passes: string[],
 *   health: object, deps: Array<{name: string, spec: string}>}>}
 */
export async function buildReport({ dshHome, profileDir, deep = false, probesFile } = {}) {
  const thirdParty = collectThirdParty(profileDir)
  const ledger = await loadLedger(dshHome)
  // Snapshot before this run overwrites it: the update phase compares the new version's
  // egress hosts against what the previously installed version talked to.
  const baseline = { ...ledger.packages }
  const rows = []
  const observations = {}
  let changed = 0

  for (const { name } of thirdParty) {
    const current = await observe(profileDir, name, { deep })
    const previous = ledger.packages[name]
    const notes = diffObservation(previous, current)
    if (!current.present || notes.some((n) => !n.startsWith('首次记录'))) changed += 1
    rows.push({ name, current, notes })
    observations[name] = current
    if (current.present) ledger.packages[name] = { ...current, checkedAt: new Date().toISOString() }
  }
  await saveLedger(dshHome, ledger)

  const { problems, passes, health } = await probeAll({ dshHome, profileDir, probesFile })

  const lines = [`第三方插件：${rows.length} 个，${changed} 个有变化`]
  for (const row of rows) {
    const c = row.current
    lines.push(
      `${pad(row.name, 46)} ${pad(c.present ? c.version : '缺失', 10)} ` +
        `${pad(c.present ? `${c.files} 文件` : '-', 12)} ${row.notes.length ? row.notes.join('；') : '无变化'}`,
    )
  }
  lines.push('')
  lines.push(
    problems.length === 0
      ? `探针：${rows.length} 个包的入口、patch 与本地状态都在位`
      : `探针失败 ${problems.length} 项：\n${problems.map((p) => `  ${p}`).join('\n')}`,
  )
  if (passes.length) lines.push(passes.map((p) => `  ${p}`).join('\n'))
  lines.push('')
  lines.push('说明：这是「和上次比变了没有」，不是「安不安全」。')

  // `deps` + `health` are what the update/replace layer needs; `text` stays the human report.
  return { text: lines.join('\n'), changed, problems, passes, health, deps: thirdParty, baseline, observations }
}