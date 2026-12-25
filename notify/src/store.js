/**
 * 通知的存储层：历史通知（notifications.json）+ 设置（settings.json）+ 外部投递队列（inbox.jsonl）。
 * 游标：inbox-state.json（按字节偏移，清空历史/重载后不重复入库）。
 *
 * 纯 Node 内置模块，零依赖。所有写盘都是「写临时文件再 rename」的原子写；
 * 读坏文件时按空处理，不让一条坏记录拖垮整个通知页。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

export const DEFAULT_SETTINGS = Object.freeze({
  retentionDays: 30,
  sound: 'dingdong',
  volume: 0.7,
  soundEnabled: true,
  popupEnabled: true,
  flashEnabled: true,
  customSoundPath: '',
})

export const SOUNDS = Object.freeze(['none', 'dingdong', 'crisp', 'soft', 'triple', 'custom'])

const MAX_ITEMS = 2000
const MAX_TITLE = 200
const MAX_TEXT = 4000
const MAX_SOURCE = 120
const MAX_ID = 120

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function asBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/** 把一份补丁叠到当前设置上；非法值回落到当前值（不抛错）。 */
export function normalizeSettings(patch, current = DEFAULT_SETTINGS) {
  const base = { ...DEFAULT_SETTINGS, ...(current ?? {}) }
  const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const merged = { ...base, ...src }
  return {
    retentionDays: clampInt(merged.retentionDays, 0, 3650, base.retentionDays),
    sound: SOUNDS.includes(merged.sound) ? merged.sound : base.sound,
    volume: clampNumber(merged.volume, 0, 1, base.volume),
    soundEnabled: asBool(merged.soundEnabled, base.soundEnabled),
    popupEnabled: asBool(merged.popupEnabled, base.popupEnabled),
    flashEnabled: asBool(merged.flashEnabled, base.flashEnabled),
    customSoundPath: typeof merged.customSoundPath === 'string' ? merged.customSoundPath.trim() : '',
  }
}

/** 把一条外部/工具投递的记录整理成存储形状；没有标题也没有正文时返回 null。 */
export function normalizeRecord(input, nowMs = Date.now(), { keepRead = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, MAX_TITLE) : ''
  const text = typeof input.text === 'string' ? input.text.slice(0, MAX_TEXT) : ''
  if (!title && !text) return null
  const rawId = typeof input.id === 'string' ? input.id.trim() : ''
  const id = (rawId || `n-${nowMs.toString(36)}-${randomUUID().slice(0, 8)}`).slice(0, MAX_ID)
  const parsedTime = typeof input.time === 'string' ? Date.parse(input.time) : NaN
  const time = Number.isNaN(parsedTime) ? new Date(nowMs).toISOString() : new Date(parsedTime).toISOString()
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null
  const workspacePath = typeof input.workspacePath === 'string' && input.workspacePath.trim() ? input.workspacePath.trim() : null
  return {
    id,
    time,
    title: title || text.slice(0, 80),
    text,
    source: typeof input.source === 'string' ? input.source.trim().slice(0, MAX_SOURCE) : '',
    sessionId,
    workspacePath,
    read: keepRead ? input.read === true : false,
    readAt: keepRead && typeof input.readAt === 'string' ? input.readAt : null,
  }
}

/** 外部投递行没有 id 时，用整行内容的哈希当 id，保证重复轮询不会重复入库。 */
export function lineId(line) {
  return `h-${createHash('sha1').update(line).digest('hex').slice(0, 16)}`
}

