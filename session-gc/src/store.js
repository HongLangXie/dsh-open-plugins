/**
 * 设置与调度状态的落盘（`settings.json` / `schedule-state.json`）。
 *
 * 与 `residue` 同源：自己存一份裸 JSON，而不是去改 profile 的 `cordis.patch.yml`
 * （那是配置覆盖层，用代码改会把使用者的注释与格式一起搅乱）。
 * profile 里传进来的 `config` 只当**兜底默认值**。
 *
 * 单独一个文件的理由：`schedule.js` 要同时管判据、执行、定时器，
 * 再把"文件长什么样"塞进去就超 450 行了。这里只做读写与形状兜底。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { workDir } from './home.js'
import { normalizeSettings } from './settings.js'

/** 状态文件的初始形状。全部字段都有确定类型，读坏了也能兜回来。 */
export const EMPTY_STATE = Object.freeze({
  lastRunAt: 0,
  lastResult: null,
  lastMessage: '',
  lastBatch: null,
  evidenceFile: null,
  consecutiveFailures: 0,
  paused: false,
  pausedReason: null,
})

/** 设置文件。 */
export function settingsFile(dshHome) {
  return path.join(workDir(dshHome), 'settings.json')
}

/** 状态文件。 */
export function stateFile(dshHome) {
  return path.join(workDir(dshHome), 'schedule-state.json')
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temp, file)
}

/**
 * 读设置（文件优先，profile 传进来的当兜底）。
 * @param {string} dshHome
 * @param {object} [defaults]
 * @returns {Promise<object>}
 */
export async function loadSettings(dshHome, defaults = {}) {
  const raw = await readJson(settingsFile(dshHome), null)
  return normalizeSettings(raw ?? {}, defaults)
}

/**
 * 写设置（浅合并进已有文件）。
 * @param {string} dshHome
 * @param {object} patch
 * @param {object} [defaults]
 * @returns {Promise<object>}
 */
export async function writeSettings(dshHome, patch, defaults = {}) {
  const current = (await readJson(settingsFile(dshHome), {})) ?? {}
  const merged = { ...current, ...(patch ?? {}) }
  const normalized = normalizeSettings(merged, defaults)
  await writeJsonAtomic(settingsFile(dshHome), normalized)
  return normalized
}

/**
 * 读调度状态。
 * @param {string} dshHome
 * @returns {Promise<object>}
 */
export async function readScheduleState(dshHome) {
  const raw = await readJson(stateFile(dshHome), null)
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_STATE }
  return {
    ...EMPTY_STATE,
    ...raw,
    lastRunAt: Number.isFinite(Number(raw.lastRunAt)) ? Number(raw.lastRunAt) : 0,
    consecutiveFailures: Number.isFinite(Number(raw.consecutiveFailures)) ? Number(raw.consecutiveFailures) : 0,
    paused: raw.paused === true,
  }
}

/**
 * 写调度状态（浅合并）。
 * @param {string} dshHome
 * @param {object} patch
 * @param {number} [now]
 * @returns {Promise<object>}
 */
export async function writeScheduleState(dshHome, patch, now = Date.now()) {
  const current = await readScheduleState(dshHome)
  const next = { ...current, ...(patch ?? {}), updatedAt: now }
  await writeJsonAtomic(stateFile(dshHome), next)
  return next
}
