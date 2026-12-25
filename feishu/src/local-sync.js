/**
 * Cloud → local sync for the notes mirror.
 *
 * Feishu cannot push to a desktop machine (no public callback URL), so "stay in sync" means
 * **pulling**: walk the notebooks, compare each document's `updatedAt`, and re-read only what
 * changed. Two triggers are wired outside this module:
 *   - a host timer (setting `localSyncMinutes`, default 10, 0 = off), and
 *   - immediately after a write (panel save / tool write), so our own edits land at once.
 *
 * The local mirror is a **read-only copy**: deleting a local file never touches Feishu, and a
 * missing file is simply re-fetched on the next sync.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { notesDir, relativeNotePath, safeName } from './local-notes.js'
import { bodyOfMirror, hashOf, pushLocalEdit, sameBody } from './local-push.js'

export const DEFAULT_SYNC_MINUTES = 10
export const MAX_SYNC_MINUTES = 720
export const MAX_DOCS_PER_SYNC = 60

export function syncStatePath(dshHome) {
  return path.join(dshHome, 'feishu', 'local-sync.json')
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return fallback }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 1)}\n`, 'utf8')
}

export async function readSyncState(dshHome) {
  const state = await readJson(syncStatePath(dshHome), { lastAt: 0, docs: {} })
  return { lastAt: Number(state?.lastAt) || 0, docs: state?.docs && typeof state.docs === 'object' ? state.docs : {} }
}

export async function writeSyncState(dshHome, state) {
  await writeJson(syncStatePath(dshHome), { lastAt: Number(state?.lastAt) || 0, docs: state?.docs ?? {} })
}

/** Is a pull due? `0` minutes disables automatic sync. */
export function isSyncDue({ lastAt = 0, minutes = DEFAULT_SYNC_MINUTES, now = Date.now(), force = false } = {}) {
  if (force === true) return true
  const limit = Number(minutes)
  if (!Number.isFinite(limit) || limit <= 0) return false
  if (!lastAt) return true
  return now - lastAt >= Math.min(MAX_SYNC_MINUTES, Math.round(limit)) * 60 * 1000
}

/** Walk every notebook and collect `{ id, title, type, updatedAt, notebookPath, notebookToken }`. */
export async function listAllDocuments({ api, rootToken = '', maxFolders = 200, maxDepth = 6 }) {
  const out = []
  const seen = new Set()
  const queue = [{ token: String(rootToken || ''), pathText: '', depth: 0 }]
  while (queue.length) {
    const node = queue.shift()
    const key = node.token || '(root)'
    if (seen.has(key) || seen.size >= maxFolders) continue
    seen.add(key)
    let files = []
    try {
      const listing = await api.listFiles({ folderToken: node.token || undefined, pageSize: 200 })
      files = Array.isArray(listing?.files) ? listing.files : []
    } catch {
      continue
    }
    for (const file of files) {
      const token = String(file?.token ?? '')
      if (!token) continue
      const type = String(file?.type ?? '')
      if (type === 'folder') {
        if (node.depth < maxDepth) {
          queue.push({
            token,
            pathText: node.pathText ? `${node.pathText} / ${file.name}` : String(file.name ?? ''),
            depth: node.depth + 1,
          })
        }
        continue
      }
      out.push({
        id: token,
        title: String(file.name ?? ''),
        type,
        updatedAt: file.updatedAt ?? null,
        notebookPath: node.pathText,
        notebookToken: node.token,
      })
    }
  }
  return out
}

/**
 * 双向同步：
 *  - 本地改动优先（你只在本地写）→ 推回飞书，推送前先给云端旧正文留一份快照；
 *  - 本地文件被外部删除、而插件没有对应操作 = 异常 → 按云端恢复回来；
 *  - 云端被删（面板里删的，属正规操作）→ 本地跟着删，不还原。
 *
 * Pull changed documents into the local mirror.
 *
 * @param {{ api: object, dshHome: string, limit?: number, now?: number, rootToken?: string, force?: boolean }} options
 * @returns {Promise<{ scanned: number, fetched: number, removed: number, failed: number, total: number, lastAt: number }>}
 */
