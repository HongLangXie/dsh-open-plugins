/**
 * `feishu_add_image` — 把本机一张图片写进飞书文档（docx image 块）。
 *
 * 飞书能存图：先 `POST /drive/v1/medias/upload_all`（parent_type=docx_image，parent_node=文档 id）
 * 拿 file_token，再用 block_type 27 追加一个图片块。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
}

/** 按文件头判断图片类型（附件常常没有扩展名）。 */
export function sniffImage(bytes) {
  const b = bytes || []
  const at = (i) => Number(b[i] ?? -1)
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return { mime: 'image/png', ext: '.png' }
  if (at(0) === 0xff && at(1) === 0xd8) return { mime: 'image/jpeg', ext: '.jpg' }
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return { mime: 'image/gif', ext: '.gif' }
  if (at(0) === 0x42 && at(1) === 0x4d) return { mime: 'image/bmp', ext: '.bmp' }
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45) return { mime: 'image/webp', ext: '.webp' }
  return null
}

export function registerAddImage(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_add_image',
    description: '把本机一张图片写进飞书文档末尾（先上传媒体，再追加 image 块）。**写操作**：要 confirm: true。',
    properties: {
      id: { type: 'string', description: '文档 id' },
      path: { type: 'string', description: '本机图片路径（png/jpg/gif/webp/bmp/svg）' },
      confirm: { type: 'boolean', description: '必须为 true 才真的写入' },
    },
    required: ['id', 'path', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        fileToken: { type: 'string' },
        name: { type: 'string' },
        size: { type: 'number' },
      },
      required: ['ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: value?.ok
        ? `已插入图片：${value.name}（${Math.round((value.size || 0) / 1024)} KB，token ${String(value.fileToken || '').slice(0, 8)}…）`
        : '未插入（dry）' }]
    },
    async executeImpl(args, runtime) {
      if (!runtime.api) throw fail({ code: 'api-missing', message: '宿主没有 api' }, '插入图片')
      const docId = typeof args?.id === 'string' ? args.id.trim() : ''
      const filePath = typeof args?.path === 'string' ? args.path.trim() : ''
      if (!docId) throw fail({ code: 'id-required', message: '需要文档 id' }, '插入图片')
      if (!filePath) throw fail({ code: 'path-required', message: '需要图片路径' }, '插入图片')
      if (args?.confirm !== true) return { ok: false, fileToken: '', name: '', size: 0 }

      const ext = path.extname(filePath).toLowerCase()
      const bytes = await readFile(filePath)
      if (!bytes.length) throw fail({ code: 'empty', message: '图片是空的' }, '插入图片')
      const sniffed = sniffImage(bytes)
      if (!sniffed && !MIME[ext]) throw fail({ code: 'type', message: `不是可识别的图片（扩展名 "${ext || '(无)'}"，文件头也不像 png/jpg/gif/webp/bmp）` }, '插入图片')
      const name = sniffed ? `${path.basename(filePath, ext)}${sniffed.ext}` : path.basename(filePath)
      const uploaded = await runtime.api.addImage({ id: docId, name: name, bytes: bytes, mime: sniffed ? sniffed.mime : MIME[ext] })
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { ok: true, fileToken: uploaded.fileToken, name: uploaded.name, size: uploaded.size }
    },
    action: '插入图片',
  }, deps)
}
