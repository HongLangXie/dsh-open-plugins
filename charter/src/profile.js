/**
 * Repo plugins vs. the current profile: "is this plugin actually wired in?"
 *
 * Real incident (2026-10-19): a new plugin was merged, `pnpm run check` was green, the tests were
 * green — and it **never ran once**, because nobody added it to the profile
 * (`<DSH_HOME>/profiles/<name>/package.json`: `dependencies` *and* `dsh.profile.bundles`).
 * A plugin nobody mounted is dead code that looks alive — exactly what a self-check is for.
 *
 * Two hard rules (design: `docs/设计/charter强制规范.md` 3.4):
 *   1. **read-only** — this module only lists directories and parses JSON;
 *   2. **local by nature** — the question only makes sense for the profile this host is running,
 *      so a profile that cannot be resolved (other machine, another profile, no environment) is
 *      **"unchecked"**, never a violation. Guessing here would turn a useful check into a
 *      false-alarm machine (需求：换机器要能优雅跳过，不许误报).
 *
 * And one downgrade (2026-10-31): a missing dependency / bundle is reported as a **fact**
 * (`插件装配 N/M …`), not as a violation — it is a profile configuration choice, and half the
 * violations in the real ledger were exactly this. The module still computes the mismatch; it just
 * no longer calls it "返工".
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'

/** Report label (one **fact** line since 2026-10-31: `✓ 插件装配 N/M …`). */
export const PROFILE_CHECK = '插件装配'
/** Repo plugins are the `dsh-plugin-*` packages (插件规范 第八节：包名 = `dsh-plugin-<目录名>`). */
export const PLUGIN_NAME_PREFIX = 'dsh-plugin-'

/** Read a JSON file: `undefined` when it is missing/unreadable, throws when it is malformed. */
export async function readJsonFile(target) {
  let text
  try {
    text = await readFile(target, 'utf8')
  } catch {
    return undefined
  }
  // A BOM (PowerShell writes one by default) would make `JSON.parse` fail on a perfectly good
  // profile manifest — strip it. Read-only either way.
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}

/**
 * Where is the profile this host is running?
 *
 * Order: explicit config (`profileName`) → `DSH_PROFILE` → the basename of `DSH_PROFILE_DIR`.
 * `undefined` means "cannot tell", and the caller records that as **unchecked** — never as a
 * violation.
 *
 * @param {{ env?: object, dshHome?: string, profileName?: string }} [input]
 * @returns {{ name: string, dir: string, manifest: string } | undefined}
 */
export function resolveProfile({ env = process.env, dshHome, profileName } = {}) {
  const envDir = nonEmpty(env?.DSH_PROFILE_DIR)
  const name = nonEmpty(profileName) ?? nonEmpty(env?.DSH_PROFILE) ?? nonEmpty(envDir ? path.basename(envDir) : '')
  if (!name) return undefined
  // Trust `DSH_PROFILE_DIR` only when it is the directory of that same profile; otherwise rebuild
  // the path from `DSH_HOME`, so a stale env var cannot point us at somebody else's profile.
  const dir = envDir && path.basename(envDir) === name
    ? path.resolve(envDir)
    : path.join(dshHome ?? resolveDshHome(env), 'profiles', name)
  return { name, dir, manifest: path.join(dir, 'package.json') }
}

/**
 * The repo's own plugins: `plugins/<dir>/package.json` whose `name` is a `dsh-plugin-*` package.
 * Anything else (a scaffold, a helper directory, a manifest that does not parse) is simply not part
 * of this check — `pnpm run check` is what validates plugin shape.
 *
 * @param {string} pluginsDir
 * @param {{ readManifest?: Function }} [deps]
 * @returns {Promise<Array<{ dir: string, name: string, manifest: string }>>}
 */
export async function listRepoPlugins(pluginsDir, { readManifest = readJsonFile } = {}) {
  const entries = await readdir(pluginsDir, { withFileTypes: true })
  const plugins = []
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const manifest = path.join(pluginsDir, entry.name, 'package.json')
    let pkg
    try {
      pkg = await readManifest(manifest)
    } catch {
      continue // a malformed manifest is `check-plugins`' business, not this check's
    }
    const name = nonEmpty(pkg?.name)
    if (!name || !name.startsWith(PLUGIN_NAME_PREFIX)) continue
    plugins.push({ dir: entry.name, name, manifest })
  }
  return plugins
}

