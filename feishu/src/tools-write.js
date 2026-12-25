/**
 * The write tools: create a docx, append one paragraph, delete a document, upload a file.
 *
 * All of them sit behind **two gates**:
 *   1. `confirm: true` in the same call — refused before any request leaves (repo rule
 *      for destructive calls, see `plugins/residue` / `plugins/jira`);
 *   2. an OAuth token carrying the matching write scope (`docx:document` /
 *      `drive:drive` / `drive:file`) — a token issued without it can only read, and the
 *      API answers with a permission error that is reported as-is rather than swallowed.
 *
 * Extracted from `tools.js` to keep that file under the 600-line ceiling
 * (`README.md` 1.3 第 3 条).
 */
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { appendNote } from './notes.js'
import { fail, toolsRegister } from './register.js'
import { markIndexDirty } from './index-store.js'

/** `drive/v1/files/upload_all` is capped by Feishu at 20 MB; bigger needs chunked upload. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

function requireConfirm(args, action) {
  if (args?.confirm !== true) {
    throw fail(
      {
        code: 'confirm-required',
        message: `${action} 是写操作：必须显式传 confirm: true（在飞书空间里真的会建/改文档，没有撤销）`,
      },
      action,
    )
  }
}

export function registerCreateDoc(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_create_doc',
    description: '在飞书云空间新建一篇 docx（标题必填）。folder 不给就在调用者自己的空间里建。'
      + '**写操作**：要 confirm: true，且授权时必须带 docx:document 写权限。返回 documentId 与 url。',
    properties: {
      title: { type: 'string', description: '文档标题（非空；空标题会被挡在发请求之前）' },
      folder: { type: 'string', description: '可选：目标文件夹 token（用 feishu_search 里看到的位置或留空）' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['title', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        documentId: { type: 'string' },
        title: { type: 'string' },
        url: { type: 'string', description: '文档链接；拿不到时为空串' },
        revisionId: { type: 'number', description: '服务端返回的 revision；拿不到时为 0' },
      },
      required: ['documentId', 'title', 'url'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已新建：${value?.title ?? ''}\n${value?.url ?? ''}\nid: ${value?.documentId ?? ''}` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '新建文档')
      const title = typeof args?.title === 'string' ? args.title.trim() : ''
      if (!title) throw fail({ code: 'title-required', message: 'feishu_create_doc 需要非空 title' }, '新建文档')
      const folderToken = typeof args?.folder === 'string' ? args.folder.trim() : ''
      const created = await runtime.api.createDoc({ title, folderToken })
      // 2026-10-31 真机：新建接口**不返回 url**，只给 document_id。用 metas/batch_query
      // 反查一次（`with_url: true`）补上链接；查不到不算失败，只是 url 为空。
      const documentId = created?.documentId ?? ''
      let url = typeof created?.url === 'string' ? created.url : ''
      if (!url && documentId) {
        try {
          const meta = await runtime.api.resolveDoc({ token: documentId, docType: 'docx' })
          if (typeof meta?.url === 'string') url = meta.url
        } catch {
          url = ''
        }
      }
      return {
        documentId,
        title: created?.title ?? title,
        url,
        revisionId: Number.isFinite(created?.revisionId) ? created.revisionId : 0,
      }
    },
    action: '新建文档',
  }, deps)
}

export function registerAppendText(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_append_text',
    description: '往一篇 docx 末尾追加一段纯文本（一次一个段落）。id 用 feishu_search / feishu_create_doc 给的 '
      + 'documentId。**写操作**：要 confirm: true。',
    properties: {
      id: { type: 'string', description: '文档 documentId' },
      text: { type: 'string', description: '要追加的纯文本（非空）' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['id', 'text', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        documentId: { type: 'string' },
        blockId: { type: 'string', description: '写入用的父 block（新文档等于 documentId）' },
        ok: { type: 'boolean' },
      },
      required: ['documentId', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已追加 ${args?.text?.length ?? 0} 字符到 ${value?.documentId ?? ''}` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '追加正文')
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!id) throw fail({ code: 'id-required', message: 'feishu_append_text 需要非空 id' }, '追加正文')
      const text = typeof args?.text === 'string' ? args.text : ''
      if (!text) throw fail({ code: 'text-required', message: 'feishu_append_text 需要非空 text' }, '追加正文')
      const result = await runtime.api.appendText({ id, text })
      return {
        documentId: result?.documentId ?? id,
        blockId: result?.blockId ?? id,
        ok: true,
      }
    },
    action: '追加正文',
  }, deps)
}

export function registerDeleteDoc(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_delete_doc',
    description: '把一篇云文档移进回收站（飞书界面的「删除」就是这个）。id 用 feishu_search 给的 docs_token 或 '
      + 'feishu_create_doc 的 documentId。**写操作（不可撤销）**：要 confirm: true。'
      + '飞书的删除是异步的，返回 taskId；删除后可用 feishu_search 复核。',
    properties: {
      id: { type: 'string', description: '文档 token（docs_token / documentId）' },
      docType: { type: 'string', description: "文档类型，默认 'docx'；表格用 'sheet'、多维表格 'bitable'" },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['id', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        documentId: { type: 'string' },
        docType: { type: 'string' },
        taskId: { type: 'string', description: '飞书返回的异步删除任务 id（拿不到时为空串）' },
        ok: { type: 'boolean', description: 'true = 删除请求已被接受（不等于已确认消失）' },
      },
      required: ['documentId', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已移入回收站：${value?.documentId ?? ''}（task ${value?.taskId || '—'}）\n复核方式：feishu_read 同一 id 会返回 1770003 resource deleted` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '删除文档')
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!id) throw fail({ code: 'id-required', message: 'feishu_delete_doc 需要非空 id' }, '删除文档')
      const docType = typeof args?.docType === 'string' && args.docType.trim() ? args.docType.trim() : 'docx'
      const result = await runtime.api.deleteDoc({ id, docType })
      return {
        documentId: result?.documentId ?? id,
        docType: result?.docType ?? docType,
        taskId: result?.taskId ?? '',
        ok: true,
      }
    },
    action: '删除文档',
  }, deps)
}

export function registerUpload(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_upload',
    description: '把本机一个文件上传到飞书云空间（drive/v1/files/upload_all，单文件 ≤ 20MB）。folder 不给就传到根目录。'
      + '**写操作**：要 confirm: true；授权里必须有 drive:file 写权限。超过 20MB 直接拒绝（飞书要分片上传，本插件不做，绝不半截上传）。',
    properties: {
      path: { type: 'string', description: '本机文件的绝对路径（或相对当前工作目录）' },
      folder: { type: 'string', description: '可选：目标文件夹 token（不给 = 根目录）' },
      name: { type: 'string', description: '可选：上传后的文件名（默认取本机文件名）' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['path', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        fileToken: { type: 'string', description: '飞书文件 token；拿不到时为空串' },
        name: { type: 'string' },
        size: { type: 'number', description: '字节数' },
        ok: { type: 'boolean' },
      },
      required: ['name', 'size', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已上传：${value?.name ?? ''}（${value?.size ?? 0} 字节）` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '上传文件')
      const raw = typeof args?.path === 'string' ? args.path.trim() : ''
      if (!raw) throw fail({ code: 'path-required', message: 'feishu_upload 需要非空 path' }, '上传文件')
      let info
      try {
        info = await stat(raw)
      } catch {
        throw fail({ code: 'file-not-found', message: `读不到文件：${raw}` }, '上传文件')
      }
      if (!info.isFile()) throw fail({ code: 'not-a-file', message: `不是普通文件：${raw}` }, '上传文件')
      if (info.size > MAX_UPLOAD_BYTES) {
        throw fail({ code: 'file-too-large', message: `${info.size} 字节超过 upload_all 的 20MB 上限，飞书要分片上传（本插件不做）` }, '上传文件')
      }
      const bytes = await readFile(raw)
      const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : path.basename(raw)
      const folderToken = typeof args?.folder === 'string' ? args.folder.trim() : ''
      const result = await runtime.api.uploadFile({ name, bytes, folderToken })
      return {
        fileToken: result?.fileToken ?? '',
        name: result?.name ?? name,
        size: Number.isFinite(result?.size) ? result.size : bytes.length,
        ok: true,
      }
    },
    action: '上传文件',
  }, deps)
}

export function registerDaily(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_daily',
    description: '把一段文本追加到「工作日志」或「日常」笔记（飞书云文档，纯文本存储，Markdown 原样保留）。'
      + 'kind=work → 每月一篇 `YYYY-MM 工作日志`；kind=daily → 每天一篇 `YYYY-MM-DD 日常`；'
      + '文档不存在会自动新建，同一期间重复调用**追加到同一篇**（本地索引 + 标题精确匹配，索引丢了也不会重复建）。'
      + '**写操作**：要 confirm: true。',
    properties: {
      text: { type: 'string', description: '要记录的内容（可含 Markdown 语法，按原文存储）' },
      kind: { type: 'string', description: "work（默认，月度工作日志）或 daily（当天日常）" },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['text', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        documentId: { type: 'string' },
        title: { type: 'string' },
        period: { type: 'string', description: 'YYYY-MM 或 YYYY-MM-DD' },
        created: { type: 'boolean', description: 'true = 这篇文档是本次新建的' },
        ok: { type: 'boolean' },
      },
      required: ['documentId', 'title', 'ok'],
    },
    render(args, value) {
      const mark = value?.created ? '已新建并写入' : '已追加'
      return [{ type: 'text', text: `${mark}：${value?.title ?? ''}（${value?.documentId ?? ''}）` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '记录笔记')
      const text = typeof args?.text === 'string' ? args.text : ''
      if (!text.trim()) throw fail({ code: 'text-required', message: 'feishu_daily 需要非空 text' }, '记录笔记')
      const kind = String(args?.kind ?? 'work').trim() === 'daily' ? 'daily' : 'work'
      const out = await appendNote({ api: runtime.api, dshHome: runtime.dshHome, kind, text })
      return {
        documentId: out.documentId,
        title: out.title,
        period: out.period,
        created: out.created === true,
        ok: true,
      }
    },
    action: '记录笔记',
  }, deps)
}

/**
 * `feishu_create_folder` — make one folder (a "notebook" for the tab).
 *
 * The tab deliberately shows only notebooks + notes; organising that space (creating a
 * notebook, moving a note into it) is exactly the kind of everyday-but-fiddly operation the
 * user wants the AI to perform through the plugin instead of clicking around Feishu.
 */
