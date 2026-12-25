/**
 * 插件自己的设置：**清理触发方式**（手动 / 定时）与定时的间隔档位。
 *
 * 存在 `<DSH_HOME>/residue/settings.json`，形态是**裸 JSON 对象**（与 `git-backup` 的 settings.json 一致）：
 *
 * ```json
 * { "cleanTrigger": "manual", "cleanIntervalDays": 1 }
 * ```
 *
 * 为什么自己存一份而不用 profile 的 `cordis.patch.yml`：那是 profile 的配置覆盖层，
 * 用代码去改它的 YAML 会把使用者的注释与格式一起搅乱；自己一份 JSON 更干净，界面也能直接读写。
 * profile 里传进来的 `config` 只当**兜底默认值**（见 {@link mergeConfig}）。
 *
 * 间隔是**固定档位**（1 / 3 / 7 天），不接受自由输入：定时动作必须一眼看得出上限，
 * 而"用户随手填个 0.5 天"正是原则 7 要挡的那种无界写法。
 */
import path from 'node:path'

import { readJson, writeJsonAtomic } from './json-store.js'

/** 插件在 DSH_HOME 下的工作目录名（与插件短名一致）。 */
export const WORK_DIR_NAME = 'residue'

/** 可选的触发方式：`manual` = 只按按钮；`scheduled` = 到点自己清。 */
export const TRIGGERS = Object.freeze(['manual', 'scheduled'])

/** 定时的间隔档位（天）。**固定三档**，界面上就是三个按钮。 */
export const INTERVAL_TIERS = Object.freeze([1, 3, 7])

/** 触发频率下限：**不得低于每天一次**（原则 7：不许秒级/分钟级轮询）。 */
export const MIN_INTERVAL_DAYS = 1

/** 档位上限（最大的那一档）。 */
export const MAX_INTERVAL_DAYS = 7

export const DEFAULT_INTERVAL_DAYS = 1

export const DEFAULT_SETTINGS = Object.freeze({
  // 默认**手动**：定时清理是使用者显式打开才会有的动作。
  cleanTrigger: 'manual',
  cleanIntervalDays: DEFAULT_INTERVAL_DAYS,
})

/**
 * 间隔天数规整：只认 1 / 3 / 7 三档，**低于一天一律夹到一天**。
 *
 * 非数字、空值一律回默认（1 天）；2~4 天夹到 3 天；5 天以上夹到 7 天。
 * 不做"四舍五入到最近档"是因为它要对**下限**保证成立（原则 7），一步到位的分段更不容易错。
 * @param {unknown} value
 * @returns {number} 1 | 3 | 7
 */
export function normalizeIntervalDays(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_INTERVAL_DAYS
  const days = Number(value)
  if (!Number.isFinite(days)) return DEFAULT_INTERVAL_DAYS
  if (days < 2) return 1
  if (days < 5) return 3
  return MAX_INTERVAL_DAYS
}

/** 把任意输入规整成一份合法设置（缺字段用默认值，不认识的字段丢掉）。 */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    cleanTrigger: input.cleanTrigger === 'scheduled' ? 'scheduled' : 'manual',
    cleanIntervalDays: normalizeIntervalDays(input.cleanIntervalDays),
  }
}

/**
 * 合并：profile 传进来的 config 只做**兜底默认值**，盘上的 settings.json 优先。
 * 这样"使用者没在界面上改过"时才吃 profile 的配置，改过就以界面为准。
 */
export function mergeConfig(fileSettings, configDefaults) {
  const file = normalizeSettings(fileSettings)
  const fallback = normalizeSettings(configDefaults)
  // 按"字段在不在"判断，不能按真假值——`cleanIntervalDays` 的合法值都是真值，但写法要一致
  const pick = (key) => (fileSettings && key in fileSettings ? file[key] : fallback[key])
  return { cleanTrigger: pick('cleanTrigger'), cleanIntervalDays: pick('cleanIntervalDays') }
}

/** 插件的根目录：`<DSH_HOME>/residue`。 */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** 设置文件路径：`<DSH_HOME>/residue/settings.json`。 */
export function settingsFile(dshHome) {
  return path.join(pluginDir(dshHome), 'settings.json')
}

/** 定时状态文件路径（上次执行时间、失败计数、暂停）：`<DSH_HOME>/residue/schedule-state.json`。 */
export function stateFile(dshHome) {
  return path.join(pluginDir(dshHome), 'schedule-state.json')
}

/** 证据目录：`<DSH_HOME>/residue/runs/`（每次定时执行落盘一份）。 */
export function runsDir(dshHome) {
  return path.join(pluginDir(dshHome), 'runs')
}

/** 读设置（不存在就是默认值）。 */
export async function readSettings(dshHome) {
  return normalizeSettings(await readJson(settingsFile(dshHome)))
}

/** 写设置：与现有内容合并后原子写回。 */
export async function writeSettings(dshHome, patch) {
  const current = await readJson(settingsFile(dshHome))
  const merged = normalizeSettings({ ...(current ?? {}), ...(patch ?? {}) })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

/** 生效设置 = 盘上的 settings.json，缺失的字段用 profile 的兜底值。 */
export async function loadSettings(dshHome, configDefaults = {}) {
  return mergeConfig(await readJson(settingsFile(dshHome)), configDefaults)
}
