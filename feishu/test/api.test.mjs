/**
 * Offline tests for feishu/src/api.js.
 *
 * `http` is a hand-written fake: it records every call and replays canned
 * JSON, so nothing here touches the network. Assertions about request shapes
 * for the NOT-live-verified endpoints (createDoc / appendText) are shape
 * assertions only — this file does not claim those calls ever succeeded.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createApi } from '../src/api.js'

/** Fake transport: records { method, path, options } and replays `handler`. */
function makeFakeHttp(handler) {
  const calls = []
  return {
    calls,
    async request(method, path, options = {}) {
      const call = { method, path, options }
      calls.push(call)
      return handler(call, calls.length - 1)
    },
  }
}

function apiError(code, message) {
  return Object.assign(new Error(message), { code, status: null, raw: { code, msg: message } })
}

test('search: POSTs the documented body and unwraps data.docs_entities', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: {
      docs_entities: [
        { docs_token: 'doxcnAAA', docs_type: 'docx', owner_id: 'ou_1', title: '笔记 A' },
        { docs_token: 'bascnBBB', docs_type: 'bitable', owner_id: 'ou_2', title: '笔记 B' },
      ],
      has_more: false,
    },
  }))
  const api = createApi({ http })
  const items = await api.search({ q: '笔记', count: 5 })

  assert.equal(http.calls.length, 1)
  assert.equal(http.calls[0].method, 'POST')
  assert.equal(http.calls[0].path, '/suite/docs-api/search/object')
  assert.deepEqual(http.calls[0].options.body, { search_key: '笔记', count: 5 })
  assert.deepEqual(items, [
    { id: 'doxcnAAA', title: '笔记 A', type: 'docx', url: null, updatedAt: null },
    { id: 'bascnBBB', title: '笔记 B', type: 'bitable', url: null, updatedAt: null },
  ])
})

test('search: falls back to data.items and to the legacy token field', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: { items: [{ token: 'legacyTok', doc_type: 'docx', title: '旧形状', url: 'https://x/1' }] },
  }))
  const items = await createApi({ http }).search({ q: 'x' })

  assert.deepEqual(items, [
    { id: 'legacyTok', title: '旧形状', type: 'docx', url: 'https://x/1', updatedAt: null },
  ])
  // default count is part of the request shape
  assert.deepEqual(http.calls[0].options.body, { search_key: 'x', count: 5 })
})

test('normalisation: missing fields become null, never undefined', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { docs_entities: [{ docs_token: 'only-id' }] } }))
  const [item] = await createApi({ http }).search({ q: 'x' })

  assert.deepEqual(item, { id: 'only-id', title: null, type: null, url: null, updatedAt: null })
  assert.equal(Object.keys(item).length, 5, 'the keys survive JSON serialisation')
  assert.ok(JSON.stringify(item).includes('"title":null'))
  assert.ok(!JSON.stringify(item).includes('undefined'))
  assert.ok(Object.values(item).every((value) => value !== undefined))
})

test('readDoc: reads the docs_token directly, with exactly one request', async () => {
  const http = makeFakeHttp((call) => {
    if (call.path === '/docx/v1/documents/doxcnAAA/raw_content') {
      return { code: 0, data: { content: '正文 228 字' } }
    }
    throw new Error(`unexpected path ${call.path}`)
  })
  const out = await createApi({ http }).readDoc({ id: 'doxcnAAA' })

  assert.deepEqual(out, { content: '正文 228 字' })
  assert.equal(http.calls.length, 1, 'no hidden resolveDoc before reading')
  assert.equal(http.calls[0].method, 'GET')
  assert.equal(http.calls[0].path, '/docx/v1/documents/doxcnAAA/raw_content')
  assert.equal(http.calls[0].options.body, undefined)
})

