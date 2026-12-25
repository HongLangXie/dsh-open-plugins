// 设置：默认值写在插件里，盘上 settings.json 优先，profile 的 config 只当兜底。
// 刻意不引 schemastery（仓库约定：插件零依赖，见 docs/设计/jira.md 第 67-91 行）。
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** 频率档位。off 是默认之外最保守的选择，但开机自检才是使用者要的默认。 */
export const MODES = Object.freeze(['off', 'boot', 'daily', 'weekly'])

/** 允许自动升到哪一档：patch=只补丁；minor=补丁+次版本（0.x 的次版本按大改算）；any=全放行。 */
export const UPDATE_SCOPES = Object.freeze(['patch', 'minor', 'any'])

export const DEFAULTS = Object.freeze({
  mode: 'boot',
  hour: 9,
  weekday: 1,
  delaySeconds: 90,
  archive: true,
  waitMinutes: 10,
  agentPreset: '',
  // 更新与填补（0.5.0 起）
  autoUpdate: true,
  updateScope: 'any',
  staleDays: 7,
  autoReplace: true,
  maxUpdates: 3,
  maxReplacements: 1,
  retryAfterDays: 7,
  // 版本适配（0.6.0 起）：DSH 升版后，把自己维护的（link: 本机源码）插件的 peer 范围
  // 并进当前运行时版本，下次重启生效；第三方 registry 包走临时放行（见下一行）。
  autoAdaptCompat: true,
  maxAdapts: 10,
  // 第三方临时放行（2026-12-22 起）：被版本门槛挡住、符号级判定 symbols-ok 的第三方，
  // 按宿主原生精确版本豁免临时放行（每轮至多 maxExempts 个），崩了由 crash-guard 只关它。
  autoExemptCompat: true,
  maxExempts: 5,
  // 自建填补的会话要落在放这个仓库的工作区里；空 = 自动找含 deep-seek-harness-plug-in 的工作区。
  repoPath: '',
  // 永不自动更新的包（例如自己就是 shell 引擎的 dsh-bash-native）：只报"有新版本"，不动手。
  skipPackages: [],
  // 已人工确认过的外呼域名：{ "<包名>": ["host", ...] }。审过的域名不用每次升级再审一遍。
  allowedHosts: {},
})
function hostMap(value, fallback = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback
  const out = {}
  for (const [name, hosts] of Object.entries(value)) {
    if (!name || !Array.isArray(hosts)) continue
    const list = hosts.filter((h) => typeof h === 'string' && h.trim()).map((h) => h.trim().toLowerCase()).slice(0, 50)
    if (list.length) out[name] = list
  }
  return out
}

function stringList(value, fallback = []) {
  if (!Array.isArray(value)) return fallback
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()).slice(0, 50)
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

function int(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 把「盘上设置 / profile 配置 / 默认值」合成一份可用的设置。
 * 盘上优先：设置页改的就是盘上那份，改完最迟一个 tick 生效。
 *
 * @param {{disk?: object, patch?: object}} input
 * @returns {object} 规整后的设置
 */
export function normalizeSettings({ disk = {}, patch = {} } = {}) {
  const pick = (key) => (disk[key] !== undefined ? disk[key] : patch[key])
  const mode = MODES.includes(pick('mode')) ? pick('mode') : DEFAULTS.mode
  return {
    mode,
    hour: int(pick('hour'), DEFAULTS.hour, 0, 23),
    weekday: int(pick('weekday'), DEFAULTS.weekday, 0, 6),
    delaySeconds: int(pick('delaySeconds'), DEFAULTS.delaySeconds, 10, 3600),
    waitMinutes: int(pick('waitMinutes'), DEFAULTS.waitMinutes, 1, 120),
    archive: pick('archive') === undefined ? DEFAULTS.archive : Boolean(pick('archive')),
    agentPreset: text(pick('agentPreset'), DEFAULTS.agentPreset),
    // 更新与填补：全部有界（名额 + 冷却 + 阈值），坏值一律夹回默认。
    autoUpdate: pick('autoUpdate') === undefined ? DEFAULTS.autoUpdate : Boolean(pick('autoUpdate')),
    updateScope: UPDATE_SCOPES.includes(pick('updateScope')) ? pick('updateScope') : DEFAULTS.updateScope,
    staleDays: int(pick('staleDays'), DEFAULTS.staleDays, 1, 90),
    autoReplace: pick('autoReplace') === undefined ? DEFAULTS.autoReplace : Boolean(pick('autoReplace')),
    maxUpdates: int(pick('maxUpdates'), DEFAULTS.maxUpdates, 1, 10),
    maxReplacements: int(pick('maxReplacements'), DEFAULTS.maxReplacements, 1, 3),
    retryAfterDays: int(pick('retryAfterDays'), DEFAULTS.retryAfterDays, 1, 30),
    autoAdaptCompat: pick('autoAdaptCompat') === undefined ? DEFAULTS.autoAdaptCompat : Boolean(pick('autoAdaptCompat')),
    maxAdapts: int(pick('maxAdapts'), DEFAULTS.maxAdapts, 1, 20),
    autoExemptCompat: pick('autoExemptCompat') === undefined ? DEFAULTS.autoExemptCompat : Boolean(pick('autoExemptCompat')),
    maxExempts: int(pick('maxExempts'), DEFAULTS.maxExempts, 1, 20),
    repoPath: text(pick('repoPath'), DEFAULTS.repoPath),
    skipPackages: stringList(pick('skipPackages'), DEFAULTS.skipPackages),
    allowedHosts: hostMap(pick('allowedHosts'), DEFAULTS.allowedHosts),
  }
}

/** `<DSH_HOME>/guard-check/settings.json`。 */
export function settingsFile(dshHome) {
  return path.join(dshHome, 'guard-check', 'settings.json')
}

/** 读盘上设置；坏文件当空（绝不让一个坏 JSON 让插件加载失败）。 */
export async function readSettings(dshHome) {
  try {
    const raw = await readFile(settingsFile(dshHome), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Atomic settings write (same-directory tmp + rename). Both writers (the tool and the
 * settings page) go through here: a half-written settings.json used to parse as `{}` and
 * silently fall back to defaults — including `autoUpdate: true`.
 */
export async function writeSettings(dshHome, settings) {
  const { writeFile, rename, rm, mkdir } = await import('node:fs/promises')
  const file = settingsFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}