export function createStore({ dir, now = () => Date.now(), logger } = {}) {
  if (typeof dir !== 'string' || dir === '') throw new Error('notify store: dir 必填')
  const notificationsPath = path.join(dir, 'notifications.json')
  const settingsPath = path.join(dir, 'settings.json')
  const inboxPath = path.join(dir, 'inbox.jsonl')
  const inboxStatePath = path.join(dir, 'inbox-state.json')
  const warn = (message) => logger?.warn?.(`notify: ${message}`)

  let items = []
  let settings = { ...DEFAULT_SETTINGS }
  let inboxOffset = 0

  const ensureDir = () => { mkdirSync(dir, { recursive: true }) }

  const readJson = (file, fallback) => {
    try {
      if (!existsSync(file)) return fallback
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
      warn(`读 ${path.basename(file)} 失败，按空处理：${error.message}`)
      return fallback
    }
  }

  const writeJson = (file, value) => {
    ensureDir()
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  const pruneList = (list, currentSettings, nowMs) => {
    const days = currentSettings.retentionDays
    let next = list
    if (days > 0) {
      const cutoff = nowMs - days * 86_400_000
      next = next.filter((item) => {
        const t = Date.parse(item.time)
        return Number.isNaN(t) || t >= cutoff
      })
    }
    if (next.length > MAX_ITEMS) next = next.slice(next.length - MAX_ITEMS)
    return next
  }

  const load = () => {
    const raw = readJson(notificationsPath, { items: [] })
    const list = Array.isArray(raw?.items) ? raw.items : []
    items = list.map((row) => normalizeRecord(row, now(), { keepRead: true })).filter(Boolean)
    settings = normalizeSettings(readJson(settingsPath, {}), DEFAULT_SETTINGS)
    const inboxState = readJson(inboxStatePath, { offset: 0 })
    inboxOffset = Number.isFinite(inboxState?.offset) ? Math.max(0, Math.trunc(inboxState.offset)) : 0
    const before = items.length
    items = pruneList(items, settings, now())
    if (items.length !== before) saveItems()
    return { items: listAll(), settings: { ...settings } }
  }

  const saveItems = () => writeJson(notificationsPath, { version: 1, items })
  const saveSettings = () => writeJson(settingsPath, settings)

  const listAll = () => [...items].reverse().sort((a, b) => Date.parse(b.time) - Date.parse(a.time))

  const summary = () => {
    const unread = items.reduce((n, item) => n + (item.read ? 0 : 1), 0)
    const latest = items.reduce((best, item) => (best === null || item.time > best ? item.time : best), null)
    return { unread, total: items.length, latest }
  }

  const add = (input) => {
    const record = normalizeRecord(input, now())
    if (record === null) return { item: null, added: false }
    const existing = items.find((item) => item.id === record.id)
    if (existing) return { item: existing, added: false }
    const days = settings.retentionDays
    if (days > 0) {
      const t = Date.parse(record.time)
      if (!Number.isNaN(t) && t < now() - days * 86_400_000) return { item: null, added: false }
    }
    items.push(record)
    items = pruneList(items, settings, now())
    saveItems()
    return { item: record, added: true }
  }

  const markRead = (ids, read = true) => {
    const wanted = new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [])
    let changed = 0
    for (const item of items) {
      if (!wanted.has(item.id)) continue
      if (item.read === read) continue
      item.read = read
      item.readAt = read ? new Date(now()).toISOString() : null
      changed += 1
    }
    if (changed > 0) saveItems()
    return changed
  }

  const markAllRead = () => {
    let changed = 0
    const at = new Date(now()).toISOString()
    for (const item of items) {
      if (item.read) continue
      item.read = true
      item.readAt = at
      changed += 1
    }
    if (changed > 0) saveItems()
    return changed
  }

  const clear = () => {
    const count = items.length
    items = []
    saveItems()
    return count
  }

  const getSettings = () => ({ ...settings })

  const saveSettingsPatch = (patch) => {
    settings = normalizeSettings(patch, settings)
    const before = items.length
    items = pruneList(items, settings, now())
    saveSettings()
    if (items.length !== before) saveItems()
    return { ...settings }
  }

  const pruneNow = () => {
    const before = items.length
    items = pruneList(items, settings, now())
    if (items.length !== before) saveItems()
    return before - items.length
  }

  /**
   * 从 inbox.jsonl 的游标处读**完整行**并入库；游标落盘在 inbox-state.json。
   * 这样清空历史或插件重载后不会把旧行重新当成新通知；文件被截短时游标归零。
   */
  const ingestFile = () => {
    const added = []
    if (!existsSync(inboxPath)) return added
    let buf
    try { buf = readFileSync(inboxPath) } catch (error) { warn(`读 inbox.jsonl 失败：${error.message}`); return added }
    if (buf.length < inboxOffset) inboxOffset = 0
    if (buf.length === inboxOffset) return added
    const text = buf.subarray(inboxOffset).toString('utf8')
    const lastNewline = text.lastIndexOf('\n')
    if (lastNewline < 0) return added
    const complete = text.slice(0, lastNewline)
    for (const rawLine of complete.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue
      if (typeof record.id !== 'string' || record.id.trim() === '') record.id = lineId(line)
      const result = add(record)
      if (result.added) added.push(result.item)
    }
    inboxOffset += Buffer.byteLength(text.slice(0, lastNewline + 1), 'utf8')
    writeJson(inboxStatePath, { offset: inboxOffset })
    return added
  }

  return {
    dir,
    inboxPath,
    notificationsPath,
    settingsPath,
    load,
    list: listAll,
    summary,
    add,
    markRead,
    markAllRead,
    clear,
    getSettings,
    saveSettings: saveSettingsPatch,
    pruneNow,
    ingestFile,
  }
}
// hmr probe 15:26:19
