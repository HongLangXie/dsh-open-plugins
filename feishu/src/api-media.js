/**
 * feishu/api-media.js — 图片与媒体：上传、写入 docx 图片块、二进制下载。
 *
 * 单独成文件的原因：api.js 已到 600 行上限；媒体这块逻辑独立（三步走 + 二进制传输），
 * 拆出来后 api.js 只留"业务 API"。
 *
 * docx 插图必须三步：建空图片块 → 以 **块 id** 为 parent_node 上传 → PATCH replace_image 回填 token。
 * 直接以文档 id 上传会报 1770001 invalid param。
 */
import { str, encodeId, makeError, unwrap } from './api.js'

export function makeMediaApi({ http } = {}) {
/**
 * Upload an image **into a docx document** and get its `file_token` back.
 * VERIFIED endpoint: `POST /drive/v1/medias/upload_all` with `parent_type=docx_image`
 * and `parent_node=<document id>`.
 */
async function uploadMedia({ name, bytes, parentNode, mime } = {}) {
  const fileName = typeof name === 'string' ? name.trim() : ''
  if (!fileName) throw makeError({ code: 'name-required', message: 'uploadMedia 需要一个文件名' })
  if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) throw makeError({ code: 'bytes-required', message: 'uploadMedia 需要非空文件内容' })
  const docId = str(parentNode)
  if (!docId) throw makeError({ code: 'parent-required', message: 'uploadMedia 需要文档 id（parent_node）' })
  const form = new FormData()
  form.append('file_name', fileName)
  form.append('parent_type', 'docx_image')
  form.append('parent_node', docId)
  form.append('size', String(bytes.length))
  // docx 图片必须挂在"图片块"上：extra 里也要带同一个 token，否则 1770001 invalid param
  form.append('extra', JSON.stringify({ drive_route_token: docId }))
  form.append('file', new Blob([bytes], mime ? { type: mime } : undefined), fileName)
  const payload = await http.request('POST', '/drive/v1/medias/upload_all', { formData: form })
  const data = unwrap(payload)
  const token = str(data?.file_token)
  if (!token) throw makeError({ code: 'token-missing', message: '上传成功但没有返回 file_token' })
  return { fileToken: token, name: fileName, size: bytes.length }
}

/**
 * Insert an image into a docx document — three steps, because Feishu binds media to a **block**:
 * 1. create an empty image block (block_type 27) and take its block_id;
 * 2. `medias/upload_all` with `parent_node = block_id`;
 * 3. PATCH the block with `replace_image.token`.
 */
async function addImage({ id, name, bytes, mime } = {}) {
  const docId = str(id)
  const fileName = typeof name === 'string' ? name.trim() : ''
  if (!docId) throw makeError({ code: 'id-required', message: 'addImage 需要文档 id' })
  if (!fileName) throw makeError({ code: 'name-required', message: 'addImage 需要一个文件名' })
  if (!bytes || !bytes.length) throw makeError({ code: 'bytes-required', message: 'addImage 需要非空图片内容' })

  // ① 建空图片块
  const created = await http.request('POST', `/docx/v1/documents/${encodeId(docId)}/blocks/${encodeId(docId)}/children`, {
    body: { children: [{ block_type: 27, image: {} }] },
  })
  const children = unwrap(created)?.children
  const blockId = str(Array.isArray(children) && children[0] ? children[0].block_id : null)
  if (!blockId) throw makeError({ code: 'block-missing', message: '没能创建图片块' })

  // ② 以块 id 为 parent_node 上传
  const form = new FormData()
  form.append('file_name', fileName)
  form.append('parent_type', 'docx_image')
  form.append('parent_node', blockId)
  form.append('size', String(bytes.length))
  form.append('extra', JSON.stringify({ drive_route_token: blockId }))
  form.append('file', new Blob([bytes], mime ? { type: mime } : undefined), fileName)
  const uploaded = await http.request('POST', '/drive/v1/medias/upload_all', { formData: form })
  const token = str(unwrap(uploaded)?.file_token)
  if (!token) throw makeError({ code: 'token-missing', message: '上传成功但没有返回 file_token' })

  // ③ 回填到图片块
  await http.request('PATCH', `/docx/v1/documents/${encodeId(docId)}/blocks/${encodeId(blockId)}`, {
    body: { replace_image: { token: token } },
  })
  return { fileToken: token, blockId: blockId, name: fileName, size: bytes.length }
}

/**
 * Download an image/media by its file token. Needs `http.requestBytes` (binary), which the
 * host transport provides; tests inject a stub.
 */
async function downloadMedia({ token } = {}) {
  const fileToken = str(token)
  if (!fileToken) throw makeError({ code: 'token-required', message: 'downloadMedia 需要 file_token' })
  if (typeof http.requestBytes !== 'function') throw makeError({ code: 'transport', message: '宿主传输层不支持二进制下载（requestBytes）' })
  const got = await http.requestBytes(`/drive/v1/medias/${encodeId(fileToken)}/download`)
  return { bytes: got.bytes, contentType: got.contentType || '', size: got.bytes.length }
}

  /**
   * Collect every image in a document as `{ token, dataUrl, size }` for inline rendering.
   *
   * Bounded on purpose: the panel is a reading surface, not a photo album — stop at
   * `maxCount` images, skip any single image above `maxBytes`, and stop once the running
   * total passes `maxTotal`. Failures are reported per image instead of aborting the page.
   */
  async function readImages({ id, maxCount = 20, maxBytes = 2 * 1024 * 1024, maxTotal = 8 * 1024 * 1024 } = {}) {
    const docId = str(id)
    if (!docId) throw makeError({ code: 'id-required', message: 'readImages 需要文档 id' })
    const listing = await http.request('GET', `/docx/v1/documents/${encodeId(docId)}/blocks`, { query: { page_size: 200 } })
    const items = Array.isArray(unwrap(listing)?.items) ? unwrap(listing).items : []
    const tokens = items.filter((block) => Number(block?.block_type) === 27).map((block) => str(block?.image?.token)).filter(Boolean)
    const out = []
    let total = 0
    for (const token of tokens) {
      if (out.length >= maxCount || total >= maxTotal) break
      try {
        const got = await http.requestBytes(`/drive/v1/medias/${encodeId(token)}/download`)
        const size = got.bytes.length
        if (size > maxBytes) { out.push({ token: token, dataUrl: '', size: size, skipped: 'too-large' }); continue }
        total += size
        const mime = String(got.contentType || 'image/png').split(';')[0]
        out.push({ token: token, dataUrl: `data:${mime};base64,${Buffer.from(got.bytes).toString('base64')}`, size: size })
      } catch (error) {
        out.push({ token: token, dataUrl: '', size: 0, error: String(error?.message ?? error) })
      }
    }
    return { items: out, total: tokens.length }
  }

  return { uploadMedia, addImage, downloadMedia, readImages }
}