test('resolveDoc: batch_query body, then readDoc uses the returned obj_token', async () => {
  const http = makeFakeHttp((call) => {
    if (call.path === '/drive/v1/metas/batch_query') {
      return {
        code: 0,
        data: {
          metas: [
            { doc_token: 'srcTok', obj_token: 'objTok', obj_type: 'docx', title: '目标文档', url: 'https://x/obj' },
          ],
        },
      }
    }
    if (call.path === '/docx/v1/documents/objTok/raw_content') {
      return { code: 0, data: { content: '换成 obj_token 之后读到的正文' } }
    }
    throw new Error(`unexpected path ${call.path}`)
  })
  const api = createApi({ http })

  const resolved = await api.resolveDoc({ token: 'srcTok', docType: 'docx' })
  assert.deepEqual(resolved, { objToken: 'objTok', url: 'https://x/obj', title: '目标文档' })
  assert.equal(http.calls[0].method, 'POST')
  assert.equal(http.calls[0].path, '/drive/v1/metas/batch_query')
  assert.deepEqual(http.calls[0].options.body, {
    request_docs: [{ doc_token: 'srcTok', doc_type: 'docx' }],
    with_url: true,
  })

  const out = await api.readDoc({ id: resolved.objToken })
  assert.deepEqual(out, { content: '换成 obj_token 之后读到的正文' })
  assert.equal(http.calls[1].path, '/docx/v1/documents/objTok/raw_content')
})

test('readDoc: a 99992402 falls back to resolveDoc once, never in a loop', async () => {
  const http = makeFakeHttp((call) => {
    if (call.path === '/docx/v1/documents/srcTok/raw_content') {
      throw apiError(99992402, 'invalid doc id')
    }
    if (call.path === '/drive/v1/metas/batch_query') {
      return { code: 0, data: { metas: [{ doc_token: 'srcTok', obj_token: 'objTok', title: 'T', url: null }] } }
    }
    if (call.path === '/docx/v1/documents/objTok/raw_content') {
      return { code: 0, data: { content: '兜底读到了' } }
    }
    throw new Error(`unexpected path ${call.path}`)
  })
  const out = await createApi({ http }).readDoc({ id: 'srcTok' })

  assert.deepEqual(out, { content: '兜底读到了' })
  assert.deepEqual(
    http.calls.map((call) => call.path),
    [
      '/docx/v1/documents/srcTok/raw_content',
      '/drive/v1/metas/batch_query',
      '/docx/v1/documents/objTok/raw_content',
    ],
  )
})

test('readDoc: when the fallback cannot resolve, it throws doc-token-unresolved with the original msg', async () => {
  const http = makeFakeHttp((call) => {
    if (call.path === '/docx/v1/documents/srcTok/raw_content') {
      throw apiError(99992402, 'invalid doc id')
    }
    if (call.path === '/drive/v1/metas/batch_query') {
      throw apiError(99992402, 'batch_query rejected the doc_token')
    }
    throw new Error(`unexpected path ${call.path}`)
  })
  const error = await createApi({ http })
    .readDoc({ id: 'srcTok' })
    .then(
      () => null,
      (caught) => caught,
    )

  assert.ok(error, 'readDoc must reject')
  assert.equal(error.code, 'doc-token-unresolved')
  assert.ok(error.message.includes('batch_query rejected the doc_token'), error.message)
  assert.equal(http.calls.filter((call) => call.path === '/drive/v1/metas/batch_query').length, 1)
})

test('readDoc: fallback can be switched off by the caller', async () => {
  const http = makeFakeHttp(() => {
    throw apiError(99992402, 'invalid doc id')
  })
  const error = await createApi({ http })
    .readDoc({ id: 'srcTok', fallback: false })
    .catch((caught) => caught)

  assert.equal(error.code, 99992402)
  assert.equal(http.calls.length, 1)
})

test('readDoc / readBlocks: reject a missing id before any request', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  const api = createApi({ http })
  assert.equal((await api.readDoc({}).catch((error) => error)).code, 'id-required')
  assert.equal((await api.readBlocks({}).catch((error) => error)).code, 'id-required')
  assert.equal(http.calls.length, 0)
})

test('readBlocks: page_size=100, normalised items and text extraction', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: {
      items: [
        {
          block_id: 'blk1',
          parent_id: 'doxcnAAA',
          block_type: 2,
          text: { elements: [{ text_run: { content: '第一行' } }, { text_run: { content: '第二行' } }] },
        },
        { block_id: 'blk2' },
      ],
      has_more: false,
      page_token: null,
    },
  }))
  const out = await createApi({ http }).readBlocks({ id: 'doxcnAAA' })

  assert.equal(http.calls[0].method, 'GET')
  assert.equal(http.calls[0].path, '/docx/v1/documents/doxcnAAA/blocks')
  assert.deepEqual(http.calls[0].options.query, { page_size: 100 })
  assert.deepEqual(out, {
    items: [
      { blockId: 'blk1', parentId: 'doxcnAAA', blockType: 2, text: '第一行第二行', imageToken: null, width: null, height: null },
      { blockId: 'blk2', parentId: null, blockType: null, text: null, imageToken: null, width: null, height: null },
    ],
    hasMore: false,
    pageToken: null,
  })
})

