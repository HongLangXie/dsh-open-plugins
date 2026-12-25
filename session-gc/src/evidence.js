/**
 * 证据：每一轮清理都落一份 JSON，谁删了什么、为什么删、失败了没有。
 *
 * 为什么单独一个文件而不是留在 `schedule.js` 里：证据的读写（落盘、修剪、列表、删除）
 * 与"该不该跑"是两件事，前者只跟目录打交道、后者是纯判据。拆开之后两边都能单独测。
 *
 * ## 为什么每轮都要留证据
 *
 * 删除是不可恢复的动作（虽然先进隔离区），所以"这次为什么删它"必须能事后回答：
 * 档位是多少、年龄怎么算的、哪些被跳过了、跳过理由是什么。没有这份记录，
 * 使用者看到会话少了一个时只能猜。
 *
 * ## 有界
 *
 * 只保留最近 {@link EVIDENCE_KEEP} 份：证据目录不能无限长，否则它就变成新的垃圾源——
 * 那正是这个插件要解决的问题。
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { workDir } from './home.js'

/** 证据文件只保留最近这么多份。 */
export const EVIDENCE_KEEP = 100

/** 证据目录。 */
export function runsDir(dshHome) {
  return path.join(workDir(dshHome), 'runs')
}

const text = (value) => String(value ?? '').trim()

/**
 * 写一份证据，并顺手修剪掉过老的。
 * @param {string} dshHome
 * @param {object} payload
 * @returns {Promise<string>} 文件路径
 */
export async function writeEvidence(dshHome, payload) {
  const dir = runsDir(dshHome)
  await mkdir(dir, { recursive: true })
  const stamp = new Date(payload?.startedAt ?? Date.now()).toISOString().replace(/[:.]/g, '-').replace('Z', '')
  const file = path.join(dir, `${stamp}-${Math.random().toString(36).slice(2, 6)}.json`)
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')

  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort()
    const excess = names.slice(0, Math.max(0, names.length - EVIDENCE_KEEP))
    for (const name of excess) {
      await rm(path.join(dir, name), { force: true }).catch(() => {})
    }
  } catch {
    // 修剪失败不影响"这份证据已经落盘"这件事。
  }
  return file
}

/**
 * 最近的证据清单（界面与工具共用）。
 * @param {string} dshHome
 * @param {number} [limit]
 * @returns {Promise<object[]>}
 */
export async function listEvidence(dshHome, limit = 20) {
  const dir = runsDir(dshHome)
  let names
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort().reverse()
  } catch {
    return []
  }
  const out = []
  for (const name of names.slice(0, limit)) {
    const full = path.join(dir, name)
    let payload = null
    try {
      payload = JSON.parse(await readFile(full, 'utf8'))
    } catch {
      payload = null
    }
    let bytes = 0
    try {
      bytes = (await stat(full)).size
    } catch {
      bytes = 0
    }
    out.push({
      file: name,
      startedAt: payload?.startedAt ?? null,
      finishedAt: payload?.finishedAt ?? null,
      mode: payload?.mode ?? null,
      result: payload?.lastResult ?? null,
      retentionTier: payload?.retention?.tier ?? null,
      deleted: Array.isArray(payload?.deleted) ? payload.deleted.length : null,
      failed: Array.isArray(payload?.failed) ? payload.failed.length : null,
      blocked: payload?.blocked ?? null,
      bytes,
    })
  }
  return out
}

/**
 * 读一份证据的全文（界面上点开看详情）。
 * @param {string} dshHome
 * @param {string} file
 * @returns {Promise<object|null>}
 */
export async function readEvidence(dshHome, file) {
  const name = text(file)
  if (!isSafeEvidenceName(name)) return null
  try {
    return JSON.parse(await readFile(path.join(runsDir(dshHome), name), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 删掉一份证据记录（只是删记录，不碰隔离区里的东西）。
 * @param {string} dshHome
 * @param {string} file
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function removeEvidence(dshHome, file) {
  const name = text(file)
  if (!isSafeEvidenceName(name)) return { ok: false, error: '文件名不合法' }
  try {
    await rm(path.join(runsDir(dshHome), name), { force: true })
    return { ok: true }
  } catch (cause) {
    return { ok: false, error: String(cause?.message ?? cause) }
  }
}

/**
 * 文件名守卫：不许带路径分隔符与穿越段。
 * @param {string} name
 * @returns {boolean}
 */
export function isSafeEvidenceName(name) {
  const value = text(name)
  if (value === '') return false
  if (value.includes('/') || value.includes('\\') || value.includes('..')) return false
  return value.endsWith('.json')
}
