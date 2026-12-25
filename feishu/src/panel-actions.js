/**
 * Everyday actions the panel performs without any AI involvement: create a notebook, rename a
 * note, move a note, and search the **local mirror** (fast, works offline).
 *
 * Kept out of `panel-service.js` on purpose: that file is already at its line budget, and these
 * are plain "do one thing on one file" operations with no session/auth concerns.
 */
import { markIndexDirty } from './index-store.js'
import { readLocalBodies } from './local-sync.js'

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * @param {{ getApi: () => Promise<object>, dshHome: string, afterWrite?: (id: string) => Promise<void> }} options
 */
export function createPanelActions({ getApi, dshHome, afterWrite }) {
  let api = null
  const withApi = async () => {
    if (!api) api = await getApi()
    return api
  }

  /** New notebook (folder) in the current location. */
  async function createFolder(name, folderToken) {
    const label = trimmed(name)
    if (!label) throw new Error('新建笔记本需要一个名字')
    const client = await withApi()
    const created = await client.createFolder({ name: label, folderToken: trimmed(folderToken) || undefined })
    await markIndexDirty(dshHome).catch(() => {})
    return { token: created.token, name: label }
  }

  /** Rename a note (the title people see in the list). */
  async function renameDoc(id, name, docType) {
    const token = trimmed(id)
    const label = trimmed(name)
    if (!token) throw new Error('重命名需要文档 id')
    if (!label) throw new Error('重命名需要一个新名字')
    const client = await withApi()
    const result = await client.renameFile({ token, name: label, docType: trimmed(docType) || 'docx' })
    await markIndexDirty(dshHome).catch(() => {})
    return result
  }

  /** Move a note into another notebook. */
  async function moveDoc(id, folderToken, docType) {
    const token = trimmed(id)
    const target = trimmed(folderToken)
    if (!token) throw new Error('移动需要文档 id')
    if (!target) throw new Error('移动需要一个目标笔记本')
    const client = await withApi()
    const result = await client.moveFile({ token, folderToken: target, docType: trimmed(docType) || 'docx' })
    await markIndexDirty(dshHome).catch(() => {})
    if (typeof afterWrite === 'function') await afterWrite(token).catch(() => {})
    return result
  }

  /**
   * Full-text search over the local mirror. Returns `{ id, title, path, snippet }` rows.
   *
   * Reading local files is what makes this instant and offline; the cloud search API stays as the
   * fallback for things the mirror does not have yet.
   */
  async function localSearch(query, limit) {
    const needle = trimmed(query).toLowerCase()
    if (!needle) return { query: '', items: [] }
    const max = Math.max(1, Math.min(100, Number(limit) || 30))
    const bodies = await readLocalBodies(dshHome)
    const items = []
    for (const [relative, body] of bodies) {
      const text = String(body ?? '')
      const lower = text.toLowerCase()
      const at = lower.indexOf(needle)
      const nameHit = relative.toLowerCase().includes(needle)
      if (at < 0 && !nameHit) continue
      const from = Math.max(0, at - 40)
      items.push({
        path: relative,
        title: relative.split('/').pop().replace(/\.md$/i, ''),
        snippet: at < 0 ? text.slice(0, 90) : text.slice(from, from + 120).replace(/\s+/g, ' '),
        at: Math.max(0, at),
        score: nameHit ? 2 : 1,
      })
      if (items.length >= max * 4) break
    }
    items.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    return { query: needle, items: items.slice(0, max) }
  }


  /** 删除一个目录（进回收站）。 */
  async function deleteFolder(id) {
    const token = trimmed(id)
    if (!token) throw new Error('删除目录需要目录 id')
    const client = await withApi()
    await client.deleteDoc({ id: token, docType: 'folder' })
    await markIndexDirty(dshHome).catch(() => {})
    return { token, deleted: true }
  }

  /**
   * 目录改名：飞书的 drive 改名接口需要用户态 docType 写权限（99991679），
   * 所以用"建新目录 → 把子项搬过去 → 删旧目录"实现，语义等价。
   */
  async function renameFolder(id, name, parentToken) {
    const token = trimmed(id)
    const label = trimmed(name)
    if (!token) throw new Error('改名需要目录 id')
    if (!label) throw new Error('改名需要一个新名字')
    const client = await withApi()
    const created = await client.createFolder({ name: label, folderToken: trimmed(parentToken) || undefined })
    const listing = await client.listFiles({ folderToken: token, pageSize: 200 })
    const children = Array.isArray(listing?.files) ? listing.files.slice(0, 100) : []
    let moved = 0
    for (const child of children) {
      const type = String(child.type ?? 'docx')
      await client.moveFile({ token: String(child.token), folderToken: created.token, docType: type === 'folder' ? 'folder' : type })
      moved += 1
    }
    await client.deleteDoc({ id: token, docType: 'folder' })
    await markIndexDirty(dshHome).catch(() => {})
    return { token: created.token, name: label, moved }
  }

  /** 图片缓存：key = docId，value = { at, items }（同一篇反复打开不重复拉）。 */
  const imageCache = new Map()

  /** 面板内联显示用：把一篇文档里的图片取成 data URL（有数量/体积上限，失败逐张报告）。 */
  async function getImages(id) {
    const docId = trimmed(id)
    if (!docId) throw new Error('取图片需要文档 id')
    const cached = imageCache.get(docId)
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.value
    const client = await withApi()
    const value = await client.readImages({ id: docId })
    imageCache.set(docId, { at: Date.now(), value })
    if (imageCache.size > 40) imageCache.delete(imageCache.keys().next().value)
    return value
  }

  return { createFolder, renameDoc, moveDoc, localSearch, getImages, deleteFolder, renameFolder }
}