test('listFiles: pagination parameters are passed through, and omitted when absent', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: { files: [{ token: 'f1', name: 'a.docx', type: 'docx' }], next_page_token: 'pg2', has_more: true },
  }))
  const api = createApi({ http })

  const first = await api.listFiles({ folderToken: 'fld1', pageToken: 'pg1' })
  assert.equal(http.calls[0].method, 'GET')
  assert.equal(http.calls[0].path, '/drive/v1/files')
  assert.deepEqual(http.calls[0].options.query, {
    page_size: 50,
    folder_token: 'fld1',
    page_token: 'pg1',
  })
  assert.deepEqual(first, {
    files: [{ token: 'f1', name: 'a.docx', type: 'docx', url: null, updatedAt: null }],
    nextPageToken: 'pg2',
    hasMore: true,
  })

  await api.listFiles({})
  assert.deepEqual(http.calls[1].options.query, { page_size: 50 })
  assert.ok(!('folder_token' in http.calls[1].options.query))
  assert.ok(!('page_token' in http.calls[1].options.query))
})

test('listSpaces: VERIFIED zero-space account comes back as an empty array', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { items: [], has_more: false, page_token: null } }))
  const out = await createApi({ http }).listSpaces()

  assert.equal(http.calls[0].method, 'GET')
  assert.equal(http.calls[0].path, '/wiki/v2/spaces')
  assert.deepEqual(http.calls[0].options.query, { page_size: 50 })
  assert.deepEqual(out, { spaces: [], nextPageToken: null, hasMore: false })
})

test('listSpaces: normalises a space and nulls the fields it lacks', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: { items: [{ space_id: 'sp1', name: '知识库', description: '说明', visibility: 'public' }] },
  }))
  const out = await createApi({ http }).listSpaces()

  assert.deepEqual(out.spaces, [
    { spaceId: 'sp1', name: '知识库', description: '说明', spaceType: null, visibility: 'public' },
  ])
  assert.equal(out.hasMore, null, 'a boolean the server omitted is reported as null')
})

test('createDoc: request shape only (empty titles are refused before any request)', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: { document: { document_id: 'docxNew', title: '周报', revision_id: 3, url: null } },
  }))
  const api = createApi({ http })

  const created = await api.createDoc({ title: '周报' })
  assert.equal(http.calls[0].method, 'POST')
  assert.equal(http.calls[0].path, '/docx/v1/documents')
  assert.deepEqual(http.calls[0].options.body, { title: '周报', folder_token: null })
  assert.deepEqual(created, { documentId: 'docxNew', title: '周报', url: null, revisionId: 3 })

  await api.createDoc({ title: '周报2', folderToken: 'fld9' })
  assert.deepEqual(http.calls[1].options.body, { title: '周报2', folder_token: 'fld9' })

  // Guard: a live `POST /docx/v1/documents` with `{}` really does create a
  // blank document, so the empty-title case must never reach the transport.
  const blank = makeFakeHttp(() => ({ code: 0, data: {} }))
  const error = await createApi({ http: blank })
    .createDoc({ title: '   ' })
    .catch((caught) => caught)
  assert.equal(error.code, 'title-required')
  assert.equal(blank.calls.length, 0)
})

test('appendText: asserts the POST shape and the paragraph child (shape-only, never run live)', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { children: [{ block_id: 'blkNew' }] } }))
  const api = createApi({ http })

  const out = await api.appendText({ id: 'docx1', text: '补充一行' })
  assert.equal(http.calls[0].method, 'POST')
  assert.equal(http.calls[0].path, '/docx/v1/documents/docx1/blocks/docx1/children')
  const body = http.calls[0].options.body
  assert.equal(body.index, -1)
  assert.equal(body.children.length, 1)
  assert.equal(body.children[0].block_type, 2)
  assert.equal(body.children[0].text.elements[0].text_run.content, '补充一行')
  assert.deepEqual(out, { documentId: 'docx1', blockId: 'docx1', children: [{ block_id: 'blkNew' }] })

  await api.appendText({ id: 'docx1', text: 'x', blockId: 'blk9' })
  assert.equal(http.calls[1].path, '/docx/v1/documents/docx1/blocks/blk9/children')

  const blank = makeFakeHttp(() => ({ code: 0, data: {} }))
  const error = await createApi({ http: blank })
    .appendText({ id: 'docx1', text: '' })
    .catch((caught) => caught)
  assert.equal(error.code, 'text-required')
  assert.equal(blank.calls.length, 0)
})