/** 图片内容类型 → 扩展名（下载回来的字节按它落盘）。 */
function extOf(contentType) {
  const type = String(contentType || '').toLowerCase()
  if (type.includes('png')) return '.png'
  if (type.includes('jpeg') || type.includes('jpg')) return '.jpg'
  if (type.includes('gif')) return '.gif'
  if (type.includes('webp')) return '.webp'
  if (type.includes('bmp')) return '.bmp'
  if (type.includes('svg')) return '.svg'
  return '.png'
}

/**
 * 把一篇笔记里的图片下载到 `<笔记>.assets/`，返回 markdown 引用的相对路径数组。
 * 已存在的同名文件直接复用（增量同步不会重复下载）。
 */
async function saveDocImages({ api, docId, file }) {
  if (!api.readBlocks || !api.downloadMedia) return []
  const blocks = await api.readBlocks({ id: docId, pageSize: 200 })
  const tokens = (blocks?.items ?? []).map((block) => block?.imageToken).filter(Boolean)
  if (!tokens.length) return []
  const dir = `${file}.assets`
  await mkdir(dir, { recursive: true })
  const refs = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    try {
      const got = await api.downloadMedia({ token })
      const name = `${String(index + 1).padStart(2, '0')}-${token.slice(-8)}${extOf(got.contentType)}`
      await writeFile(path.join(dir, name), Buffer.from(got.bytes))
      refs.push(`${path.basename(file)}.assets/${name}`)
    } catch {
      refs.push(`(图片下载失败：${token})`)
    }
  }
  return refs
}

