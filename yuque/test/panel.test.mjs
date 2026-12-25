/**
 * The notes-tab service: bare values out, thrown errors with a `code`, and the
 * documented answer shapes (the client half reads these field names verbatim).
 *
 * It is **not** a settings page any more - the tab sits next to 「对话」/「Git」 -
 * but the contract is unchanged: same six methods, same parameters.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createPanelService } from '../src/panel-service.js'
import {
  FAKE_TOKEN, assertLossless, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse, makeHome,
  routeOf, seedToken, settingsFixture,
} from './helpers.mjs'

const USER = { data: { id: 7, login: 'alice', name: 'Alice', avatar_url: 'https://cdn/avatar.png' } }
const REPOS = { data: [{ id: 1, name: '我的笔记', namespace: 'alice/mynotes', description: '', docs_count: 2, public: 1 }] }
const DOCS = {
  data: [
    { id: 101, slug: 'hello', title: 'Hello 世界', word_count: 120, updated_at: '2026-10-02T08:00:00.000Z' },
    { id: 102, slug: 'draft', title: '草稿', word_count: 3, public: false },
  ],
}
const DOC = {
  data: { id: 101, slug: 'hello', title: 'Hello 世界', body: '# 标题\n\n正文', word_count: 120, updated_at: '2026-10-02T08:00:00.000Z' },
}

function router(routes) {
  return (url) => {
    const path = new URL(String(url)).pathname.replace('/api/v2', '')
    for (const [pattern, response] of routes) {
      if (pattern.test(path)) return typeof response === 'function' ? response(path) : response
    }
    return jsonResponse(404, { status: 404, message: `no route for ${path}` })
  }
}

async function setup({ settings = settingsFixture(), token = FAKE_TOKEN, handler } = {}) {
  const dshHome = await makeHome(settings)
  const credentials = fakeCredentials()
  if (token) await seedToken(credentials, token)
  const ctx = cordisLikeCtx({ credentials })
  const fetchImpl = fakeFetch(handler ?? router([
    [/^\/user$/, jsonResponse(200, USER)],
    [/^\/users\/alice\/repos$/, jsonResponse(200, REPOS)],
    [/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, DOC)],
    [/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, DOCS)],
  ]))
  const service = createPanelService({ ctx, dshHome, fetchImpl })
  return { service, fetchImpl, credentials, dshHome }
}

test('status: without a token it answers offline, with exactly the documented fields', async () => {
  const { service, fetchImpl } = await setup({ token: '' })
  const value = await service.status()
  assert.deepEqual(Object.keys(value).sort(), [
    'defaultNamespace', 'loggedIn', 'login', 'name', 'readOnly', 'repos', 'tokenConfigured',
  ])
  assert.equal(value.tokenConfigured, false)
  assert.equal(value.loggedIn, false)
  assert.deepEqual(value.repos, [])
  assert.equal(value.defaultNamespace, 'alice/mynotes')
  assert.equal(value.readOnly, true)
  assert.equal(fetchImpl.count(), 0, '没令牌就一个请求都不发')
  assertLossless(value)
})

test('status: with a working token it reports the account and the repo picker', async () => {
  const { service } = await setup()
  const value = await service.status()
  assert.equal(value.tokenConfigured, true)
  assert.equal(value.loggedIn, true)
  assert.equal(value.login, 'alice')
  assert.equal(value.name, 'Alice')
  assert.deepEqual(value.repos, [{ namespace: 'alice/mynotes', name: '我的笔记', docCount: 2 }])
  assert.equal(JSON.stringify(value).includes(FAKE_TOKEN), false, 'status 绝不能回显令牌')
  assertLossless(value)
})

test('status: a rejected token is "not logged in", not a crash', async () => {
  const { service } = await setup({
    handler: router([[/^\/user$/, jsonResponse(401, { status: 401, message: 'Unauthorized' })]]),
  })
  const value = await service.status()
  assert.equal(value.tokenConfigured, true)
  assert.equal(value.loggedIn, false)
  assert.deepEqual(value.repos, [])
})

test('listDocs: default namespace, items shape, and the local q filter', async () => {
  const { service } = await setup()
  const value = await service.listDocs({})
  assert.deepEqual(Object.keys(value).sort(), ['items', 'namespace', 'total'])
  assert.equal(value.namespace, 'alice/mynotes')
  assert.equal(value.items.length, 2)
  assert.deepEqual(Object.keys(value.items[0]).sort(), ['id', 'public', 'slug', 'title', 'updatedAt', 'wordCount'])
  assertLossless(value)

  const filtered = await service.listDocs({ namespace: 'alice/mynotes', q: 'draft' })
  assert.equal(filtered.items.length, 1)
  assert.equal(filtered.items[0].slug, 'draft')
})

test('listDocs: offset/limit reach the API as they were given', async () => {
  const { service, fetchImpl } = await setup()
  await service.listDocs({ namespace: 'alice/mynotes', limit: 5, offset: 10 })
  const call = fetchImpl.calls.find((item) => /\/docs$/.test(routeOf(item).path))
  assert.equal(routeOf(call).query.get('limit'), '5')
  assert.equal(routeOf(call).query.get('offset'), '10')
})

test('listDocs: no namespace anywhere is a coded refusal', async () => {
  const { service } = await setup({ settings: settingsFixture({ defaultNamespace: '' }) })
  await assert.rejects(() => service.listDocs({}), (error) => {
    assert.equal(error.code, 'invalid-namespace')
    return true
  })
})

test('getDoc: the whole body, untouched, marked as markdown', async () => {
  const { service } = await setup()
  const value = await service.getDoc({ namespace: 'alice/mynotes', id: 'hello' })
  assert.deepEqual(Object.keys(value).sort(), ['body', 'format', 'id', 'slug', 'title', 'updatedAt', 'wordCount'])
  assert.equal(value.format, 'markdown')
  assert.match(value.body, /正文/)
  assertLossless(value)
})

test('getDoc: an oversized document is refused instead of silently truncated', async () => {
  const huge = 'x'.repeat(400_001)
  const { service } = await setup({
    handler: router([[/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { ...DOC.data, body: huge } })]]),
  })
  await assert.rejects(() => service.getDoc({ namespace: 'alice/mynotes', id: 'hello' }), (error) => {
    assert.equal(error.code, 'doc-too-large')
    assert.match(error.message, /400001/)
    return true
  })
})

test('saveDoc: empty id creates, and says created: true', async () => {
  const { service, fetchImpl } = await setup({
    handler: router([[/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, { data: { id: 500, slug: 'new', title: '新笔记', updated_at: '2026-10-20T00:00:00.000Z' } })]]),
  })
  const value = await service.saveDoc({ namespace: 'alice/mynotes', id: '', title: '新笔记', body: '# hi' })
  assert.deepEqual(value, { id: 500, slug: 'new', title: '新笔记', updatedAt: '2026-10-20T00:00:00.000Z', created: true })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'POST')
  assert.equal(JSON.parse(call.init.body).format, 'markdown')
  assertLossless(value)
})

test('saveDoc: with an id it updates and says created: false', async () => {
  const { service, fetchImpl } = await setup({
    handler: router([[/^\/repos\/alice\/mynotes\/docs\/101$/, jsonResponse(200, DOC)]]),
  })
  const value = await service.saveDoc({ namespace: 'alice/mynotes', id: '101', title: 'Hello 世界', body: '新正文' })
  assert.equal(value.created, false)
  assert.equal(value.id, 101)
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'PUT')
  assert.deepEqual(JSON.parse(call.init.body), { title: 'Hello 世界', body: '新正文' })
})

test('saveDoc: creating without a title, or updating nothing, is refused', async () => {
  const { service, fetchImpl } = await setup()
  await assert.rejects(() => service.saveDoc({ namespace: 'alice/mynotes', id: '', title: '  ', body: 'x' }), (error) => {
    assert.equal(error.code, 'invalid-title')
    return true
  })
  await assert.rejects(() => service.saveDoc({ namespace: 'alice/mynotes', id: '101' }), (error) => {
    assert.equal(error.code, 'invalid-argument')
    return true
  })
  assert.equal(fetchImpl.count(), 0)
})

test('deleteDoc: confirm is mandatory and gates the request', async () => {
  const { service, fetchImpl } = await setup({ handler: () => jsonResponse(204, '') })
  await assert.rejects(() => service.deleteDoc({ namespace: 'alice/mynotes', id: '101' }), (error) => {
    assert.equal(error.code, 'confirm-required')
    return true
  })
  assert.equal(fetchImpl.count(), 0, '没确认就不该有请求')

  const value = await service.deleteDoc({ namespace: 'alice/mynotes', id: '101', confirm: true })
  assert.deepEqual(value, { ok: true, id: '101' })
  assert.equal(fetchImpl.calls[0].init.method, 'DELETE')
})

test('setToken: verified before it is stored, and the page gets the login', async () => {
  const { service, credentials } = await setup({ token: '' })
  const value = await service.setToken({ token: FAKE_TOKEN })
  assert.deepEqual(value, { ok: true, login: 'alice' })
  assert.deepEqual(credentials.records.get('yuque/token'), { kind: 'api-key', key: FAKE_TOKEN })
})

test('setToken: a 401 is refused and nothing is stored', async () => {
  const { service, credentials } = await setup({
    token: '', handler: router([[/^\/user$/, jsonResponse(401, { status: 401, message: 'Unauthorized' })]]),
  })
  await assert.rejects(() => service.setToken({ token: FAKE_TOKEN }), (error) => {
    assert.equal(error.code, 'invalid-token')
    assert.match(error.message, /设置 → 令牌/)
    assert.equal(error.message.includes(FAKE_TOKEN), false)
    return true
  })
  assert.equal(credentials.records.size, 0)
})

test('setToken: an empty token is refused without a request', async () => {
  const { service, fetchImpl } = await setup({ token: '' })
  await assert.rejects(() => service.setToken({ token: ' ' }), (error) => {
    assert.equal(error.code, 'token-failed')
    return true
  })
  assert.equal(fetchImpl.count(), 0)
})

test('setToken: a network failure still stores, but reports login: null', async () => {
  const { service, credentials } = await setup({
    token: '', handler: () => { throw new Error('getaddrinfo ENOTFOUND www.yuque.com') },
  })
  const value = await service.setToken({ token: FAKE_TOKEN })
  assert.deepEqual(value, { ok: true, login: null })
  assert.equal(credentials.records.get('yuque/token').key, FAKE_TOKEN)
})

test('panel methods reject with a stable code the gateway can forward', async () => {
  const { service } = await setup({
    handler: router([[/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(404, { status: 404, message: 'Not Found' })]]),
  })
  await assert.rejects(() => service.getDoc({ namespace: 'alice/mynotes', id: 'hello' }), (error) => {
    assert.equal(error.code, 'http-404', '真实失败要把 HTTP code 带出去')
    assert.match(error.message, /yuque_repos/)
    return true
  })
})