test('deleteDoc: DELETEs the drive file with ?type=docx and returns the async task id', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { task_id: 'task-1' } }))
  const api = createApi({ http })

  const out = await api.deleteDoc({ id: 'doxcnAAA' })
  assert.equal(http.calls[0].method, 'DELETE')
  assert.equal(http.calls[0].path, '/drive/v1/files/doxcnAAA?type=docx')
  assert.deepEqual(out, { documentId: 'doxcnAAA', docType: 'docx', taskId: 'task-1' })

  await api.deleteDoc({ id: 'sht1', docType: 'sheet' })
  assert.equal(http.calls[1].path, '/drive/v1/files/sht1?type=sheet')

  const blank = makeFakeHttp(() => ({ code: 0, data: {} }))
  const error = await createApi({ http: blank })
    .deleteDoc({})
    .catch((caught) => caught)
  assert.equal(error.code, 'id-required')
  assert.equal(blank.calls.length, 0)
})

test('createApi: needs a real transport and exposes the documented surface', () => {
  assert.throws(() => createApi({}), /http/)
  assert.throws(() => createApi(), /http/)

  const api = createApi({ http: makeFakeHttp(() => ({ code: 0, data: {} })) })
  assert.deepEqual(Object.keys(api).sort(), [
    'addImage', 'appendText', 'createDoc', 'createFolder', 'deleteDoc', 'downloadMedia',
    'listFiles', 'listSpaces', 'moveFile', 'readBlocks', 'readDoc', 'readImages', 'renameFile',
    'renameViaBlock', 'replaceDoc', 'resolveDoc', 'search', 'uploadFile', 'uploadMedia',
  ])
})
test('uploadFile: POSTs multipart to /drive/v1/files/upload_all with the documented fields', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { file_token: 'boxcnUPLOADED', name: 'note.md', size: 12 } }))
  const api = createApi({ http })
  const bytes = Buffer.from('hello world!', 'utf8')

  const out = await api.uploadFile({ name: 'note.md', bytes, folderToken: 'fld1' })
  const call = http.calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.path, '/drive/v1/files/upload_all')
  const form = call.options.formData
  assert.ok(form && typeof form.get === 'function', 'multipart body must be a FormData')
  assert.equal(form.get('file_name'), 'note.md')
  assert.equal(form.get('parent_type'), 'explorer')
  assert.equal(form.get('parent_node'), 'fld1')
  assert.equal(form.get('size'), String(bytes.length))
  assert.ok(form.get('file'), 'the file part must be attached')
  assert.deepEqual(out, { fileToken: 'boxcnUPLOADED', name: 'note.md', size: 12 })

  // root upload sends an empty parent_node, never undefined
  await api.uploadFile({ name: 'b.txt', bytes: Buffer.from('x') })
  assert.equal(http.calls[1].options.formData.get('parent_node'), '')

  const blank = makeFakeHttp(() => ({ code: 0, data: {} }))
  const noName = await createApi({ http: blank }).uploadFile({ bytes }).catch((e) => e)
  assert.equal(noName.code, 'name-required')
  const noBytes = await createApi({ http: blank }).uploadFile({ name: 'a.txt', bytes: Buffer.alloc(0) }).catch((e) => e)
  assert.equal(noBytes.code, 'bytes-required')
  assert.equal(blank.calls.length, 0, 'the guards must fire before any request')
})

test('createFolder: POST /drive/v1/files/create_folder with the name and the parent', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { token: 'fld123', url: 'https://x/drive/folder/fld123' } }))
  const out = await createApi({ http }).createFolder({ name: '  技术  ', folderToken: '' })
  assert.deepEqual(out, { token: 'fld123', url: 'https://x/drive/folder/fld123' })
  assert.equal(http.calls.length, 1)
  assert.equal(http.calls[0].method, 'POST')
  assert.equal(http.calls[0].path, '/drive/v1/files/create_folder')
  assert.deepEqual(http.calls[0].options.body, { name: '技术', folder_token: '' })
})

