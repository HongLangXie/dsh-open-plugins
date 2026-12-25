/**
 * Finding the two external programs this plugin drives.
 *
 * Nothing is installed and nothing is bundled: the DSH runtime already ships
 * `python-docx` (inside its Python) and LibreOffice Kit (inside its Node
 * package). So the whole job here is *locating* them, and -- when locating
 * fails -- saying exactly what was looked for, so the failure is diagnosable
 * instead of being a mysterious "conversion failed".
 *
 * Search order for each program (first hit wins):
 *   1. the explicit path from settings.json (`pythonPath` / `libreofficeCli`)
 *   2. an environment variable (`DSH_MD2PDF_PYTHON` / `DSH_MD2PDF_LO_CLI`)
 *   3. the DSH runtime under `<DSH_HOME>/dsh-runtimes/`
 *   4. the DSH installation, derived from the running Node executable
 *
 * Everything is reported as data (`{ ok, path, source, tried }`), so callers can
 * both use it and print it.
 */
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/** Environment variable overrides, checked before any probe. */
export const PYTHON_ENV_VAR = 'DSH_MD2PDF_PYTHON'
export const LIBREOFFICE_ENV_VAR = 'DSH_MD2PDF_LO_CLI'

/** How far up from the Node executable to look for the installation root. */
const MAX_ANCESTORS = 8

/**
 * Bound on the last-resort installation search: at most this many directories
 * are examined per drive, and never more than two levels deep. The search only
 * runs when every cheap source has already failed, so its cost is paid exactly
 * when a good error message is worth the milliseconds.
 */
const MAX_DISCOVERY_DIRS = 400
const DISCOVERY_DEPTH = 2

/** The relative location of the LibreOffice Kit CLI inside a DSH installation. */
const LO_CLI_RELATIVE = path.join('resources', 'app.asar.unpacked', 'dsh', 'node_modules',
  '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js')

