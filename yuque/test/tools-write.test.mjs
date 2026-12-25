/**
 * The three write tools and their two gates.
 *
 * The point of the counting fake fetch: a refused write must have sent **zero**
 * requests. "It threw an error eventually" is not the same guarantee.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerTools } from '../src/tools.js'
import {
  FAKE_TOKEN, assertLossless, callTool, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse,
  makeHome, routeOf, seedToken, settingsFixture, toolRegistry,
} from './helpers.mjs'

async function setup({ readOnly = false, handler } = {}) {
  const dshHome = await makeHome(settingsFixture({ readOnly }))
  const credentials = fakeCredentials()
  await seedToken(credentials, FAKE_TOKEN)
  const registry = toolRegistry()
  const ctx = cordisLikeCtx({ tools: registry.service, credentials })
  const fetchImpl = fakeFetch(handler ?? (() => jsonResponse(200, { data: { id: 200, slug: 'n', title: 'T' } })))
  registerTools(ctx, { fetchImpl, dshHome })
  return { registry, fetchImpl, dshHome, credentials }
}

test('gate 1: readOnly blocks every write before the network', async () => {
  const { registry, fetchImpl } = await setup({ readOnly: true })
  const calls = [
    ['yuque_doc_create', { namespace: 'alice/mynotes', title: 'T', body: 'b', confirm: true }],
    ['yuque_doc_update', { namespace: 'alice/mynotes', id: 101, body: 'b', confirm: true }],
    ['yuque_doc_delete', { namespace: 'alice/mynotes', id: 101, confirm: true }],
  ]
  for (const [name, args] of calls) {
    await assert.rejects(() => callTool(registry, name, args), (error) => {
      assert.match(error.message, /只读模式/)
      assert.match(error.message, /readOnly: false/)
      return true
    }, `${name} 必须在只读模式下拒绝`)
  }
  assert.equal(fetchImpl.count(), 0, '被拒绝的写操作一个请求都不该发出')
})

test('gate 2: a missing confirm blocks every write before the network', async () => {
  const { registry, fetchImpl } = await setup({ readOnly: false })
  const calls = [
    ['yuque_doc_create', { namespace: 'alice/mynotes', title: 'T', body: 'b' }],
    ['yuque_doc_update', { namespace: 'alice/mynotes', id: 101, body: 'b' }],
    ['yuque_doc_delete', { namespace: 'alice/mynotes', id: 101 }],
  ]
  for (const [name, args] of calls) {
    await assert.rejects(() => callTool(registry, name, args), /confirm: true/, `${name} 缺 confirm 必须拒绝`)
  }
  assert.equal(fetchImpl.count(), 0)
})

test('yuque_doc_create: POST with format markdown and an encoded namespace', async () => {
  const { registry, fetchImpl } = await setup({
    handler: () => jsonResponse(200, { data: { id: 300, slug: 'new-note', title: '周报', updated_at: '2026-10-20T00:00:00.000Z' } }),
  })
  const value = await callTool(registry, 'yuque_doc_create', {
    namespace: '中文/我的 笔记', title: '周报', body: '# 本周', slug: 'new-note', public: false, confirm: true,
  })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'POST')
  assert.equal(routeOf(call).path, '/repos/%E4%B8%AD%E6%96%87/%E6%88%91%E7%9A%84%20%E7%AC%94%E8%AE%B0/docs')
  assert.deepEqual(JSON.parse(call.init.body), {
    title: '周报', body: '# 本周', format: 'markdown', slug: 'new-note', public: false,
  })
  assert.equal(value.ok, true)
  assert.equal(value.id, 300)
  assert.equal(value.slug, 'new-note')
  assert.equal(value.readOnly, false)
  assert.match(value.url, /yuque\.com/)
  assertLossless(value)
})

test('yuque_doc_create: an empty title is refused (Yuque has none)', async () => {
  const { registry, fetchImpl } = await setup({})
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_create', { namespace: 'alice/mynotes', title: '   ', body: 'b', confirm: true }),
    /title 不能为空/,
  )
  assert.equal(fetchImpl.count(), 0)
})

test('yuque_doc_create: body may be empty, and no slug/public is invented', async () => {
  const { registry, fetchImpl } = await setup({ handler: () => jsonResponse(200, { data: { id: 301, slug: 's', title: '空' } }) })
  await callTool(registry, 'yuque_doc_create', { namespace: 'alice/mynotes', title: '空', body: '', confirm: true })
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { title: '空', body: '', format: 'markdown' })
})

test('yuque_doc_update: PUT sends only what changed', async () => {
  const { registry, fetchImpl } = await setup({
    handler: () => jsonResponse(200, { data: { id: 101, slug: 'hello', title: '新标题', updated_at: '2026-10-21T00:00:00.000Z' } }),
  })
  const value = await callTool(registry, 'yuque_doc_update', {
    namespace: 'alice/mynotes', id: 101, title: '新标题', confirm: true,
  })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'PUT')
  assert.equal(routeOf(call).path, '/repos/alice/mynotes/docs/101')
  assert.deepEqual(JSON.parse(call.init.body), { title: '新标题' })
  assert.deepEqual(value.changed, ['title'])
  assert.equal(value.title, '新标题')
  assert.equal(value.updatedAt, '2026-10-21T00:00:00.000Z')
  assertLossless(value)
})

test('yuque_doc_update: body + slug together, and nothing else', async () => {
  const { registry, fetchImpl } = await setup({ handler: () => jsonResponse(200, { data: { id: 101, slug: 'renamed', title: 'H' } }) })
  await callTool(registry, 'yuque_doc_update', {
    namespace: 'alice/mynotes', id: 'hello', body: '新正文', slug: 'renamed', confirm: true,
  })
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { body: '新正文', slug: 'renamed' })
  assert.equal(routeOf(fetchImpl.calls[0]).path, '/repos/alice/mynotes/docs/hello', 'slug 定位也可用')
})

test('yuque_doc_update: no fields means no request', async () => {
  const { registry, fetchImpl } = await setup({})
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_update', { namespace: 'alice/mynotes', id: 101, confirm: true }),
    /至少要给一个|至少要给/,
  )
  assert.equal(fetchImpl.count(), 0)
})

test('yuque_doc_update: an empty title is refused rather than blanking it', async () => {
  const { registry, fetchImpl } = await setup({})
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_update', { namespace: 'alice/mynotes', id: 101, title: '  ', confirm: true }),
    /不能是空字符串/,
  )
  assert.equal(fetchImpl.count(), 0)
})

test('yuque_doc_delete: DELETE one document, no body', async () => {
  const { registry, fetchImpl } = await setup({ handler: () => jsonResponse(204, '') })
  const value = await callTool(registry, 'yuque_doc_delete', { namespace: 'alice/mynotes', id: 101, confirm: true })
  const call = fetchImpl.calls[0]
  assert.equal(call.init.method, 'DELETE')
  assert.equal(call.init.body, undefined)
  assert.deepEqual(value, { ok: true, namespace: 'alice/mynotes', id: '101', readOnly: false })
  assertLossless(value)
})

test('writes refuse an empty or malformed namespace', async () => {
  const { registry, fetchImpl } = await setup({})
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_create', { namespace: '', title: 'T', body: 'b', confirm: true }),
    /namespace 不能为空/,
  )
  assert.equal(fetchImpl.count(), 0)
})

test('a write survives the network failing: the error is actionable, not empty', async () => {
  const { registry } = await setup({
    handler: () => jsonResponse(403, { status: 403, message: 'Forbidden' }),
  })
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_create', { namespace: 'alice/mynotes', title: 'T', body: 'b', confirm: true }),
    (error) => {
      assert.match(error.message, /HTTP 403/)
      assert.match(error.message, /权限|成员/)
      return true
    },
  )
})

test('create without a token is refused before the network', async () => {
  const dshHome = await makeHome(settingsFixture({ readOnly: false }))
  const registry = toolRegistry()
  const ctx = cordisLikeCtx({ tools: registry.service, credentials: fakeCredentials() })
  const fetchImpl = fakeFetch(() => jsonResponse(200, {}))
  registerTools(ctx, { fetchImpl, dshHome })
  await assert.rejects(
    () => callTool(registry, 'yuque_doc_create', { namespace: 'alice/mynotes', title: 'T', body: 'b', confirm: true }),
    /还没保存语雀令牌/,
  )
  assert.equal(fetchImpl.count(), 0)
})
