/**
 * DSH 更新前预检（2026-12-22 使用者要求）：
 *
 *   「以后 dsh 更新前如果点击了更新选项，那么就先检测有什么插件可能不能用，然后弹窗提示我来询问我是否更新。」
 *
 * 口径：
 *   - 只读：不改 profile、不碰安装包、不替谁授权或关闭插件。
 *   - 版本门槛判据与宿主 `dsh-app-boot/src/plugin-compatibility.ts` 的 `evaluatePluginCompatibility` 一致：
 *     `engines.dsh` 优先且单独决定；否则每条 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 都要满足；
 *     `workspace:^` / `workspace:~` / `workspace:*` 按目标版本算；预发布标签参与范围（includePrerelease）。
 *     manifest 形状不合法时宿主会抛错拒载，这里同样列为风险，不吞掉。
 *   - 「已启用」= 在 `dsh.profile.bundles` 里；不在的列为「已关闭」（更新后仍保持关闭）。
 *   - 目标版本：优先用更新提示给的版本；同时（若给了 channel）查一次 Desktop 更新 feed 取最新版，
 *     两者都有时取较高者，避免更新提示过期。feed 的版本是 Desktop 发布版本；本机发布里它与随附的
 *     DSH 运行时同版本（desktop-runtime.json 的 release.version），预检按它估算目标运行时版本。
 *   - 只覆盖**版本门槛**这一层；运行时 API 变化（能加载但调用报错）不在静态预检范围内，不暗示安全。
 */
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { readJson, readPluginManifest, parseVersion, compareVersions, satisfies } from './compat.js'

const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
export const UPDATE_CHANNELS = Object.freeze(['stable', 'develop', 'nightly'])

/** 宿主 `semver.valid` 的严格口径：不接受前导 v、不接受残缺版本。 */
export function validVersion(value) {
  return typeof value === 'string' && STRICT_SEMVER.test(value)
}

