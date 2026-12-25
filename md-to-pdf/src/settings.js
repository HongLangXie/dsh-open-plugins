/**
 * This plugin's settings and conversion history.
 *
 * Both live under `<DSH_HOME>/md-to-pdf/` -- never in the workspace, which is a
 * repository rule (AGENTS.md 铁律 3: runtime data belongs in `<DSH_HOME>`).
 *
 * ```
 * <DSH_HOME>/md-to-pdf/settings.json   { "outputDir": "", "toc": false, ... }
 * <DSH_HOME>/md-to-pdf/history.json    [ { "at": "...", "ok": true, ... } ]
 * <DSH_HOME>/md-to-pdf/tmp/<run>/      scratch, removed after every conversion
 * ```
 *
 * Settings are stored here rather than edited into the profile's
 * `cordis.patch.yml`: that file is the profile's own override layer, and
 * rewriting its YAML from code would scramble the user's comments and layout.
 * A separate JSON file is cleaner and the settings page can read and write it
 * directly. A `config` value coming from the profile only acts as a fallback
 * default (see {@link mergeConfig}).
 */
import path from 'node:path'

import { readJson, writeJsonAtomic } from './json-store.js'

/** Directory name under DSH_HOME; same as the plugin short name. */
export const WORK_DIR_NAME = 'md-to-pdf'

/** Upper bound on one conversion. Every command the plugin runs is bounded. */
export const DEFAULT_TIMEOUT_MS = 120_000

/** Below this a real conversion cannot finish; above it a hung run holds the slot too long. */
export const MIN_TIMEOUT_MS = 5_000
export const MAX_TIMEOUT_MS = 600_000

export const DEFAULT_HISTORY_LIMIT = 10
export const MIN_HISTORY_LIMIT = 1
export const MAX_HISTORY_LIMIT = 50

export const DEFAULT_SETTINGS = Object.freeze({
  /** Empty means "next to the input file". */
  outputDir: '',
  toc: false,
  keepDocx: false,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  historyLimit: DEFAULT_HISTORY_LIMIT,
  /** Empty means "probe for it" (see src/probe.js). */
  pythonPath: '',
  libreofficeCli: '',
})

/** Clamp a number into `[min, max]`, falling back to `fallback` when unusable. */
export function clampNumber(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** Turn any input into a legal settings object (unknown keys dropped). */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  return {
    outputDir: text(input.outputDir),
    toc: input.toc === true,
    keepDocx: input.keepDocx === true,
    timeoutMs: clampNumber(input.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    historyLimit: clampNumber(input.historyLimit, MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT),
    pythonPath: text(input.pythonPath),
    libreofficeCli: text(input.libreofficeCli),
  }
}

/**
 * Disk settings win; the profile's `config` only fills in what the file never
 * mentioned. Presence is tested with `in`, not truthiness: `toc: false` written
 * on disk is a decision and must not be overridden by a profile default.
 */
export function mergeConfig(fileSettings, configDefaults) {
  const file = normalizeSettings(fileSettings)
  const fallback = normalizeSettings(configDefaults)
  const source = fileSettings && typeof fileSettings === 'object' ? fileSettings : {}
  const merged = {}
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    merged[key] = Object.hasOwn(source, key) ? file[key] : fallback[key]
  }
  return merged
}

/** `<DSH_HOME>/md-to-pdf` */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

export function settingsFile(dshHome) {
  return path.join(pluginDir(dshHome), 'settings.json')
}

export function historyFile(dshHome) {
  return path.join(pluginDir(dshHome), 'history.json')
}

/** Scratch space for the intermediate docx and the not-yet-final pdf. */
export function tmpDir(dshHome) {
  return path.join(pluginDir(dshHome), 'tmp')
}

/** Read settings; a missing file yields the defaults. */
export async function readSettings(dshHome) {
  return normalizeSettings(await readJson(settingsFile(dshHome)))
}

/** Merge a patch into the stored settings and write the result back. */
export async function writeSettings(dshHome, patch) {
  const current = await readJson(settingsFile(dshHome))
  const merged = normalizeSettings({ ...(current ?? {}), ...(patch ?? {}) })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

/** Effective settings: the file, with profile values as fallback. */
export async function loadSettings(dshHome, configDefaults = {}) {
  return mergeConfig(await readJson(settingsFile(dshHome)), configDefaults)
}

/**
 * Read the history, newest first.
 *
 * Anything that is not an object is dropped rather than trusted: the file is on
 * disk and a hand edit must not be able to break the settings page.
 */
export async function readHistory(dshHome, limit = DEFAULT_HISTORY_LIMIT) {
  const raw = await readJson(historyFile(dshHome))
  const list = Array.isArray(raw) ? raw.filter((item) => item && typeof item === 'object') : []
  return {
    records: list.slice(0, clampNumber(limit, MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT)),
    total: list.length,
  }
}

/** Prepend one record, keeping at most `limit` of them. */
export async function appendHistory(dshHome, record, limit = DEFAULT_HISTORY_LIMIT) {
  const cap = clampNumber(limit, MIN_HISTORY_LIMIT, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT)
  const raw = await readJson(historyFile(dshHome))
  const list = Array.isArray(raw) ? raw.filter((item) => item && typeof item === 'object') : []
  const next = [record, ...list].slice(0, cap)
  await writeJsonAtomic(historyFile(dshHome), next)
  return next
}

/** Drop the whole history (the settings page has a button for it). */
export async function clearHistory(dshHome) {
  await writeJsonAtomic(historyFile(dshHome), [])
}
