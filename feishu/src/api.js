/**
 * feishu/api.js — Feishu business API on top of an injected `http`.
 *
 * The caller owns the transport: `createApi({ http })` where `http` is what
 * `createHttp(...)` returns (i.e. it has `request(method, path, { body, query })`
 * and resolves to the whole parsed JSON body). This file performs no network
 * access of its own and reads no environment variables, so it stays testable
 * offline.
 *
 * Field normalisation rule: every field the platform may omit is reported as
 * `null`, never `undefined` (JSON.stringify drops undefined keys, and callers
 * cannot tell "absent" from "forgotten").
 *
 * Live-verified endpoints are marked VERIFIED; the rest are shape-only.
 */

import { makeMediaApi } from './api-media.js'

/** http.request resolves to the raw body, so business data lives under `data`. */
export function unwrap(payload) {
  if (payload && typeof payload === 'object' && payload.data !== undefined) return payload.data
  return payload === undefined ? null : payload
}

/** string or null — never undefined. */
export function str(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value === '' ? null : value
  return String(value)
}

/** finite number or null. */
function num(value) {
  if (value === undefined || value === null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** boolean or null — never undefined. */
function bool(value) {
  if (value === true || value === false) return value
  return null
}

/** drop null/undefined/'' keys so the query only carries real parameters. */
function compact(source) {
  const out = {}
  for (const key of Object.keys(source)) {
    const value = source[key]
    if (value === undefined || value === null || value === '') continue
    out[key] = value
  }
  return out
}

export function encodeId(value) {
  return encodeURIComponent(String(value))
}

export function makeError({ code, message, raw = null }) {
  const error = new Error(String(message))
  error.name = 'FeishuApiError'
  error.code = code
  error.status = null
  error.scopes = []
  error.raw = raw === undefined ? null : raw
  return error
}

/** Plain text of a docx block: the first `*.elements[]` run collection. */
function blockText(block) {
  if (!block || typeof block !== 'object') return null
  for (const key of Object.keys(block)) {
    const value = block[key]
    if (!value || typeof value !== 'object' || !Array.isArray(value.elements)) continue
    const parts = value.elements
      .map((element) => element?.text_run?.content ?? element?.mention?.text ?? '')
      .filter((part) => typeof part === 'string' && part !== '')
    if (parts.length) return parts.join('')
  }
  return null
}

/**
 * Search-result element. VERIFIED shape (2026-10-23):
 * `{ docs_token, docs_type, owner_id, title }` — there is NO `token`,
 * `obj_token` or `url` field, so `url` is always null here.
 * `docs_token` IS readable as a docx document id (see readDoc).
 */
function normalizeSearchItem(item) {
  return {
    id: str(item?.docs_token ?? item?.token ?? item?.obj_token),
    title: str(item?.title ?? item?.name),
    type: str(item?.docs_type ?? item?.doc_type ?? item?.type),
    url: str(item?.url),
    updatedAt: str(item?.updated_at ?? item?.update_time),
  }
}

function normalizeBlock(item) {
  const type = num(item?.block_type)
  const image = type === 27 && item?.image ? item.image : null
  return {
    blockId: str(item?.block_id),
    parentId: str(item?.parent_id),
    blockType: type,
    text: blockText(item),
    // 27 = image；token 用来下载或复用，宽高用来看排版
    imageToken: image ? str(image.token) : null,
    width: image ? num(image.width) : null,
    height: image ? num(image.height) : null,
  }
}

function normalizeFile(file) {
  return {
    token: str(file?.token),
    name: str(file?.name),
    type: str(file?.type),
    url: str(file?.url),
    updatedAt: str(file?.modified_time ?? file?.updated_at),
  }
}

function normalizeSpace(space) {
  return {
    spaceId: str(space?.space_id),
    name: str(space?.name),
    description: str(space?.description),
    spaceType: str(space?.space_type),
    visibility: str(space?.visibility),
  }
}

/**
 * @param {object} deps
 * @param {{ request: Function }} deps.http  transport from createHttp
 */
export function createApi({ http } = {}) {
  const media = makeMediaApi({ http })
  if (!http || typeof http.request !== 'function') {
    throw new TypeError('createApi 需要 http.request（先用 createHttp({ getToken }) 建一个）')
  }

  /** Raw text of a docx document; VERIFIED: docs_token works directly here. */
  async function rawContent(id) {
    const payload = await http.request('GET', `/docx/v1/documents/${encodeId(id)}/raw_content`)
    const data = unwrap(payload)
    if (!data || typeof data !== 'object') {
      throw makeError({
        code: 'raw-content-missing',
        message: `读文档正文失败：响应里没有 data（id=${str(id) ?? ''}）`,
        raw: payload,
      })
    }
    return str(data.content)
  }

  /**
   * Search cloud docs. VERIFIED: POST /suite/docs-api/search/object with
   * `{ search_key, count }`; the hits live in `data.docs_entities` (older
   * responses use `data.items`, kept as a fallback).
   */
  async function search({ q, count = 5 } = {}) {
    const payload = await http.request('POST', '/suite/docs-api/search/object', {
      body: { search_key: q ?? '', count },
    })
    const data = unwrap(payload)
    const raw = Array.isArray(data?.docs_entities)
      ? data.docs_entities
      : Array.isArray(data?.items)
        ? data.items
        : []
    return raw.map(normalizeSearchItem)
  }

  /**
   * Read a document as plain text. VERIFIED path; `id` is used as-is.
   *
   * The only fallback: when the platform answers `99992402` (id/shape rejected)
   * we resolve the token once and retry once with `objToken`. Never a retry
   * loop — a second failure propagates.
   */
  async function readDoc({ id, docType = 'docx', fallback = true } = {}) {
    if (!id) throw makeError({ code: 'id-required', message: 'readDoc 需要文档 id' })
    try {
      return { content: await rawContent(id) }
    } catch (error) {
      if (!fallback || String(error?.code) !== '99992402') throw error
      const resolved = await resolveDoc({ token: id, docType })
      return { content: await rawContent(resolved.objToken) }
    }
  }

  /** VERIFIED: GET /docx/v1/documents/{id}/blocks?page_size=100. */
  async function readBlocks({ id, pageSize = 100 } = {}) {
    if (!id) throw makeError({ code: 'id-required', message: 'readBlocks 需要文档 id' })
    const payload = await http.request('GET', `/docx/v1/documents/${encodeId(id)}/blocks`, {
      query: compact({ page_size: pageSize }),
    })
    const data = unwrap(payload)
    const items = Array.isArray(data?.items) ? data.items : []
    return {
      items: items.map(normalizeBlock),
      hasMore: bool(data?.has_more),
      pageToken: str(data?.page_token),
    }
  }

  /** VERIFIED: GET /drive/v1/files?page_size=50 (user token sees few root entries). */
  async function listFiles({ folderToken, pageToken, pageSize = 50 } = {}) {
    const payload = await http.request('GET', '/drive/v1/files', {
      query: compact({ page_size: pageSize, folder_token: folderToken, page_token: pageToken }),
    })
    const data = unwrap(payload)
    const files = Array.isArray(data?.files)
      ? data.files
      : Array.isArray(data?.items)
        ? data.items
        : []
    return {
      files: files.map(normalizeFile),
      nextPageToken: str(data?.next_page_token),
      hasMore: bool(data?.has_more),
    }
  }

  /** VERIFIED: GET /wiki/v2/spaces?page_size=50 (this account had 0 spaces). */
  async function listSpaces({ pageSize = 50, pageToken } = {}) {
    const payload = await http.request('GET', '/wiki/v2/spaces', {
      query: compact({ page_size: pageSize, page_token: pageToken }),
    })
    const data = unwrap(payload)
    const items = Array.isArray(data?.items) ? data.items : []
    return {
      spaces: items.map(normalizeSpace),
      nextPageToken: str(data?.page_token),
      hasMore: bool(data?.has_more),
    }
  }

  /**
   * Map a search token to the id the docx endpoints accept.
   * VERIFIED shape: POST /drive/v1/metas/batch_query with
   * `{ request_docs: [{ doc_token, doc_type }], with_url: true }`; read
   * `obj_token` out of `data.metas[]`.
   *
   * If this endpoint cannot answer, fail loudly as `doc-token-unresolved`
   * carrying the original response message — never guess an id.
   */
  async function resolveDoc({ token, docType = 'docx' } = {}) {
    if (!token) {
      throw makeError({ code: 'doc-token-unresolved', message: '无法把 token 解析成文档 id：调用方没有给 token' })
    }
    let payload
    try {
      payload = await http.request('POST', '/drive/v1/metas/batch_query', {
        body: {
          request_docs: [{ doc_token: token, doc_type: docType }],
          with_url: true,
        },
      })
    } catch (cause) {
      throw makeError({
        code: 'doc-token-unresolved',
        message: `无法把 token 解析成文档 id（doc-token-unresolved）：${
          cause && cause.message ? cause.message : cause
        }`,
        raw: cause && cause.raw !== undefined ? cause.raw : null,
      })
    }

    const data = unwrap(payload)
    const metas = Array.isArray(data?.metas)
      ? data.metas
      : Array.isArray(data?.items)
        ? data.items
        : []
    const hit = metas.length ? metas[0] : null
    const objToken = str(hit?.obj_token ?? hit?.objToken)
    if (!objToken) {
      // A plain `docx` describes ITSELF in the metas reply: title + url, no `obj_token`
      // (that field belongs to wrappers such as bitable/sheet). Falling back to the id here
      // made the tab show "I9wIdetrua…" instead of the note title and drop the 原文 link
      // (measured 2026-11-03). So a reply that names this document counts as a resolve.
      const title = str(hit?.title)
      const url = str(hit?.url)
      if (title || url) return { objToken: String(token), title, url }
      const failed = Array.isArray(data?.failed_list) ? data.failed_list : []
      const reason = failed.length
        ? failed.map((entry) => str(entry?.fail_reason) ?? 'unknown').join('; ')
        : '接口没有返回 obj_token'
      throw makeError({
        code: 'doc-token-unresolved',
        message: `无法把 token 解析成文档 id（doc-token-unresolved）：${reason}`,
        raw: payload,
      })
    }
    return { objToken, url: str(hit?.url), title: str(hit?.title) }
  }

  /**
   * Create an empty docx document. Shape-only (NOT exercised against the
   * live service on purpose).
   *
   * WARNING (measured): a request with `{}` or an empty title really does
   * create a blank document. The guard below refuses blank titles before any
   * request leaves, so an accidental `createDoc({})` cannot litter the space.
   * `folder_token` is always sent (null = create in the caller's own space).
   */
  async function createDoc({ title, folderToken } = {}) {
    const name = typeof title === 'string' ? title.trim() : ''
    if (!name) {
      throw makeError({
        code: 'title-required',
        message: 'createDoc 拒绝空标题：飞书在 title 为空时也会真的建出一篇空文档，所以先在这里挡住',
      })
    }
    const payload = await http.request('POST', '/docx/v1/documents', {
      body: { title: name, folder_token: str(folderToken) },
    })
    const document = unwrap(payload)?.document ?? null
    return {
      documentId: str(document?.document_id),
      title: str(document?.title) ?? name,
      url: str(document?.url),
      revisionId: num(document?.revision_id),
    }
  }

  /**
   * Append a paragraph. Shape-only (NOT exercised against the live service —
   * the tests only assert "POST + a paragraph child in the body").
   *
   * `POST /docx/v1/documents/{id}/blocks/{block_id}/children`. For a fresh
   * document the root block id equals the document id, hence the default.
   */
  async function appendText({ id, text, blockId } = {}) {
    if (!id) throw makeError({ code: 'id-required', message: 'appendText 需要文档 id' })
    const content = text === undefined || text === null ? '' : String(text)
    if (!content) {
      throw makeError({ code: 'text-required', message: 'appendText 需要非空 text（空内容等于不追加任何东西）' })
    }
    const block = blockId ?? id
    const payload = await http.request(
      'POST',
      `/docx/v1/documents/${encodeId(id)}/blocks/${encodeId(block)}/children`,
      {
        body: {
          children: [{ block_type: 2, text: { elements: [{ text_run: { content } }] } }],
          index: -1,
        },
      },
    )
    const data = unwrap(payload)
    return {
      documentId: String(id),
      blockId: String(block),
      children: Array.isArray(data?.children) ? data.children : null,
    }
  }

  /**
   * Move a cloud document to the trash.
   *
   * `DELETE /drive/v1/files/{file_token}?type=docx` — the Drive "files" deletion, which is
   * what the Feishu UI's own delete does. Needs scope `drive:drive` (the session already
   * carries it). The service answers with a **task id** because the deletion is
   * asynchronous on their side, so the honest return value is "trash requested", not
   * "gone": callers should re-read to confirm.
   *
   * NOT exercised against the live service when this line was written; the first real call
   * is recorded in `台账.md`.
   *
   * MEASURED (2026-10-31, two real deletions): the response carries **no `task_id`** for
   * docx — `Data {}` — so `taskId` comes back as `''`. What proves the deletion is a
   * follow-up call: `readDoc` then fails with code **1770003 `resource deleted` (HTTP 400)**.
   */
  async function deleteDoc({ id, docType = 'docx' } = {}) {
    if (!id) throw makeError({ code: 'id-required', message: 'deleteDoc 需要文档 id' })
    const type = String(docType || 'docx')
    const payload = await http.request('DELETE', `/drive/v1/files/${encodeId(id)}?type=${encodeURIComponent(type)}`)
    const data = unwrap(payload)
    return {
      documentId: String(id),
      docType: type,
      taskId: data?.task_id === undefined || data?.task_id === null ? '' : String(data.task_id),
    }
  }

  /**
   * Upload ONE file into a Drive folder (`POST /drive/v1/files/upload_all`, multipart).
   *
   * Scope: `drive:file` (write). `upload_all` is capped by Feishu at 20 MB; bigger files
   * need the chunked `upload_prepare/part/finish` flow, which this plugin does not do —
   * the tool refuses instead of silently half-uploading.
   *
   * NOT exercised against the live service: the first real call needs the scope above.
   */
  async function uploadFile({ name, bytes, folderToken } = {}) {
    const fileName = typeof name === 'string' ? name.trim() : ''
    if (!fileName) throw makeError({ code: 'name-required', message: 'uploadFile 需要一个文件名' })
    if (!bytes || typeof bytes.length !== 'number' || bytes.length === 0) {
      throw makeError({ code: 'bytes-required', message: 'uploadFile 需要非空文件内容' })
    }
    const form = new FormData()
    form.append('file_name', fileName)
    form.append('parent_type', 'explorer')
    form.append('parent_node', str(folderToken) ?? '')
    form.append('size', String(bytes.length))
    form.append('file', new Blob([bytes]), fileName)
    const payload = await http.request('POST', '/drive/v1/files/upload_all', { formData: form })
    const data = unwrap(payload)
    return {
      fileToken: str(data?.file_token),
      name: str(data?.name) ?? fileName,
      size: Number.isFinite(Number(data?.size)) ? Number(data.size) : bytes.length,
    }
  }

  /**
   * Create one folder — a "notebook" in the tab's vocabulary.
   *
   * Verified live 2026-11-02: `POST /drive/v1/files/create_folder` { name, folder_token }
   * returns `{ token, url }`. An empty `folder_token` means "in the caller's own space".
   */
  async function createFolder({ name, folderToken } = {}) {
    const folderName = typeof name === 'string' ? name.trim() : ''
    if (!folderName) throw makeError({ code: 'name-required', message: 'createFolder 需要一个文件夹名' })
    const payload = await http.request('POST', '/drive/v1/files/create_folder', {
      body: { name: folderName, folder_token: str(folderToken) ?? '' },
    })
    const data = unwrap(payload)
    const token = str(data?.token)
    if (!token) throw makeError({ code: 'no-token', message: 'createFolder 没有拿到 token' })
    return { token, url: str(data?.url) ?? '' }
  }

  /**
   * Rename a document or folder.
   *
   * The cloud API is a single PATCH on the drive file: `PATCH /drive/v1/files/{token}?type=docx`
   * with `{ name }`. `type` must be the real cloud type — a wrong one is rejected, so it is a
   * parameter rather than a guess (same convention as moveFile).
   */
  /**
   * Rename a document by rewriting its **root block's text**.
   *
   * Why: `PATCH /drive/v1/files/{token}` needs the user-level `docx:document:write_only` scope,
   * which a self-built app only gets after enabling it in the developer console. Block updates
   * use `docx:document`, which this app already has — so this is the fallback that works.
   */
  async function renameViaBlock({ id, name } = {}) {
    const docId = str(id)
    const nextName = typeof name === 'string' ? name.trim() : ''
    if (!docId) throw makeError({ code: 'id-required', message: 'renameViaBlock 需要文档 id' })
    if (!nextName) throw makeError({ code: 'name-required', message: 'renameViaBlock 需要新名字' })
    const payload = await http.request('PATCH', `/docx/v1/documents/${encodeId(docId)}/blocks/${encodeId(docId)}`, {
      body: { update_text_elements: { elements: [{ text_run: { content: nextName } }] } },
    })
    unwrap(payload)
    return { token: docId, name: nextName, via: 'block' }
  }

  async function renameFile({ token, name, docType = 'docx' } = {}) {
    const id = str(token)
    if (!id) throw makeError({ code: 'id-required', message: 'renameFile 需要文件 token' })
    const nextName = typeof name === 'string' ? name.trim() : ''
    if (!nextName) throw makeError({ code: 'name-required', message: 'renameFile 需要一个新名字' })
    const type = String(docType || 'docx')
    // 先走 drive 的改名；若是"权限不足"（自建应用没在后台开 docx:document:write_only），
    // 退回块级改名——那条用的是我们已有的 docx:document。
    try {
      const payload = await http.request('PATCH', `/drive/v1/files/${encodeURIComponent(id)}?type=${encodeURIComponent(type)}`, {
        body: { name: nextName },
      })
      unwrap(payload)
      return { token: id, name: nextName, type }
    } catch (error) {
      const message = String(error?.message ?? error)
      if (!/99991679|Unauthorized|permission|Forbidden/i.test(message)) throw error
      return await renameViaBlock({ id, name: nextName })
    }
  }

  /**
   * Move one file into a folder.
   *
   * Verified live 2026-11-02: `POST /drive/v1/files/{token}/move` { type, folder_token }.
   * `type` is the real cloud type (`docx`, `sheet`, `bitable`, `file`, `folder`) — a wrong
   * type comes back as an error, which is why it is a parameter rather than a guess.
   */
  async function moveFile({ token, docType = 'docx', folderToken } = {}) {
    const id = str(token)
    if (!id) throw makeError({ code: 'id-required', message: 'moveFile 需要文件 token' })
    const target = str(folderToken)
    if (!target) throw makeError({ code: 'folder-required', message: 'moveFile 需要目标文件夹 token' })
    const type = String(docType || 'docx')
    const payload = await http.request('POST', `/drive/v1/files/${encodeId(id)}/move`, {
      body: { type, folder_token: target },
    })
    unwrap(payload)
    return { token: id, docType: type, folderToken: target }
  }


  /**
   * Replace a document's whole body: delete its root children, then write the new text.
   *
   * Feishu docx has no "set the body" primitive, so this is the two-step dance. It is the
   * write path behind the tab's 保存 button: the user edits locally and expects the document
   * to become what they see, not to grow a second copy.
   *
   * Safety: the old body is read back first and re-appended if the write fails, so a failed
   * replace reports an error with the text still in the document rather than an empty shell.
   */
  async function replaceDoc({ id, text: nextText } = {}) {
    const docId = str(id)
    if (!docId) throw makeError({ code: 'id-required', message: 'replaceDoc 需要文档 id' })
    const body = typeof nextText === 'string' ? nextText : ''
    const before = await readBlocks({ id: docId })
    const children = (Array.isArray(before.items) ? before.items : [])
      .filter((block) => String(block.parentId) === docId)
    const previous = children.map((block) => block.text).filter((line) => typeof line === 'string' && line !== '').join('\n')
    try {
      if (children.length) {
        await http.request('DELETE', `/docx/v1/documents/${encodeId(docId)}/blocks/${encodeId(docId)}/children/batch_delete`, {
          body: { start_index: 0, end_index: children.length },
        })
      }
      if (body) await appendText({ id: docId, text: body })
    } catch (cause) {
      if (previous) {
        try {
          await appendText({ id: docId, text: previous })
        } catch {
          // Both paths failed; the caller still gets the original error, which is the real one.
        }
      }
      throw cause
    }
    return { documentId: docId, replacedBlocks: children.length, chars: body.length }
  }

  return {
    ...media,
    search, readDoc, readBlocks, listFiles, listSpaces, resolveDoc, createDoc, appendText, deleteDoc, uploadFile,
    createFolder, renameFile, renameViaBlock, moveFile, replaceDoc,
  }
}