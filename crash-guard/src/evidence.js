/**
 * 「崩溃证据」的采集：只读日志目录，不碰 profile。
 *
 * ## 为什么判据要两条（2026-11-26 补第二条）
 *
 * 崩溃保护与"使用者主动关插件"留下的 profile 字段**完全同形**（bundles 少 + patch 小），
 * 只有崩溃日志能把两者分开。原来的判据只有一条：
 *
 *   ① `crash-*.log` 的 mtime 在**最近 30 分钟**内（`RECENT_CRASH_WINDOW_MS`）。
 *
 * 2026-11-26 的真机事故证明不够：12:43 崩、13:31 才重启——中间隔了 48 分钟，
 * 30 分钟窗口整个错过，crash-guard 于是判"使用者主动关闭，不动"，插件一直没回来。
 *
 * 所以补第二条：
 *
 *   ② 崩溃日志比**最新一份健康快照**（`cordis.patch.yml.bak-good-*`）更新。
 *
 * 健康快照是配置健康时主动存的（见 `snapshot.js`），"崩得比它晚"＝上次健康之后崩过。
 * 它不受"多久才重启"影响，只要崩溃后没人再存过健康快照就一直成立。
 *
 * 两条**任一**成立就算有证据（`heal.js` 里 OR）。都读不到一律当"没有证据"——
 * 宁可少恢复一次，也不推翻使用者主动关插件的状态。
 */

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { listGoodSnapshots } from './snapshot.js'

/**
 * "最近的崩溃证据"窗口：`crash-*.log` 的 mtime 在这么久之内才算。
 *
 * 30 分钟覆盖"崩溃 → 自愈 → 重启 → 再崩"的完整循环，又短到不会把隔天的旧日志算进来。
 * 但它**只是第一条证据**，不是唯一判据（见文件头）。
 */
export const RECENT_CRASH_WINDOW_MS = 30 * 60 * 1000

/** DSH 桌面版的崩溃日志目录（Electron 的 `app.getPath('logs')` 落在这里）。 */
export function crashLogDir(env = process.env) {
  const appData = env.APPDATA
  if (!appData) return null
  return path.join(appData, '@deepseek-ai', 'dsh-desktop', 'logs')
}

/** 崩溃日志文件名：宿主自己按 `crash-<时间戳>-<来源>.log` 命名。 */
export const CRASH_LOG_NAME = /^crash-.*\.log$/i

/** 列出崩溃日志的 `{ name, mtimeMs }`；读不到目录就空数组（永不抛）。 */
async function listCrashLogs(env = process.env) {
  const dir = crashLogDir(env)
  if (!dir) return []
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isFile() || !CRASH_LOG_NAME.test(entry.name)) continue
    try {
      const info = await stat(path.join(dir, entry.name))
      found.push({ name: entry.name, mtimeMs: info.mtimeMs })
    } catch {
      // 读不到就跳过这一份
    }
  }
  return found
}

/**
 * 最近有没有崩溃证据（第一条判据）。
 *
 * @param {{ now?: number, windowMs?: number, env?: NodeJS.ProcessEnv }} [input]
 * @returns {Promise<boolean>}
 */
export async function hasRecentCrash({
  now = Date.now(),
  windowMs = RECENT_CRASH_WINDOW_MS,
  env = process.env,
} = {}) {
  for (const log of await listCrashLogs(env)) {
    const age = now - log.mtimeMs
    // 时钟回拨（age < 0）不算证据：时间戳不可信时按"没有证据"处理。
    if (age >= 0 && age <= windowMs) return true
  }
  return false
}

/**
 * 最新一份健康快照（`cordis.patch.yml.bak-good-*`）的 mtime；一份都没有就 `null`。
 *
 * @param {string | null | undefined} dir profile 目录
 * @returns {Promise<number | null>}
 */
export async function newestGoodSnapshotMtime(dir) {
  if (!dir) return null
  let names = []
  try {
    names = await listGoodSnapshots(dir)
  } catch {
    return null
  }
  let newest = null
  for (const name of names) {
    try {
      const info = await stat(path.join(dir, name))
      if (newest === null || info.mtimeMs > newest) newest = info.mtimeMs
    } catch {
      // 读不到就跳过这一份
    }
  }
  return newest
}

/**
 * 崩溃日志是否比**最新健康快照**更新（= 上次健康之后崩过，第二条判据）。
 *
 * 没有健康快照时返回 `false`：没有锚点就分不开"崩溃保护"与"使用者主动关插件"，
 * 按老规矩宁可不动。
 *
 * @param {{ dir?: string | null, env?: NodeJS.ProcessEnv }} [input]
 * @returns {Promise<boolean>}
 */
export async function hasCrashSinceSnapshot({ dir = null, env = process.env } = {}) {
  const snapshotMtime = await newestGoodSnapshotMtime(dir)
  if (snapshotMtime === null) return false
  const logs = await listCrashLogs(env)
  if (!logs.length) return false
  return logs.some((log) => log.mtimeMs > snapshotMtime)
}