export function registerCreateFolder(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_create_folder',
    description: '在飞书云空间建一个文件夹（面板里就是「笔记本」）。folderToken 不给 = 建在你自己的空间根目录下。'
      + '**写操作**：要 confirm: true。返回 token 可交给 feishu_move_doc 或 feishu_create_doc 的 folderToken。',
    properties: {
      name: { type: 'string', description: '文件夹名（非空）' },
      folderToken: { type: 'string', description: '可选的父文件夹 token；不给就是根目录' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['name', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '新文件夹的 token（后续移动/新建文档都用它）' },
        name: { type: 'string' },
        url: { type: 'string', description: '飞书里打开这个文件夹的链接；拿不到时为空串' },
        ok: { type: 'boolean' },
      },
      required: ['token', 'name', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已建文件夹「${value?.name ?? ''}」：${value?.token ?? ''}${value?.url ? '\n' + value.url : ''}` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '建文件夹')
      const name = typeof args?.name === 'string' ? args.name.trim() : ''
      if (!name) throw fail({ code: 'name-required', message: 'feishu_create_folder 需要非空 name' }, '建文件夹')
      const folderToken = typeof args?.folderToken === 'string' ? args.folderToken.trim() : ''
      const result = await runtime.api.createFolder({ name, folderToken })
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { token: result?.token ?? '', name, url: result?.url ?? '', ok: true }
    },
    action: '建文件夹',
  }, deps)
}

/**
 * `feishu_move_doc` — move one cloud file into a folder.
 *
 * The type must be the real cloud type: moving a sheet as `docx` fails, so it is a parameter
 * (default `docx`) rather than a guess from the name.
 */
export function registerMoveDoc(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_move_doc',
    description: '把一篇云文档/文件移动到指定文件夹（面板里等于「把笔记放进某个笔记本」）。'
      + 'docType 用真实类型：docx / sheet / bitable / file / folder，默认 docx（传错会报错，不会瞎猜）。'
      + '**写操作**：要 confirm: true。',
    properties: {
      id: { type: 'string', description: '文件 token（docs_token / documentId / fileToken）' },
      folderToken: { type: 'string', description: '目标文件夹 token（feishu_create_folder 的返回值）' },
      docType: { type: 'string', description: "文件类型，默认 'docx'" },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（写操作）' },
    },
    required: ['id', 'folderToken', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        token: { type: 'string' },
        docType: { type: 'string' },
        folderToken: { type: 'string' },
        ok: { type: 'boolean' },
      },
      required: ['token', 'folderToken', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已移动 ${value?.docType ?? ''} ${value?.token ?? ''} → 文件夹 ${value?.folderToken ?? ''}` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '移动文档')
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!id) throw fail({ code: 'id-required', message: 'feishu_move_doc 需要非空 id' }, '移动文档')
      const folderToken = typeof args?.folderToken === 'string' ? args.folderToken.trim() : ''
      if (!folderToken) throw fail({ code: 'folder-required', message: 'feishu_move_doc 需要 folderToken' }, '移动文档')
      const docType = typeof args?.docType === 'string' && args.docType.trim() ? args.docType.trim() : 'docx'
      const result = await runtime.api.moveFile({ token: id, docType, folderToken })
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { token: result?.token ?? id, docType: result?.docType ?? docType, folderToken: result?.folderToken ?? folderToken, ok: true }
    },
    action: '移动文档',
  }, deps)
}