export async function syncLocalNotes({ api, dshHome, limit = MAX_DOCS_PER_SYNC, now = Date.now(), rootToken = '', force = false } = {}) {
  const state = await readSyncState(dshHome)
  const key = (doc) => `${doc.id}`
  // 同一路径只能归一篇：重名时加 id 后缀，避免两篇写同一个文件互相覆盖
  const claimed = new Map()
  for (const [id, entry] of Object.entries(state.docs ?? {})) if (entry?.path) claimed.set(entry.path, id)
  const claimPath = (desired, id) => {
    const owner = claimed.get(desired)
    if (!owner || owner === id) { claimed.set(desired, id); return desired }
    const cut = desired.lastIndexOf('.md')
    const next = `${desired.slice(0, cut)} (${id.slice(0, 6)})${desired.slice(cut)}`
    claimed.set(next, id)
    return next
  }
  const listing = await listAllDocuments({ api, rootToken })
  const root = notesDir(dshHome)
  let fetched = 0
  let failed = 0
  let pushed = 0
  let restored = 0
  const errors = []  // 最近一轮的错误（最多 3 条，写进状态给界面看）
  const noteError = (where, error) => { if (errors.length < 3) errors.push(where + ": " + String(error && error.message ? error.message : error)) }
  const seenIds = new Set()

  // 分批时先处理"还没镜像/已变更"的：否则带 limit 的循环永远只处理列表最前面那几篇，
  // 剩下的永远轮不到（2026-11-06 真事故：410 篇只镜像了 210 篇）。
  const stampOf = (doc) => (doc.updatedAt === null || doc.updatedAt === undefined ? '' : String(doc.updatedAt))
  const pending = listing.filter((doc) => {
    const previous = state.docs[key(doc)]
    if (!previous) return true
    return force || previous.updatedAt !== stampOf(doc)
  })
  const queue = [...pending, ...listing.filter((doc) => !pending.includes(doc))]

  for (const doc of queue) {
    seenIds.add(key(doc))
    const previous = state.docs[key(doc)]
    const stamp = stampOf(doc)
    const desired = path.join(root, ...relativeNotePath(String(doc.notebookPath ?? '').split(' / ').filter(Boolean), doc.title).split('/'))
    const file = claimPath(desired, doc.id)
    const unchanged = previous && previous.updatedAt === stamp && previous.path === file

    // ① 本地改动优先（"谁改就以谁为准"）：比对内容指纹，不看时间戳（编辑器会乱改 mtime）
    let localText = null
    if (previous?.path) {
      try { localText = await readFile(previous.path, 'utf8') } catch { localText = null }
    }
    if (localText !== null && previous.hash && hashOf(bodyOfMirror(localText)) !== previous.hash) {
      // 先和云端正文核对：老基线是旧算法算的，直接推会把没改过的笔记也重写一遍（并生成垃圾快照）
      try {
        const cloud = String((await api.readDoc({ id: doc.id }))?.content ?? '')
        if (sameBody(cloud, bodyOfMirror(localText))) {
          state.docs[key(doc)] = Object.assign({}, previous, { hash: hashOf(bodyOfMirror(localText)), updatedAt: stamp })
          continue
        }
      } catch { /* 读不到就按本地推，宁可覆盖也不丢他的改动 */ }
      if (pushed >= limit) continue
      try {
        const result = await pushLocalEdit({ api, dshHome, id: doc.id, file: previous.path, body: bodyOfMirror(localText), title: doc.title, folderToken: doc.notebookToken })
        state.docs[key(doc)] = Object.assign({}, previous, { hash: hashOf(bodyOfMirror(localText)), updatedAt: stamp, pushedAt: now, backup: result.backup })
        pushed += 1
        continue // 云端已是本地内容，不用再下载覆盖
      } catch {
        failed += 1 // 推失败：保留旧 hash，下一轮重试；绝不把本地改动当成"已同步"
        continue
      }
    }

    // ①-0 安全闸：本地正文是空的（只剩文件头/图片段）→ 不上推，按异常从云端恢复
    if (localText !== null && previous?.hash && bodyOfMirror(localText).trim() === '') {
      if (fetched >= limit) continue
      try {
        const read = await api.readDoc({ id: doc.id })
        const body = String(read?.content ?? '')
        await mkdir(path.dirname(file), { recursive: true })
        let images = []
        try { images = await saveDocImages({ api, docId: doc.id, file }) } catch { images = [] }
        const imageSection = images.length ? `\n\n## 图片（${images.length}）\n\n${images.map((ref) => ref.startsWith('(') ? ref : `![](${ref})`).join('\n\n')}\n` : ''
        await writeFile(file, `<!-- 来源：飞书笔记 / ${doc.notebookPath || '根'} · 本地可编辑副本（改动会同步到飞书） -->\n\n${body}${imageSection}\n`, 'utf8')
        state.docs[key(doc)] = { path: file, updatedAt: stamp, title: doc.title, chars: body.length, hash: hashOf(body) }
        restored += 1
        continue
      } catch {
        failed += 1
        continue
      }
    }

    // ①-b 还没有基线（本功能上线前镜像的旧文件）：拉一次云端正文比一比——
    //     不同 = 他在本地改过，按"谁改以谁为准"推上去；相同就只把基线补上。
    if (localText !== null && previous && !previous.hash) {
      if (pushed >= limit) continue
      try {
        const cloud = String((await api.readDoc({ id: doc.id }))?.content ?? '')
        const local = bodyOfMirror(localText)
        if (local.trim() && local.trim() !== cloud.trim()) {
          const result = await pushLocalEdit({ api, dshHome, id: doc.id, file: previous.path, body: local, title: doc.title, folderToken: doc.notebookToken })
          state.docs[key(doc)] = Object.assign({}, previous, { hash: hashOf(local), updatedAt: stamp, pushedAt: now, backup: result.backup })
          pushed += 1
        } else {
          state.docs[key(doc)] = Object.assign({}, previous, { hash: hashOf(cloud) })
        }
        continue
      } catch (error) {
        failed += 1
        noteError('baseline ' + doc.title, error)
        continue
      }
    }

    // ② 本地文件被外部删掉（插件没有对应操作）= 异常 → 按云端恢复回来
    if (previous?.path && localText === null) restored += 1 // 下面会重新下载并写回

    // ③ 云端没变且本地在：什么都不做
    if (unchanged && localText !== null && !force) continue
    if (fetched >= limit) continue
    try {
      const read = await api.readDoc({ id: doc.id })
      const body = String(read?.content ?? '')
      await mkdir(path.dirname(file), { recursive: true })
      if (previous?.path && previous.path !== file) await rm(previous.path, { force: true }) // 改名/移动后清旧文件
      let images = []
      try { images = await saveDocImages({ api, docId: doc.id, file }) } catch { images = [] }
      const imageSection = images.length ? `\n\n## 图片（${images.length}）\n\n${images.map((ref) => ref.startsWith('(') ? ref : `![](${ref})`).join('\n\n')}\n` : ''
      await writeFile(file, `<!-- 来源：飞书笔记 / ${doc.notebookPath || '根'} · 本地可编辑副本（改动会同步到飞书） -->\n\n${body}${imageSection}\n`, 'utf8')
      state.docs[key(doc)] = { path: file, updatedAt: stamp, title: doc.title, chars: body.length, hash: hashOf(body) }
      fetched += 1
    } catch {
      failed += 1
    }
  }

  // 云端已删除的文档：本地也跟着删（只删我们记录过的文件）。这是"正规操作"，不还原。
  let removed = 0
  for (const [id, entry] of Object.entries(state.docs)) {
    if (seenIds.has(id)) continue
    try {
      await rm(entry.path, { force: true })
      delete state.docs[id]
      removed += 1
    } catch {
      delete state.docs[id]
    }
  }

  state.lastAt = now
  state.lastRun = { at: now, fetched, pushed, restored, removed: 0, failed, errors }
  await writeSyncState(dshHome, state)
  return { scanned: listing.length, fetched, removed, failed, pushed, restored, total: Object.keys(state.docs).length, lastAt: now }
}