async function isFile(target) {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Expand the `*` segments of an absolute path pattern by listing directories.
 * Example: `C:\a\*\python.exe` -> every `C:\a\<dir>\python.exe`.
 */
export async function expandPattern(pattern) {
  const absolute = path.resolve(pattern)
  const root = path.parse(absolute).root
  const rest = absolute.slice(root.length).split(path.sep).filter(Boolean)
  let current = [root]
  for (const segment of rest) {
    const next = []
    for (const base of current) {
      if (segment !== '*') {
        next.push(path.join(base, segment))
        continue
      }
      let entries = []
      try {
        entries = await readdir(base, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory()) next.push(path.join(base, entry.name))
      }
    }
    current = next
  }
  return current
}

/**
 * Candidate installation roots, derived from the Node executable that is
 * running this plugin.
 *
 * The host Node lives at `<install>/resources/runtime/<name>/dependencies/node/
 * bin/node.exe`, so the installation root is the ancestor holding `resources/`.
 * A development checkout is not of that shape; there the probe simply finds
 * nothing and the caller reports the paths it tried.
 */
export async function installRoots(execPath = process.execPath) {
  const roots = []
  let current = path.dirname(execPath)
  for (let step = 0; step < MAX_ANCESTORS; step += 1) {
    const resources = path.join(current, 'resources')
    if (await isDirectory(resources)) {
      roots.push({ root: current, resources })
      break
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return roots
}

/**
 * Existing drive roots to search as a last resort (`C:\`, `D:\`, ... on
 * Windows; `/` elsewhere). Listing drive letters is 24 cheap `stat` calls.
 */
export function defaultDriveRoots() {
  if (process.platform !== 'win32') return ['/']
  const roots = []
  for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code += 1) {
    const letter = `${String.fromCharCode(code)}:\\`
    if (existsSync(letter)) roots.push(letter)
  }
  return roots
}

/** Does this directory look like a DSH installation? */
async function looksLikeInstall(dir) {
  return isDirectory(path.join(dir, 'resources', 'app.asar.unpacked', 'dsh'))
}

/**
 * Last-resort discovery of DSH installations, used only after the sources
 * derived from the running executable have all failed.
 *
 * This exists because `process.execPath` is not always informative: it is the
 * DSH host or the bundled runtime Node in production, but a plain system Node
 * when the plugin's own tests run -- and there the derivation finds nothing even
 * though both programs are present. Rather than make the tests special-case it,
 * the probe looks for the installation itself.
 *
 * Two sweeps, **shallow one first**, so the usual `<drive>/<Name>` layout is
 * fully covered before the rarer `<drive>/<Vendor>/<Name>` one. (Doing them in a
 * single pass is a real bug: a directory-heavy drive exhausts the budget on
 * level 2 of the first few entries and never reaches the installation sitting at
 * the top level. That is exactly what happened here -- measured, not guessed.)
 *
 * Strictly bounded: at most {@link MAX_DISCOVERY_DIRS} directories per drive,
 * {@link DISCOVERY_DEPTH} levels deep, no recursion, and every filesystem error
 * is swallowed (an unreadable drive just yields nothing).
 *
 * @param {{ driveRoots?: string[], maxDirs?: number }} [options]
 * @returns {Promise<string[]>} installation roots, shallow hits first
 */
export async function discoverInstalls(options = {}) {
  const driveRoots = options.driveRoots ?? defaultDriveRoots()
  const maxDirs = options.maxDirs ?? MAX_DISCOVERY_DIRS
  const found = []
  const budget = { left: maxDirs }

  const children = async (dir) => {
    try {
      return await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
  }

  // Sweep 1: <drive>/<Name>
  for (const drive of driveRoots) {
    for (const entry of await children(drive)) {
      if (budget.left <= 0) return found
      if (!entry.isDirectory()) continue
      budget.left -= 1
      const base = path.join(drive, entry.name)
      if (await looksLikeInstall(base)) found.push(base)
    }
  }

  if (DISCOVERY_DEPTH < 2) return found

  // Sweep 2: <drive>/<Vendor>/<Name>
  for (const drive of driveRoots) {
    for (const entry of await children(drive)) {
      if (budget.left <= 0) return found
      if (!entry.isDirectory()) continue
      const base = path.join(drive, entry.name)
      if (found.includes(base)) continue
      for (const inner of await children(base)) {
        if (budget.left <= 0) return found
        if (!inner.isDirectory()) continue
        budget.left -= 1
        const candidate = path.join(base, inner.name)
        if (await looksLikeInstall(candidate)) found.push(candidate)
      }
    }
  }
  return found
}

/**
 * Every place worth looking for the runtime Python, in order.
 * @returns {Promise<Array<{ source: string, pattern: string }>>}
 */
export async function pythonCandidates(options = {}) {
  const {
    dshHome,
    env = process.env,
    pythonPath = '',
    execPath = process.execPath,
    extraRoots = [],
  } = options
  const candidates = []
  if (pythonPath) candidates.push({ source: 'settings', pattern: pythonPath })
  const fromEnv = env[PYTHON_ENV_VAR]
  if (fromEnv && fromEnv.trim()) candidates.push({ source: `env ${PYTHON_ENV_VAR}`, pattern: fromEnv.trim() })
  if (dshHome) {
    candidates.push({ source: 'DSH_HOME dsh-runtimes', pattern: path.join(dshHome, 'dsh-runtimes', '*', 'dependencies', 'python', 'python.exe') })
    candidates.push({ source: 'DSH_HOME dsh-runtimes (posix)', pattern: path.join(dshHome, 'dsh-runtimes', '*', 'dependencies', 'python', 'bin', 'python3') })
  }
  for (const { resources } of await installRoots(execPath)) {
    candidates.push({ source: 'DSH installation', pattern: path.join(resources, 'runtime', '*', 'dependencies', 'python', 'python.exe') })
    candidates.push({ source: 'DSH installation (posix)', pattern: path.join(resources, 'runtime', '*', 'dependencies', 'python', 'bin', 'python3') })
  }
  for (const root of extraRoots) {
    candidates.push({ source: '发现的 DSH 安装', pattern: path.join(root, 'resources', 'runtime', '*', 'dependencies', 'python', 'python.exe') })
    candidates.push({ source: '发现的 DSH 安装 (posix)', pattern: path.join(root, 'resources', 'runtime', '*', 'dependencies', 'python', 'bin', 'python3') })
  }
  return candidates
}

/**
 * Every place worth looking for the LibreOffice Kit CLI, in order.
 * @returns {Promise<Array<{ source: string, pattern: string }>>}
 */
export async function libreofficeCandidates(options = {}) {
  const {
    dshHome,
    profileDir = process.env.DSH_PROFILE_DIR ?? '',
    env = process.env,
    libreofficeCli = '',
    execPath = process.execPath,
    extraRoots = [],
  } = options
  const candidates = []
  if (libreofficeCli) candidates.push({ source: 'settings', pattern: libreofficeCli })
  const fromEnv = env[LIBREOFFICE_ENV_VAR]
  if (fromEnv && fromEnv.trim()) candidates.push({ source: `env ${LIBREOFFICE_ENV_VAR}`, pattern: fromEnv.trim() })
  for (const { root, resources } of await installRoots(execPath)) {
    candidates.push({ source: 'DSH installation (unpacked)', pattern: path.join(root, LO_CLI_RELATIVE) })
    candidates.push({ source: 'DSH installation', pattern: path.join(resources, 'app.asar.unpacked', '*', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js') })
  }
  if (dshHome) {
    candidates.push({ source: 'DSH_HOME', pattern: path.join(dshHome, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js') })
  }
  if (profileDir) {
    candidates.push({ source: 'profile', pattern: path.join(profileDir, 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js') })
  }
  for (const root of extraRoots) {
    candidates.push({ source: '发现的 DSH 安装 (unpacked)', pattern: path.join(root, LO_CLI_RELATIVE) })
    candidates.push({ source: '发现的 DSH 安装', pattern: path.join(root, 'resources', 'app.asar.unpacked', '*', 'node_modules', '@deepseek-ai', 'libreoffice-kit', 'lib', 'cli.js') })
  }
  return candidates
}

/**
 * Walk the candidates and return the first existing file.
 *
 * Always returns `tried`: the full list of patterns and the concrete paths each
 * expanded to. That list is what makes a failure diagnosable, so it is part of
 * the result rather than a log line.
 * @returns {Promise<{ ok: boolean, path: string|null, source: string|null, tried: Array<{source: string, pattern: string, expanded: string[]}> }>}
 */
export async function locate(candidates) {
  const tried = []
  for (const candidate of candidates) {
    const expanded = await expandPattern(candidate.pattern)
    tried.push({ source: candidate.source, pattern: candidate.pattern, expanded })
    for (const file of expanded) {
      if (await isFile(file)) return { ok: true, path: file, source: candidate.source, tried }
    }
  }
  return { ok: false, path: null, source: null, tried }
}

/**
 * Probe both programs at once.
 *
 * Order matters for cost: the cheap sources (settings, environment variables,
 * the executable's ancestor directories, `DSH_HOME`) are tried first, and the
 * bounded installation search only runs when one of them comes up empty -- which
 * is exactly the situation where a good answer is worth a few milliseconds.
 *
 * `discover: false` disables the search entirely (the unit tests use it to make
 * "not found" deterministic).
 *
 * @returns {Promise<{ python: object, libreoffice: object, node: string, discovered: string[] }>}
 */
export async function probeEnvironment(options = {}) {
  const merged = { ...options }
  const execPath = merged.execPath ?? process.execPath

  let python = await locate(await pythonCandidates(merged))
  let libreoffice = await locate(await libreofficeCandidates(merged))
  let discovered = []

  if ((!python.ok || !libreoffice.ok) && merged.discover !== false) {
    discovered = await discoverInstalls(merged.discovery ?? {})
    if (discovered.length) {
      const withRoots = { ...merged, extraRoots: [...(merged.extraRoots ?? []), ...discovered] }
      if (!python.ok) python = await locate(await pythonCandidates(withRoots))
      if (!libreoffice.ok) libreoffice = await locate(await libreofficeCandidates(withRoots))
    }
  }

  return { python, libreoffice, node: execPath, discovered }
}

/**
 * A multi-line, copy-pasteable explanation of a failed probe.
 *
 * "找不到" on its own is useless; this says which paths were tried, which
 * environment variable can override them, and that the DSH runtime usually
 * provides both programs.
 *
 * **This message is the plugin's whole "environment UI"**: the plugin has no
 * settings page (2026-11-19), so a missing program has to be fixable from the
 * failure text alone -- hand the text to a session and it can install exactly
 * what is named here.
 *
 * `envVar` is an explicit argument rather than something inferred from `label`:
 * inferring it is how the LibreOffice variable once got printed for a missing
 * Python (caught by test/probe.test.mjs).
 *
 * @param {string} label human name of the program
 * @param {{ tried: Array<{source: string, pattern: string, expanded: string[]}> }} result
 * @param {string} envVar the environment variable that overrides the probe
 * @param {string} [settingsKey] the field in settings.json that pins the path
 */
export function describeProbe(label, result, envVar, settingsKey = '') {
  const lines = [`没有找到${label}。`]
  lines.push('已按顺序尝试（来源 → 展开到的路径）：')
  for (const item of result.tried) {
    lines.push(`  - ${item.source}：${item.pattern}`)
    for (const expanded of item.expanded) lines.push(`      ${expanded}`)
    if (!item.expanded.length) lines.push('      （该目录不存在或没有任何子目录）')
  }
  lines.push('')
  lines.push('可以这样修（任选一条）：')
  lines.push(`  1) 让 dsh 装：把这段报错原样贴给会话（截图也算），让它按上面缺的东西装好后重试；`)
  lines.push(`  2) 本机已经有的话，设环境变量 ${envVar}=＜程序绝对路径＞，然后重启 DSH；`)
  if (settingsKey) lines.push(`  3) 或者写进 <DSH_HOME>/md-to-pdf/settings.json 的 ${settingsKey} 字段（本插件没有设置页，那个文件就是设置）。`)
  lines.push('')
  lines.push('这两个程序通常都由 DSH 运行时自带，真的缺了才需要装。')
  return lines.join('\n')
}