/**
 * `feishu_replace_doc` — replace a document's whole body.
 *
 * The panel's 保存 button uses the same host path (`api.replaceDoc`): Feishu docx has no
 * "set the body" primitive, so it deletes the root children and writes the new text, keeping
 * the old text aside to re-append if the write fails. Exposed as a tool because "把这篇换成
 * 新内容" is exactly the kind of write the AI should be able to perform on request.
 */
export function registerReplaceDoc(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_replace_doc',
    description: '把一篇云文档的正文**整篇替换**成给定内容（先删原正文的所有块，再写入新内容；失败时尽量把原文写回）。'
      + '适合"这篇改成这样"，区别于 feishu_append_text 的追加语义。**写操作（会覆盖原文）**：要 confirm: true。',
    properties: {
      id: { type: 'string', description: '文档 token（docs_token / documentId）' },
      text: { type: 'string', description: '新的正文（Markdown 原样写入飞书，空串 = 清空正文）' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝（覆盖写）' },
    },
    required: ['id', 'text', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        documentId: { type: 'string' },
        replacedBlocks: { type: 'number', description: '被删掉的原有块数（0 = 原本就是空的）' },
        chars: { type: 'number', description: '写入的字符数' },
        ok: { type: 'boolean' },
      },
      required: ['documentId', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已覆盖正文：${value?.documentId ?? ''}（删 ${value?.replacedBlocks ?? 0} 块，写入 ${value?.chars ?? 0} 字）` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '覆盖正文')
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!id) throw fail({ code: 'id-required', message: 'feishu_replace_doc 需要非空 id' }, '覆盖正文')
      const text = typeof args?.text === 'string' ? args.text : ''
      const result = await runtime.api.replaceDoc({ id, text })
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return {
        documentId: result?.documentId ?? id,
        replacedBlocks: Number(result?.replacedBlocks) || 0,
        chars: Number(result?.chars) || 0,
        ok: true,
      }
    },
    action: '覆盖正文',
  }, deps)
}

/**
 * `feishu_merge_docs` — fold two same-named notes back into one.
 *
 * Content stays on the surviving document (into = into + separator + from), and the source is
 * trashed only after the merged write succeeds. Useful after a migration that created a second
 * document with the same title instead of appending to the existing one.
 */
export function registerMergeDocs(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_merge_docs',
    description: '把两篇文档合并成一篇：`from` 的正文追加到 `into` 末尾，然后 `from` 移进回收站。'
      + '**写操作（会覆盖 into、删除 from）**：要 confirm: true。合并前内容只在内存里拼，写入成功才删 from。',
    properties: {
      from: { type: 'string', description: '被并入的文档 token（合并后进回收站）' },
      into: { type: 'string', description: '保留的文档 token（合并后的内容写到这里）' },
      separator: { type: 'string', description: '两段之间的分隔文本，默认换行 + 分隔线' },
      confirm: { type: 'boolean', description: '必须为 true，否则拒绝' },
    },
    required: ['from', 'into', 'confirm'],
    schema: {
      type: 'object',
      properties: {
        into: { type: 'string' },
        removed: { type: 'string' },
        chars: { type: 'number', description: '合并后的总字数' },
        ok: { type: 'boolean' },
      },
      required: ['into', 'ok'],
    },
    render(args, value) {
      return [{ type: 'text', text: `已合并：${value?.removed ?? ''} → ${value?.into ?? ''}（共 ${value?.chars ?? 0} 字，源文档已进回收站）` }]
    },
    async executeImpl(args, runtime) {
      requireConfirm(args, '合并文档')
      const from = typeof args?.from === 'string' ? args.from.trim() : ''
      const into = typeof args?.into === 'string' ? args.into.trim() : ''
      if (!from || !into) throw fail({ code: 'id-required', message: 'feishu_merge_docs 需要 from 与 into' }, '合并文档')
      if (from === into) throw fail({ code: 'same-id', message: 'from 与 into 不能是同一篇' }, '合并文档')
      const target = await runtime.api.readDoc({ id: into })
      const source = await runtime.api.readDoc({ id: from })
      const separator = typeof args?.separator === 'string' && args.separator
        ? args.separator
        : '\n\n---\n\n'
      const merged = `${String(target?.content ?? '')}${separator}${String(source?.content ?? '')}`
      await runtime.api.replaceDoc({ id: into, text: merged })
      await runtime.api.deleteDoc({ id: from, docType: 'docx' })
      await markIndexDirty(runtime.dshHome).catch(() => {})
      return { into, removed: from, chars: merged.length, ok: true }
    },
    action: '合并文档',
  }, deps)
}
