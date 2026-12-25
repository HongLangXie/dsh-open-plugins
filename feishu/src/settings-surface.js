/**
 * Settings surface for the 「飞书」 settings section.
 *
 * The tab and the tools both read `<DSH_HOME>/feishu/settings.json`; this module is the one
 * place that turns it into "what the form shows" and "what a form save is allowed to write".
 *
 * Rules that keep the UI honest:
 *   - reading returns the **effective** values (defaults filled in), so the form always shows
 *     what the plugin will actually use;
 *   - writing only accepts keys that `SETTING_FIELDS` declares, and every value goes through
 *     `normalizeSettings()`, so a stray `0` or `999999` from the form is clamped, not stored;
 *   - secrets have no field here: the app secret lives in the host credential service only.
 */
import { DEFAULTS, SETTING_FIELDS, normalizeSettings, readSettings, writeSettings } from './settings.js'

/** The keys the settings form edits, with the label and range each one keeps. */
export const FORM_FIELDS = Object.freeze([
  { key: 'cacheTtlMinutes', label: '笔记缓存过期（分钟）', min: 1, max: 10080 },
  { key: 'backupVersions', label: '覆盖前旧版最多留几份（0=不留）', min: 0, max: 20 },
  { key: 'backupRetentionDays', label: '旧版保留天数（0=只按份数）', min: 0, max: 365 },
  { key: 'versionSweepHours', label: '定时清理间隔（小时，0=不自动清）', min: 0, max: 720 },
  { key: 'searchCount', label: '搜索返回条数', min: 1, max: 200 },
  { key: 'requestIntervalMs', label: '接口最小间隔（毫秒）', min: 300, max: 600000 },
])

const FIELD_KEYS = new Set(FORM_FIELDS.map((field) => field.key))

/** Effective settings for the form: defaults filled in, self-describing for the UI. */
export async function readSettingsSurface(dshHome) {
  const stored = await readSettings(dshHome)
  const effective = normalizeSettings(stored)
  return {
    values: effective,
    defaults: DEFAULTS,
    fields: FORM_FIELDS.map((field) => ({ ...field })),
    appId: effective.appId,
    targetFolderToken: effective.targetFolderToken,
  }
}

/**
 * Apply what the form sent: only form keys, only numbers, then re-read the effective values.
 * Returns `{ values, changed }`; `changed` lists the keys that actually moved.
 */
export async function writeSettingsSurface(dshHome, patch) {
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const before = normalizeSettings(await readSettings(dshHome))
  const next = {}
  const changed = []
  for (const [key, value] of Object.entries(input)) {
    if (!FIELD_KEYS.has(key) || !SETTING_FIELDS.includes(key)) continue
    const number = Number(value)
    if (!Number.isFinite(number)) continue
    // 表单里越界的数字按字段范围夹紧，而不是悄悄回到默认值——用户填 9999 就该得到上限。
    const field = FORM_FIELDS.find((item) => item.key === key)
    next[key] = Math.min(field.max, Math.max(field.min, Math.round(number)))
    if (before[key] !== number) changed.push(key)
  }
  if (Object.keys(next).length) await writeSettings(dshHome, next)
  return { values: normalizeSettings(await readSettings(dshHome)), changed }
}