/**
 * Refresh a single document's local copy (used right after a write, so our own edits land at once
 * instead of waiting for the next timer tick).
 *
 * @returns {Promise<boolean>} false when the document was never mirrored (the timer will catch it).
 */
export async function syncOneDocument({ api, dshHome, id }) {
  const state = await readSyncState(dshHome)
  const entry = state.docs[id]
  if (!entry || !entry.path) return false
  try {
    const read = await api.readDoc({ id })
    const body = String(read?.content ?? '')
    await mkdir(path.dirname(entry.path), { recursive: true })
    await writeFile(entry.path, `<!-- 来源：飞书笔记 / ${entry.title ?? ''} · 本地只读副本 -->\n\n${body}\n`, 'utf8')
    // 时间戳留空：下一次同步会重新核对一遍，避免"本地比云端新"的假象
    state.docs[id] = { ...entry, updatedAt: '', chars: body.length }
    await writeSyncState(dshHome, state)
    return true
  } catch {
    return false
  }
}

/** Read the local mirror back as `Map<relativePath, body>`, for embedding into the HTML viewer. */
export async function readLocalBodies(dshHome) {
  const root = notesDir(dshHome)
  const map = new Map()
  const walk = async (dir, prefix) => {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) { await walk(path.join(dir, entry.name), rel); continue }
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      try {
        const raw = await readFile(path.join(dir, entry.name), 'utf8')
        map.set(rel, raw.replace(/^<!--[\s\S]*?-->\n\n?/, ''))
      } catch {
        // 单文件读失败不影响整体
      }
    }
  }
  await walk(root, '')
  return map
}

/** Count files in the mirror (cheap evidence for "did the sync actually happen"). */
export async function mirrorStats(dshHome) {
  const root = notesDir(dshHome)
  let files = 0
  let bytes = 0
  const walk = async (dir) => {
    let entries = []
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { await walk(full); continue }
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      files += 1
      try { bytes += (await stat(full)).size } catch { /* deleted mid-walk */ }
    }
  }
  await walk(root)
  return { files, bytes, dir: root }
}

export { safeName }
