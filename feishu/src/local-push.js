/**
 * 本地 → 云端：把本地镜像里的正文编辑写回飞书。
 *
 * 规则（2026-11-19 使用者定）：
 * - **谁改就以谁为准**；他只在本地改，所以本地改动要推到飞书；
 * - 但**不是"有差异就同步"**：插件自己的操作是正规操作（先写云端），
 *   外部程序直接删了本地文件属于异常 → 由云端恢复回来（见 local-sync 的缺失分支）。
 *
 * 推之前先给云端旧正文留一份快照（versions.snapshotVersion），所以云端覆盖不是不可逆的。
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { snapshotVersion } from './versions.js'

/** 镜像文件第一行是我们加的来源注释，比对/上传时都要剥掉。 */
const HEADER_RE = /^<!--\s*来源：[\s\S]*?-->\n*/
/** 图片段也是我们追加的（不是他写的正文）。 */
const IMAGE_SECTION = '\n\n## 图片（'
/** `![](相对路径)` 一行一张图。 */
const IMAGE_LINE_RE = /^!\[[^\]]*\]\(([^)]+)\)\s*$/

/** 去掉来源注释与图片段，得到"他真正写的正文"。 */
export function bodyOfMirror(text) {
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').replace(HEADER_RE, '')
  const at = clean.indexOf(IMAGE_SECTION)
  const body = at < 0 ? clean : clean.slice(0, at)
  // 文件头后面本来会留一个空行；不剥掉的话 hash 永远和云端对不上（会把每篇都当成"本地改过"）
  return body.replace(/^(?:[ \t]*\n)+/, '').replace(/[ \t]+$/gm, '').replace(/\n+$/, '')
}

/** 内容指纹：用来判断"本地是不是被他改过"，不依赖时间戳（编辑器会乱改 mtime）。 */
export function hashOf(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex')
}

/** 正文里引用的本地图片（跳过 http 外链）。 */
export function imageRefsOf(body) {
  const refs = []
  for (const line of String(body ?? '').split('\n')) {
    const hit = IMAGE_LINE_RE.exec(line.trim())
    if (hit && !/^https?:/i.test(hit[1])) refs.push(hit[1])
  }
  return refs
}

/** 两段正文是否实质相同：统一换行、去掉行尾空白与首尾空行（不动行内内容）。 */
export function sameBody(a, b) {
  const norm = (text) => String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\n+$/, '')
  return norm(a) === norm(b)
}

/** 推送时正文要去掉图片行（图片用 addImage 单独写，否则会变成一段 ![](…) 文字）。 */
function textWithoutImages(body) {
  return String(body ?? '')
    .split('\n')
    .filter((line) => !IMAGE_LINE_RE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 把一篇文章的本地正文推到飞书。
 *
 * 顺序：先给云端旧正文留快照 → 整篇替换正文 → 按本地 `.assets` 重新插入图片。
 * 任何一步失败都会抛出，调用方据此**不更新本地哈希**（下一轮会重试）。
 */
export async function pushLocalEdit({ api, dshHome, id, file, body, title = '', folderToken = '' } = {}) {
  const docId = String(id ?? '')
  if (!docId) throw new Error('pushLocalEdit 需要文档 id')
  // 飞书把标题当正文第一行返回，本地镜像同样带着；推送前去掉它，否则云端正文里会出现两个同名行
  const titleLineStripped = (() => {
    const raw = String(body ?? '').replace(/\r\n?/g, '\n')
    const first = raw.split('\n')[0].trim()
    if (title && first === String(title).trim()) return raw.split('\n').slice(1).join('\n')
    return raw
  })()
  const text = textWithoutImages(titleLineStripped)
  // 空正文不推送：一次空覆盖就等于把云端正文删了
  if (!text.trim()) throw new Error('本地正文是空的，拒绝推送（按异常处理）')

  // ① 云端旧正文快照（失败不挡推送，只丢一层后悔药）
  let backup = null
  try {
    const before = await api.readDoc({ id: docId })
    const old = String(before?.content ?? '').trim()
    // ③ 旧正文与新正文实质上相同时不留快照（避免生成一堆无意义副本）
    if (old && old.replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim()) {
      backup = await snapshotVersion({ api, text: old, title: String(title || docId), folderToken: String(folderToken || '') })
    }
  } catch {
    backup = null
  }

  // ② 整篇替换
  await api.replaceDoc({ id: docId, text })

  // ③ 图片：本地有 .assets 就重新写进云端
  const inserted = []
  const assetsDir = `${file}.assets`
  for (const ref of imageRefsOf(body)) {
    const name = path.basename(ref)
    try {
      const bytes = await readFile(path.join(assetsDir, name))
      const ext = path.extname(name).toLowerCase()
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : ext === '.bmp' ? 'image/bmp' : 'image/png'
      await api.addImage({ id: docId, name, bytes, mime })
      inserted.push(name)
    } catch {
      // 图没了就只推文字：正文比图片重要
    }
  }

  return { backup: backup?.versionTitle ?? null, text: text.length, images: inserted.length, failedImages: imageRefsOf(body).length - inserted.length }
}