test('createFolder: an empty name never reaches the network', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  await assert.rejects(() => createApi({ http }).createFolder({ name: '   ' }), (error) => error.code === 'name-required')
  assert.equal(http.calls.length, 0)
})

test('createFolder: a reply without a token is an error, not a silent success', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  await assert.rejects(() => createApi({ http }).createFolder({ name: '技术' }), (error) => error.code === 'no-token')
})

test('moveFile: POST /drive/v1/files/{id}/move with the real type and the target folder', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  const out = await createApi({ http }).moveFile({ token: 'tok1', docType: 'sheet', folderToken: 'fld9' })
  assert.deepEqual(out, { token: 'tok1', docType: 'sheet', folderToken: 'fld9' })
  assert.equal(http.calls[0].path, '/drive/v1/files/tok1/move')
  assert.deepEqual(http.calls[0].options.body, { type: 'sheet', folder_token: 'fld9' })
})

test('moveFile: missing folder or token is refused before any request', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  await assert.rejects(() => createApi({ http }).moveFile({ token: 'tok1' }), (error) => error.code === 'folder-required')
  await assert.rejects(() => createApi({ http }).moveFile({ folderToken: 'fld9' }), (error) => error.code === 'id-required')
  assert.equal(http.calls.length, 0)
})

test('resolveDoc: a docx reply that names the document resolves to its own token (title + url kept)', async () => {
  const http = makeFakeHttp(() => ({
    code: 0,
    data: { metas: [{ doc_token: 'doxcnSELF', doc_type: 'docx', title: '2026-11 工作日志', url: 'https://x/docx/doxcnSELF' }] },
  }))
  const out = await createApi({ http }).resolveDoc({ token: 'doxcnSELF', docType: 'docx' })
  assert.deepEqual(out, { objToken: 'doxcnSELF', title: '2026-11 工作日志', url: 'https://x/docx/doxcnSELF' })
})

test('resolveDoc: a reply with neither obj_token nor a name still fails loudly', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: { metas: [{ doc_token: 'doxcnX', doc_type: 'docx' }], failed_list: [{ fail_reason: 'not found' }] } }))
  await assert.rejects(() => createApi({ http }).resolveDoc({ token: 'doxcnX' }), (error) => error.code === 'doc-token-unresolved')
})

test('replaceDoc: deletes the root children, then appends the new body', async () => {
  const http = makeFakeHttp((call) => {
    if (call.method === 'GET' && call.path.endsWith('/blocks')) {
      return { code: 0, data: { items: [
        { block_id: 'b1', parent_id: 'doxcnDOC', block_type: 2 },
        { block_id: 'b2', parent_id: 'doxcnDOC', block_type: 2 },
        { block_id: 'b3', parent_id: 'child1', block_type: 2 },
      ] } }
    }
    if (call.method === 'DELETE') return { code: 0, data: {} }
    return { code: 0, data: { children: [{ block_id: 'new' }] } }
  })
  const out = await createApi({ http }).replaceDoc({ id: 'doxcnDOC', text: '新正文' })
  assert.equal(out.replacedBlocks, 2, '只有根级子块被删（嵌套块不动）')
  assert.equal(out.chars, 3)
  const del = http.calls.find((call) => call.method === 'DELETE')
  assert.ok(del, '必须先删旧块')
  assert.equal(del.path, '/docx/v1/documents/doxcnDOC/blocks/doxcnDOC/children/batch_delete')
  assert.deepEqual(del.options.body, { start_index: 0, end_index: 2 })
  const post = http.calls.filter((call) => call.method === 'POST')
  assert.equal(post.length, 1, '然后写一次新正文')
})

test('replaceDoc: an empty document skips the delete and just writes', async () => {
  const http = makeFakeHttp((call) => {
    if (call.method === 'GET') return { code: 0, data: { items: [] } }
    return { code: 0, data: { children: [] } }
  })
  const out = await createApi({ http }).replaceDoc({ id: 'doxcnDOC', text: '第一段' })
  assert.equal(out.replacedBlocks, 0)
  assert.equal(http.calls.filter((call) => call.method === 'DELETE').length, 0)
})

test('replaceDoc: needs an id', async () => {
  const http = makeFakeHttp(() => ({ code: 0, data: {} }))
  await assert.rejects(() => createApi({ http }).replaceDoc({ text: 'x' }), (error) => error.code === 'id-required')
})