/**
 * The verdict for one repo + one profile. Never throws: every "cannot tell" comes back as
 * `unchecked` with the reason, so the report can say "未核" instead of inventing a violation.
 *
 * @param {object} input
 * @param {string} input.repoDir repo root (its `plugins/` is scanned)
 * @param {string} [input.dshHome] `<DSH_HOME>` (defaults to `resolveDshHome(env)`)
 * @param {object} [input.env] environment to read the profile from (defaults to `process.env`)
 * @param {string} [input.profileName] config override: pin the profile by name
 * @param {object} [input.deps] injectable IO for tests (`listPlugins` / `readManifest`)
 * @returns {Promise<{ check: string, status: 'pass'|'mismatch'|'unchecked', detail?: string, violations: object[], facts: string[] }>}
 */
export async function checkProfileWiring({ repoDir, dshHome, env = process.env, profileName, deps = {} } = {}) {
  const listPlugins = deps.listPlugins ?? listRepoPlugins
  const readManifest = deps.readManifest ?? readJsonFile
  const violations = []
  const facts = []
  const unchecked = (detail) => ({ check: PROFILE_CHECK, status: 'unchecked', detail, violations, facts })

  const profile = resolveProfile({ env, dshHome, profileName })
  if (!profile) {
    return unchecked('取不到当前 profile 名（环境里没有 DSH_PROFILE / DSH_PROFILE_DIR）—— 这条只对本机当前 profile 有意义')
  }

  let plugins
  try {
    plugins = await listPlugins(path.join(repoDir, 'plugins'), { readManifest })
  } catch (error) {
    return unchecked(`读不到仓库的 plugins/（${oneLine(error?.message ?? error) || '未知原因'}）`)
  }
  if (!plugins.length) return unchecked(`仓库 plugins/ 下没有 ${PLUGIN_NAME_PREFIX}* 插件`)

  let manifest
  try {
    manifest = await readManifest(profile.manifest)
  } catch (error) {
    return unchecked(`profile 清单读不出来（${oneLine(error?.message ?? error) || '不是合法 JSON'}）：${profile.manifest}`)
  }
  if (!manifest || typeof manifest !== 'object') return unchecked(`profile 清单不存在：${profile.manifest}`)

  const dependencies = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}
  const bundles = manifest?.dsh?.profile?.bundles
  // No `bundles` array = a profile shape this check does not know. Say "unchecked" rather than
  // claiming that every dependency is disabled.
  if (!Array.isArray(bundles)) return unchecked(`profile ${profile.name} 的清单里没有 dsh.profile.bundles 数组（形状不认识）`)

  const enabled = new Set(bundles.map((item) => String(item)))
  // **Not a violation** (2026-10-31 推敲): whether a plugin is mounted is a *profile configuration
  // choice* — a repo plugin may be deliberately left out of this machine's profile, and while work
  // is in progress it is normal for the two lists to disagree. Reporting it as "返工" (the old
  // behaviour) made 3 of the 4 real-world violations in the ledger noise. It becomes one fact line
  // instead, naming at most three offenders so the line stays short.
  const missing = []
  for (const plugin of plugins) {
    if (!Object.prototype.hasOwnProperty.call(dependencies, plugin.name)) missing.push(`${plugin.name}（没装配）`)
    else if (!enabled.has(plugin.name)) missing.push(`${plugin.name}（没启用）`)
  }
  const wired = plugins.length - missing.length
  const shown = missing.slice(0, 3)
  const more = missing.length > shown.length ? ` 等 ${missing.length} 个` : ''
  facts.push(`插件装配 ${wired}/${plugins.length} 在本机 profile ${profile.name}${missing.length ? `（缺：${shown.join('、')}${more}）` : ''}`)
  return { check: PROFILE_CHECK, status: missing.length ? 'mismatch' : 'pass', violations: [], facts }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}
