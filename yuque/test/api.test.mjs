/**
 * The API facade: endpoint shapes, field normalisation, the serial scheduler,
 * and the two search modes. `fetch` is injected; nothing here opens a socket.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_LOCAL_BODY_DOCS, createApi, createSerialScheduler, mapDocFull, mapDocSummary, mapRepo,
  namespaceFromUrl, snippetAround, truncateBody,
} from '../src/api.js'
import { YuqueError } from '../src/http.js'
import { FAKE_TOKEN, fakeFetch, jsonResponse, routeOf } from './helpers.mjs'

const USER = { data: { id: 7, login: 'alice', name: 'Alice', avatar_url: 'https://cdn/avatar.png' } }
const REPOS = {
  data: [
    { id: 1, name: '我的笔记', namespace: 'alice/mynotes', description: '个人笔记', docs_count: 42, public: 1, updated_at: '2026-10-01T08:00:00.000Z' },
    { id: 2, name: 'Work', namespace: 'alice/work', description: '', docs_count: 0, public: false },
  ],
}
const DOCS = {
  data: [
    { id: 101, slug: 'hello', title: 'Hello 世界', word_count: 120, public: true, updated_at: '2026-10-02T08:00:00.000Z' },
    { id: 102, slug: 'draft', title: '草稿', word_count: 3 },
  ],
}
const DOC = {
  data: { id: 101, slug: 'hello', title: 'Hello 世界', body: '# 标题\n\n正文内容', word_count: 120, updated_at: '2026-10-02T08:00:00.000Z' },
}

test('mapRepo / mapDocSummary: missing fields become null, 1/0 becomes boolean', () => {
  const repo = mapRepo(REPOS.data[0])
  assert.equal(repo.namespace, 'alice/mynotes')
  assert.equal(repo.docCount, 42)
  assert.equal(repo.public, true)
  assert.equal(repo.updatedAt, '2026-10-01T08:00:00.000Z')

  const bare = mapRepo({ id: 9, name: 'x', namespace: 'a/b' })
  assert.equal(bare.description, '', '描述缺失是空串，不是 undefined')
  assert.equal(bare.docCount, null)
  assert.equal(bare.public, null)
  assert.equal(bare.updatedAt, null)

  const doc = mapDocSummary(DOCS.data[1])
  assert.equal(doc.public, null, '没给 public 就是 null，不猜 false')
  assert.equal(doc.wordCount, 3)
  assert.equal(mapDocFull({}).body, '')
})

test('listRepos: pagination params, and the data array is unwrapped', async () => {
  const fetchImpl = fakeFetch((url) => (url.includes('/users/') ? jsonResponse(200, REPOS) : jsonResponse(200, USER)))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  const repos = await api.listRepos({ offset: 20, limit: 50 })
  assert.equal(repos.length, 2)
  const call = fetchImpl.calls[1]
  const { path, query } = routeOf(call)
  assert.equal(path, '/users/alice/repos', 'login 来自 GET /user，不需要调用方再给')
  assert.equal(query.get('offset'), '20')
  assert.equal(query.get('limit'), '50')
})

test('whoami is memoised: one tool call must not ask twice', async () => {
  const fetchImpl = fakeFetch((url) => (url.includes('/users/') ? jsonResponse(200, REPOS) : jsonResponse(200, USER)))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  const first = await api.whoami()
  const second = await api.whoami()
  assert.deepEqual(first, second)
  assert.equal(fetchImpl.count(), 1)

  await api.listRepos({ limit: 10 })
  assert.equal(fetchImpl.count(), 2, '列知识库复用已拿到的 login')
})

test('listDocs / getDoc: the namespace is encoded per segment, not wholesale', async () => {
  const fetchImpl = fakeFetch((url) => (url.includes('/docs/hello') ? jsonResponse(200, DOC) : jsonResponse(200, DOCS)))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })

  await api.listDocs({ namespace: '中文/我的 笔记', limit: 30 })
  assert.equal(routeOf(fetchImpl.calls[0]).path, '/repos/%E4%B8%AD%E6%96%87/%E6%88%91%E7%9A%84%20%E7%AC%94%E8%AE%B0/docs')

  const doc = await api.getDoc({ namespace: 'alice/mynotes', idOrSlug: 'hello' })
  assert.equal(routeOf(fetchImpl.calls[1]).path, '/repos/alice/mynotes/docs/hello')
  assert.equal(doc.title, 'Hello 世界')
  assert.match(doc.body, /正文内容/)
})

test('getDoc refuses an empty identifier instead of hitting a broken URL', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, DOC))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  await assert.rejects(() => api.getDoc({ namespace: 'alice/mynotes' }), /需要 slug 或 id/)
  assert.equal(fetchImpl.count(), 0)
})

test('createDoc always sends format: markdown', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { data: { id: 200, slug: 'new-note', title: '新笔记' } }))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  const created = await api.createDoc({ namespace: 'alice/mynotes', title: '新笔记', body: '# hi', slug: 'new-note', isPublic: false })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'POST')
  assert.equal(routeOf(call).path, '/repos/alice/mynotes/docs')
  assert.deepEqual(JSON.parse(call.init.body), { title: '新笔记', body: '# hi', format: 'markdown', slug: 'new-note', public: false })
  assert.equal(created.id, 200)
})

test('updateDoc sends only the fields it was given', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, DOC))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  await api.updateDoc({ namespace: 'alice/mynotes', id: 101, body: '只改正文' })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'PUT')
  assert.equal(routeOf(call).path, '/repos/alice/mynotes/docs/101')
  assert.deepEqual(JSON.parse(call.init.body), { body: '只改正文' }, '没给的 title 不能出现在请求体里')

  await assert.rejects(() => api.updateDoc({ namespace: 'alice/mynotes', id: 101 }), /至少要给/)
})

test('deleteDoc is a DELETE with no body', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(204, ''))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  assert.deepEqual(await api.deleteDoc({ namespace: 'alice/mynotes', id: 101 }), { ok: true, id: '101' })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'DELETE')
  assert.equal(call.init.body, undefined)
  assert.equal(routeOf(call).path, '/repos/alice/mynotes/docs/101')
})

test('the scheduler never overlaps and keeps the gap', async () => {
  const starts = []
  let active = 0
  let maxActive = 0
  const schedule = createSerialScheduler(40)
  await Promise.all([1, 2, 3].map((n) => schedule(async () => {
    starts.push(Date.now())
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => { setTimeout(resolve, 5) })
    active -= 1
    return n
  })))
  assert.equal(maxActive, 1, '请求必须串行')
  assert.equal(starts.length, 3)
  for (let index = 1; index < starts.length; index += 1) {
    assert.ok(starts[index] - starts[index - 1] >= 30, `第 ${index + 1} 次只隔了 ${starts[index] - starts[index - 1]}ms`)
  }
})

test('truncateBody announces truncation instead of silently shortening', () => {
  assert.deepEqual(truncateBody('abc', 10), { body: 'abc', truncated: false, totalChars: 3 })
  const cut = truncateBody('a'.repeat(50), 10)
  assert.equal(cut.body.length, 10)
  assert.equal(cut.truncated, true)
  assert.equal(cut.totalChars, 50)
})

test('snippetAround centres the hit, namespaceFromUrl reads the URL', () => {
  const text = '前面的话 '.repeat(20) + '关键内容' + ' 后面的话'.repeat(20)
  const snippet = snippetAround(text, '关键内容', 10)
  assert.match(snippet, /关键内容/)
  assert.ok(snippet.length < 40, `片段要短，实际 ${snippet.length}`)
  assert.equal(snippetAround('abc', 'zzz'), 'abc')

  assert.equal(namespaceFromUrl('https://www.yuque.com/alice/mynotes/hello'), 'alice/mynotes')
  assert.equal(namespaceFromUrl('not a url'), '')
  assert.equal(namespaceFromUrl(''), '')
})

test('searchServer: a parseable list is a server answer', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, {
    data: [{ id: 101, title: 'Hello 世界', url: 'https://www.yuque.com/alice/mynotes/hello', highlight: 'Hello 世界 的正文' }],
  }))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  const result = await api.searchServer({ q: 'Hello', limit: 20 })
  assert.equal(result.available, true)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].namespace, 'alice/mynotes', 'namespace 从 url 里读出来')
  assert.match(result.items[0].snippet, /Hello/)
  assert.equal(routeOf(fetchImpl.calls[0]).query.get('type'), 'doc')
})

test('searchServer: 404 and 403 mean "unavailable", not "an error the user can fix"', async () => {
  for (const status of [404, 403]) {
    const fetchImpl = fakeFetch(() => jsonResponse(status, { status, message: 'nope' }))
    const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
    const result = await api.searchServer({ q: 'x' })
    assert.equal(result.available, false)
    assert.match(result.reason, new RegExp(`http-${status}`))
  }
})

test('searchServer: 401 and 429 stay hard failures (never silently degrade)', async () => {
  for (const status of [401, 429]) {
    const fetchImpl = fakeFetch(() => jsonResponse(status, { status, message: 'x' }))
    const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
    await assert.rejects(() => api.searchServer({ q: 'x' }), (error) => {
      assert.ok(error instanceof YuqueError)
      assert.equal(error.status, status)
      return true
    })
  }
})

test('searchServer: an unusable payload is reported as unavailable with its reason', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { data: { hello: 'world' } }))
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })
  const result = await api.searchServer({ q: 'x' })
  assert.equal(result.available, false)
  assert.match(result.reason, /返回形状/)
})

test('searchLocal: a title hit skips the body read, a body hit does not', async () => {
  let bodyReads = 0
  const oneDoc = { data: [{ id: 101, slug: 'hello', title: 'Hello 世界', word_count: 1 }, { id: 102, slug: 'draft', title: '草稿' }] }
  const fetchImpl = fakeFetch((url) => {
    if (url.includes('/repos/')) {
      if (url.includes('/docs/')) {
        bodyReads += 1
        return url.includes('/docs/draft')
          ? jsonResponse(200, { data: { id: 102, slug: 'draft', title: '草稿', body: '这里有 关键词 藏在正文里' } })
          : jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'Hello 世界', body: '别的内容' } })
      }
      return jsonResponse(200, oneDoc)
    }
    return jsonResponse(200, USER)
  })
  const api = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl })

  // Only the matching document is in the list, so no body read may happen.
  const titleOnly = fakeFetch((url) => {
    if (url.includes('/repos/') && url.includes('/docs/')) {
      bodyReads += 1
      return jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'Hello 世界', body: 'x' } })
    }
    if (url.includes('/repos/')) return jsonResponse(200, { data: [oneDoc.data[0]] })
    return jsonResponse(200, USER)
  })
  const titleApi = createApi({ token: FAKE_TOKEN, requestIntervalMs: 0, fetchImpl: titleOnly })
  const titleResult = await titleApi.searchLocal({ q: 'hello', namespace: 'alice/mynotes', limit: 10 })
  assert.equal(titleResult.items.length, 1)
  assert.equal(bodyReads, 0, '标题命中就不该再读正文')

  const bodyResult = await api.searchLocal({ q: '关键词', namespace: 'alice/mynotes', limit: 10 })
  assert.equal(bodyResult.items.length, 1)
  assert.match(bodyResult.items[0].snippet, /关键词/)
  assert.ok(bodyReads >= 1)
  assert.ok(bodyReads <= MAX_LOCAL_BODY_DOCS + 4)
})