function objectOf(value, field) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`)
  return value
}

/**
 * 复刻宿主 `evaluatePluginCompatibility` 的版本门槛部分（不含豁免——豁免只对当前运行时生效，升级后仍被挡）。
 * @returns {{unmet: Record<string, string>, error?: string}}
 */
export function hostRequirements(manifest, targetVersion) {
  try {
    if (!validVersion(targetVersion)) throw new Error(`Invalid dsh runtime version: ${JSON.stringify(targetVersion)}; expected a semantic version`)
    const fields = objectOf(manifest, 'Plugin manifest')
    const engines = Object.hasOwn(fields, 'engines') ? objectOf(fields.engines, 'Plugin manifest engines') : {}
    let unmet = {}
    if (Object.hasOwn(engines, 'dsh')) {
      const range = engines.dsh
      if (typeof range !== 'string') throw new Error('Plugin manifest engines.dsh must be a string')
      if (!satisfies(targetVersion, range)) unmet = { 'engines.dsh': range }
    } else if (Object.hasOwn(fields, 'peerDependencies')) {
      const peers = objectOf(fields.peerDependencies, 'Plugin manifest peerDependencies')
      for (const [name, range] of Object.entries(peers)) {
        if (typeof range !== 'string') throw new Error(`Plugin manifest peerDependencies[${JSON.stringify(name)}] must be a string`)
        if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
        const requirement = ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? targetVersion : range
        if (requirement.trim() === '' || !satisfies(targetVersion, requirement)) unmet[name] = range
      }
    }
    if (Object.keys(unmet).length > 0) {
      for (const field of ['name', 'version']) {
        if (typeof fields[field] !== 'string' || fields[field].trim() === '') throw new Error(`Plugin manifest ${field} must be a non-empty string when dsh requirements are unmet`)
      }
    }
    return { unmet }
  } catch (error) {
    return { unmet: {}, error: String(error?.message ?? error) }
  }
}

const PLATFORM_WIRE = { win32: 'desktop-win', darwin: 'desktop-mac', linux: 'desktop-linux' }

/** 找本机 Desktop 的 `app-update.yml`（feed 地址与默认通道）。找不到返回 null。 */
export function readUpdateFeed({ env = process.env, execPath = process.execPath, resourcesPath = process.resourcesPath, asarPath = null } = {}) {
  const candidates = []
  if (typeof env.DSH_DESKTOP_APP_UPDATE_YML === 'string' && env.DSH_DESKTOP_APP_UPDATE_YML.trim()) candidates.push(env.DSH_DESKTOP_APP_UPDATE_YML.trim())
  if (typeof resourcesPath === 'string' && resourcesPath) candidates.push(path.join(resourcesPath, 'app-update.yml'))
  if (typeof execPath === 'string' && execPath) candidates.push(path.join(path.dirname(execPath), 'resources', 'app-update.yml'))
  if (typeof env.DSH_INSTALL_DIR === 'string' && env.DSH_INSTALL_DIR.trim()) {
    let dir = env.DSH_INSTALL_DIR.trim()
    for (let i = 0; i < 8; i += 1) {
      candidates.push(path.join(dir, 'app-update.yml'))
      candidates.push(path.join(dir, 'resources', 'app-update.yml'))
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  if (typeof asarPath === 'string' && asarPath) candidates.push(path.join(path.dirname(asarPath), 'app-update.yml'))
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf8')
      const url = /^url:\s*['"]?([^'"\s#]+)/m.exec(text)?.[1]
      if (!url) continue
      const channel = /^channel:\s*['"]?([^'"\s#]+)/m.exec(text)?.[1] ?? 'stable'
      return { file, url, defaultChannel: UPDATE_CHANNELS.includes(channel) ? channel : 'stable' }
    } catch {
      // 继续试下一个位置
    }
  }
  return null
}

/**
 * 查 Desktop 更新 feed（`<url>/<channel>.yml`）拿最新 Desktop 发布版本。只读、有超时。
 * @returns {Promise<{ok: true, version: string, channel: string} | {ok: false, error: string, channel?: string}>}
 */
export async function latestDesktopVersion({
  channel = 'stable', env = process.env, execPath = process.execPath, resourcesPath = process.resourcesPath, asarPath = null,
  fetchFn = globalThis.fetch, currentVersion = null, timeoutMs = 8000,
} = {}) {
  if (!UPDATE_CHANNELS.includes(channel)) return { ok: false, error: `不支持的更新通道 ${channel}` }
  if (typeof fetchFn !== 'function') return { ok: false, error: '当前运行环境没有 fetch' }
  const feed = readUpdateFeed({ env, execPath, resourcesPath, asarPath })
  if (!feed) return { ok: false, error: '找不到 Desktop 的 app-update.yml，读不到更新地址', channel }
  const url = `${feed.url.replace(/\/+$/, '')}/${channel}.yml`
  const platform = PLATFORM_WIRE[process.platform] ?? 'desktop-win'
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const ver = validVersion(currentVersion) ? currentVersion : '0.0.0'
  try {
    const response = await fetchFn(url, {
      headers: {
        'x-dsh-config-version': '0',
        'x-client-update-channel': channel,
        'x-client-channel-source': 'default',
        'x-client-version': ver,
        'x-client-bundled-dsh-version': ver,
        'x-client-platform': platform,
        'x-client-arch': arch,
      },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    })
    if (!response || !response.ok) return { ok: false, error: `更新地址返回 HTTP ${response?.status ?? '?'}`, channel }
    const text = await response.text()
    const version = /^version:\s*['"]?([^\s'"]+)/m.exec(text)?.[1]
    if (!validVersion(version)) return { ok: false, error: '更新 feed 里没有可用的版本号', channel }
    return { ok: true, version, channel }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), channel }
  }
}

/**
 * 更新前预检主入口（只读）。
 *
 * @param {object} input
 * @param {string} input.profileDir
 * @param {string} [input.targetVersion] 更新提示给的版本（可为空；空时靠 channel 查 feed）
 * @param {string} [input.channel] Desktop 更新通道（stable / develop / nightly）；给了就查一次 feed 取最新版
 * @param {string|null} [input.currentVersion] 当前运行时版本（默认由调用方传入或 null）
 * @param {Function} [input.fetchFn] 测试注入
 * @returns {Promise<{ok: boolean, error?: string, code?: string, targetVersion?: string, currentVersion?: string|null,
 *   rows?: Array<object>, counts?: {enabled: number, disabled: number, installed: number},
 *   feed?: {checked: boolean, channel?: string, version?: string, error?: string}}>}
 */
export async function preflightUpdate({ profileDir, targetVersion = '', channel = '', currentVersion = null, fetchFn = undefined, feedOptions = {} } = {}) {
  if (typeof profileDir !== 'string' || !profileDir) return { ok: false, code: 'bad-request', error: '缺少 profileDir' }
  const hint = typeof targetVersion === 'string' ? targetVersion.trim() : ''
  if (hint && !validVersion(hint)) return { ok: false, code: 'bad-version', error: `目标 DSH 版本 ${JSON.stringify(hint)} 不是合法的语义化版本` }
  const pkg = await readJson(path.join(profileDir, 'package.json'))
  if (!pkg) return { ok: false, code: 'no-profile', error: '读不到 profile 的 package.json' }
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}

  // 目标版本：提示版本 + (可选) feed 最新版，取较高者。
  const candidates = hint ? [hint] : []
  const feed = { checked: false }
  if (UPDATE_CHANNELS.includes(channel)) {
    feed.checked = true
    feed.channel = channel
    const latest = await latestDesktopVersion({ channel, fetchFn, currentVersion, ...feedOptions })
    if (latest.ok) { feed.version = latest.version; candidates.push(latest.version) } else feed.error = latest.error
  }
  if (!candidates.length) {
    return { ok: false, code: 'target-unknown', error: `无法确定目标版本：${feed.error ?? '没有目标版本，也没有可查询的更新通道'}`, feed }
  }
  const target = candidates.sort(compareVersions).at(-1)
  const now = validVersion(currentVersion) ? currentVersion : null

  const rows = []
  for (const [name, spec] of Object.entries(dependencies)) {
    const manifest = await readPluginManifest(profileDir, name)
    const kind = typeof spec === 'string' && /^link:/i.test(spec.trim()) ? 'link' : 'registry'
    const enabled = bundles.includes(name)
    if (!manifest) {
      rows.push({ name, version: null, kind, enabled, unmet: {}, problem: 'manifest', message: '读不到插件 manifest（node_modules 里没有或 package.json 损坏），宿主也加载不了', currentlyUnmet: false, fix: 'none' })
      continue
    }
    const result = hostRequirements(manifest, target)
    if (result.error) {
      rows.push({ name, version: typeof manifest.version === 'string' ? manifest.version : null, kind, enabled, unmet: {}, problem: 'invalid-manifest', message: result.error, currentlyUnmet: false, fix: 'none' })
      continue
    }
    if (Object.keys(result.unmet).length === 0) continue
    const enginesOnly = Object.hasOwn(result.unmet, 'engines.dsh')
    // 自己维护的 link 插件：只有 peer 不满足时可被 guard-check 的版本适配自动放宽（engines.dsh 是作者意图，不碰）。
    const fix = kind === 'link' && !enginesOnly ? 'adapt' : 'none'
    const currentlyUnmet = now ? Object.keys(hostRequirements(manifest, now).unmet ?? {}).length > 0 : false
    rows.push({
      name, version: typeof manifest.version === 'string' ? manifest.version : null, kind, enabled,
      unmet: result.unmet, problem: null, message: null, currentlyUnmet, fix,
    })
  }
  rows.sort((a, b) => (Number(b.enabled) - Number(a.enabled)) || a.name.localeCompare(b.name))
  return {
    ok: true,
    targetVersion: target,
    currentVersion: now,
    rows,
    counts: { enabled: rows.filter((r) => r.enabled).length, disabled: rows.filter((r) => !r.enabled).length, installed: Object.keys(dependencies).length },
    feed,
  }
}
