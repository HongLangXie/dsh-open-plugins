/**
 * The read-facing tools, exercised through the same registration path the host
 * uses (`registerTools`), with `fetch` injected and a throwaway DSH_HOME.
 *
 * Two things this file is really about:
 *   - the token never comes back out (not in output, not in errors, not on disk);
 *   - every tool result survives a JSON round trip (the host's "lossless JSON").
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { ALL_TOOL_NAMES, registerTools } from '../src/tools.js'
import { settingsFile } from '../src/settings.js'
import {
  FAKE_TOKEN, assertLossless, callTool, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse,
  makeHome, seedToken, settingsFixture, toolRegistry,
} from './helpers.mjs'

const USER = { data: { id: 7, login: 'alice', name: 'Alice', avatar_url: 'https://cdn/avatar.png' } }
const REPOS = {
  data: [
    { id: 1, name: '我的笔记', namespace: 'alice/mynotes', description: '个人笔记', docs_count: 2, public: 1 },
    { id: 2, name: '工作', namespace: 'alice/work', description: '公司的事', docs_count: 9, public: false },
  ],
}
const DOCS = {
  data: [
    { id: 101, slug: 'hello', title: 'Hello 世界', word_count: 120, updated_at: '2026-10-02T08:00:00.000Z' },
    { id: 102, slug: 'draft', title: '草稿', word_count: 3 },
  ],
}

async function setup({ settings = settingsFixture(), handler, token = FAKE_TOKEN } = {}) {
  const dshHome = await makeHome(settings)
  const credentials = fakeCredentials()
  if (token) await seedToken(credentials, token)
  const registry = toolRegistry()
  const ctx = cordisLikeCtx({ tools: registry.service, credentials })
  const fetchImpl = fakeFetch(handler ?? (() => jsonResponse(404, { status: 404, message: 'unrouted' })))
  const dispose = registerTools(ctx, { fetchImpl, dshHome })
  return { dshHome, credentials, registry, ctx, fetchImpl, dispose }
}

/** A router for the fake fetch: first matching pattern wins. */
function router(routes) {
  return (url) => {
    const path = new URL(String(url)).pathname.replace('/api/v2', '')
    for (const [pattern, response] of routes) {
      if (pattern.test(path)) return typeof response === 'function' ? response(path) : response
    }
    return jsonResponse(404, { status: 404, message: `no route for ${path}` })
  }
}

test('all twelve tools register, and the disposer removes them', async () => {
  const { registry, dispose } = await setup()
  assert.equal(registry.tools.size, 12)
  assert.equal(ALL_TOOL_NAMES.length, 12)
  for (const name of ALL_TOOL_NAMES) {
    assert.ok(registry.tools.has(name), `缺工具 ${name}`)
  }
  dispose()
  assert.equal(registry.tools.size, 0, '禁用插件必须等于重启：注册项要能撤回')
})

test('every output.schema is free of type arrays (the host refuses them)', async () => {
  const { registry } = await setup()
  for (const [name, definition] of registry.tools) {
    const seen = JSON.stringify(definition.output.schema)
    assert.equal(seen.includes('"type":['), false, `${name} 的 output.schema 里有 type 数组`)
    assert.equal(seen.includes('"type": ['), false, `${name} 的 output.schema 里有 type 数组`)
  }
})

test('yuque_token_set: verify first, then store - and never on disk', async () => {
  const { registry, credentials, fetchImpl, dshHome } = await setup({
    settings: settingsFixture(), token: '', handler: router([[/^\/user$/, jsonResponse(200, USER)]]),
  })
  const value = await callTool(registry, 'yuque_token_set', { token: FAKE_TOKEN, confirm: true })
  assert.deepEqual(value, { ok: true, configured: true, verified: true, login: 'alice', name: 'Alice', note: null })
  assertLossless(value)
  assert.deepEqual(credentials.records.get('yuque/token'), { kind: 'api-key', key: FAKE_TOKEN })
  assert.equal(fetchImpl.calls[0].init.headers['X-Auth-Token'], FAKE_TOKEN)

  const onDisk = await readFile(settingsFile(dshHome), 'utf8').catch(() => '')
  assert.equal(onDisk.includes(FAKE_TOKEN), false, '令牌绝不能落进设置文件')
})

test('yuque_token_set: no confirm → refused before any request', async () => {
  const { registry, credentials, fetchImpl } = await setup({ token: '' })
  await assert.rejects(() => callTool(registry, 'yuque_token_set', { token: FAKE_TOKEN }), /confirm: true/)
  assert.equal(fetchImpl.count(), 0)
  assert.equal(credentials.records.size, 0)
})

test('yuque_token_set: empty token is a refusal, not a clear', async () => {
  const { registry, credentials, fetchImpl } = await setup({ token: '' })
  await assert.rejects(() => callTool(registry, 'yuque_token_set', { token: '  ', confirm: true }), /不能为空/)
  assert.equal(fetchImpl.count(), 0, '空令牌不该发出请求')
  assert.equal(credentials.records.size, 0)
})

test('yuque_token_set: a 401 keeps the old token instead of replacing it', async () => {
  const { registry, credentials, fetchImpl } = await setup({
    token: 'old_token_0123456789', handler: router([[/^\/user$/, jsonResponse(401, { status: 401, message: 'Unauthorized' })]]),
  })
  await assert.rejects(
    () => callTool(registry, 'yuque_token_set', { token: FAKE_TOKEN, confirm: true }),
    (error) => {
      assert.match(error.message, /HTTP 401/)
      assert.match(error.message, /设置 → 令牌/)
      assert.equal(error.message.includes(FAKE_TOKEN), false, '错误里不能有令牌原文')
      return true
    },
  )
  assert.equal(fetchImpl.count(), 1)
  assert.deepEqual(credentials.records.get('yuque/token'), { kind: 'api-key', key: 'old_token_0123456789' })
})

test('yuque_token_status: unconfigured is answered without a request', async () => {
  const { registry, fetchImpl } = await setup({ token: '' })
  const value = await callTool(registry, 'yuque_token_status', {})
  assert.equal(value.configured, false)
  assert.equal(value.checked, false)
  assert.match(value.message, /设置 → 令牌/)
  assert.equal(fetchImpl.count(), 0)
  assertLossless(value)
})

test('yuque_token_status: reports the account, and never the token', async () => {
  const { registry } = await setup({ handler: router([[/^\/user$/, jsonResponse(200, USER)]]) })
  const value = await callTool(registry, 'yuque_token_status', {})
  assert.deepEqual(value, { configured: true, checked: true, login: 'alice', name: 'Alice', message: null })
  assert.equal(JSON.stringify(value).includes(FAKE_TOKEN), false)
  assertLossless(value)
})

test('yuque_token_status: an invalid token is reported, not thrown', async () => {
  const { registry } = await setup({ handler: router([[/^\/user$/, jsonResponse(401, { status: 401, message: 'Unauthorized' })]]) })
  const value = await callTool(registry, 'yuque_token_status', {})
  assert.equal(value.configured, true)
  assert.equal(value.checked, false)
  assert.match(value.message, /401/)
  assert.equal(JSON.stringify(value).includes(FAKE_TOKEN), false)
  assertLossless(value)
})

test('yuque_whoami: fields land as documented', async () => {
  const { registry } = await setup({ handler: router([[/^\/user$/, jsonResponse(200, USER)]]) })
  const value = await callTool(registry, 'yuque_whoami', {})
  assert.deepEqual(value, { id: 7, login: 'alice', name: 'Alice', avatarUrl: 'https://cdn/avatar.png' })
  assertLossless(value)
})

test('every read tool refuses before the network when there is no token', async () => {
  const { registry, fetchImpl } = await setup({ token: '' })
  for (const [name, args] of [
    ['yuque_whoami', {}],
    ['yuque_repos', {}],
    ['yuque_docs', { namespace: 'alice/mynotes' }],
    ['yuque_doc_get', { namespace: 'alice/mynotes', slug: 'hello' }],
    ['yuque_search', { q: 'hi' }],
  ]) {
    await assert.rejects(() => callTool(registry, name, args), (error) => {
      assert.match(error.message, /还没保存语雀令牌/, `${name} 应该先检查令牌`)
      return true
    })
  }
  assert.equal(fetchImpl.count(), 0, '没有令牌时一个请求都不该发出')
})

test('yuque_repos: lists namespaces, and q filters locally', async () => {
  const { registry, fetchImpl } = await setup({
    handler: router([[/^\/user$/, jsonResponse(200, USER)], [/^\/users\/alice\/repos$/, jsonResponse(200, REPOS)]]),
  })
  const all = await callTool(registry, 'yuque_repos', {})
  assert.equal(all.login, 'alice')
  assert.equal(all.repos.length, 2)
  assert.equal(all.repos[0].namespace, 'alice/mynotes')
  assert.equal(all.repos[0].docCount, 2)
  assert.equal(all.repos[1].public, false)
  assertLossless(all)

  const filtered = await callTool(registry, 'yuque_repos', { q: '工作' })
  assert.equal(filtered.repos.length, 1)
  assert.equal(filtered.total, 1)
  assert.ok(fetchImpl.count() <= 4, `过滤要本地做，不该多打请求（实际 ${fetchImpl.count()}）`)
})

test('yuque_docs: pagination params, q filter, hasMore', async () => {
  const { registry, fetchImpl } = await setup({
    handler: router([[/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, DOCS)]]),
  })
  const value = await callTool(registry, 'yuque_docs', { namespace: 'alice/mynotes', limit: 10 })
  assert.equal(value.namespace, 'alice/mynotes')
  assert.equal(value.items.length, 2)
  assert.equal(value.hasMore, false)
  assert.equal(value.items[0].slug, 'hello')
  assertLossless(value)

  const filtered = await callTool(registry, 'yuque_docs', { namespace: 'alice/mynotes', q: 'hello' })
  assert.equal(filtered.items.length, 1)
  assert.equal(fetchImpl.count() <= 3, true)
})

test('yuque_docs: a missing namespace is refused with the namespace shape', async () => {
  const { registry, fetchImpl } = await setup()
  await assert.rejects(() => callTool(registry, 'yuque_docs', {}), /login\/repo-name/)
  assert.equal(fetchImpl.count(), 0)
})

test('yuque_doc_get: body comes back as markdown and truncation is announced', async () => {
  const body = '# 标题\n' + '正文'.repeat(100)
  const { registry } = await setup({
    settings: settingsFixture({ maxReadChars: 20_000 }),
    handler: router([[/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'H', body, word_count: 3 } })]]),
  })
  const full = await callTool(registry, 'yuque_doc_get', { namespace: 'alice/mynotes', slug: 'hello' })
  assert.equal(full.format, 'markdown')
  assert.equal(full.truncated, false)
  assert.equal(full.totalChars, body.length)

  const cut = await callTool(registry, 'yuque_doc_get', { namespace: 'alice/mynotes', slug: 'hello', maxChars: 8 })
  assert.equal(cut.body.length, 8)
  assert.equal(cut.truncated, true)
  assert.equal(cut.totalChars, body.length)
  assertLossless(cut)
})

test('yuque_doc_get: default maxChars comes from settings', async () => {
  const body = 'x'.repeat(1500)
  const { registry } = await setup({
    settings: settingsFixture({ maxReadChars: 1000 }),
    handler: router([[/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'H', body } })]]),
  })
  const value = await callTool(registry, 'yuque_doc_get', { namespace: 'alice/mynotes', slug: 'hello' })
  assert.equal(value.body.length, 1000)
  assert.equal(value.truncated, true)
  assert.equal(value.totalChars, 1500)
})

test('yuque_search: server mode when the endpoint answers', async () => {
  const { registry } = await setup({
    handler: router([[/^\/search$/, jsonResponse(200, {
      data: [{ id: 101, title: 'Hello 世界', url: 'https://www.yuque.com/alice/mynotes/hello', highlight: 'Hello 世界' }],
    })]],),
  })
  const value = await callTool(registry, 'yuque_search', { q: 'Hello' })
  assert.equal(value.mode, 'server')
  assert.equal(value.items.length, 1)
  assert.equal(value.items[0].namespace, 'alice/mynotes')
  assert.equal(value.scannedRepos, null)
  assertLossless(value)
})

test('yuque_search: 404 degrades to local filtering, and says so', async () => {
  const { registry, fetchImpl } = await setup({
    handler: router([
      [/^\/search$/, jsonResponse(404, { status: 404, message: 'Not Found' })],
      [/^\/repos\/alice\/mynotes\/docs\/draft$/, jsonResponse(200, { data: { id: 102, slug: 'draft', title: '草稿', body: '正文里有 关键词' } })],
      [/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'Hello 世界', body: '别的内容' } })],
      [/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, DOCS)],
    ]),
  })
  const value = await callTool(registry, 'yuque_search', { q: '关键词' })
  assert.equal(value.mode, 'local')
  assert.equal(value.returned, 1)
  assert.equal(value.items[0].slug, 'draft')
  assert.match(value.items[0].snippet, /关键词/)
  assert.match(value.note, /服务端搜索不可用/)
  assert.match(value.note, /http-404/)
  assert.equal(value.scannedRepos, 1)
  assert.equal(value.scannedDocs, 2)
  assertLossless(value)
  assert.ok(fetchImpl.count() >= 3)
})

test('yuque_search: 403 also degrades (permission, not a dead token)', async () => {
  const { registry } = await setup({
    handler: router([
      [/^\/search$/, jsonResponse(403, { status: 403, message: 'Forbidden' })],
      [/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'Hello 世界', body: 'x' } })],
      [/^\/repos\/alice\/mynotes\/docs\/draft$/, jsonResponse(200, { data: { id: 102, slug: 'draft', title: '草稿', body: 'y' } })],
      [/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, DOCS)],
    ]),
  })
  const value = await callTool(registry, 'yuque_search', { q: '草稿' })
  assert.equal(value.mode, 'local')
  assert.equal(value.items.length, 1)
  assert.match(value.note, /http-403/)
})

test('yuque_search: an invalid token stays a failure, never a silent local scan', async () => {
  const { registry, fetchImpl } = await setup({
    handler: router([[/^\/search$/, jsonResponse(401, { status: 401, message: 'Unauthorized' })]]),
  })
  await assert.rejects(() => callTool(registry, 'yuque_search', { q: 'x' }), (error) => {
    assert.match(error.message, /令牌无效/)
    return true
  })
  assert.equal(fetchImpl.count(), 1, '401 之后不该继续扫知识库')
})

test('yuque_configure: saves non-secret settings and reports the token as a boolean', async () => {
  const { registry, dshHome } = await setup({ settings: settingsFixture({ readOnly: false }) })
  const value = await callTool(registry, 'yuque_configure', {
    defaultNamespace: 'alice/work', timeoutMs: 5000, requestIntervalMs: 400, maxReadChars: 1234,
  })
  assert.equal(value.defaultNamespace, 'alice/work')
  assert.equal(value.timeoutMs, 5000)
  assert.equal(value.requestIntervalMs, 400)
  assert.equal(value.maxReadChars, 1234)
  assert.equal(value.tokenConfigured, true)
  assert.equal(value.apiBase, 'https://www.yuque.com/api/v2')
  assert.equal(JSON.stringify(value).includes(FAKE_TOKEN), false)
  assertLossless(value)

  const saved = JSON.parse(await readFile(settingsFile(dshHome), 'utf8'))
  assert.equal(saved.defaultNamespace, 'alice/work')
  assert.equal(saved.token, undefined)
})

test('yuque_configure: turning readOnly off needs confirm, on does not', async () => {
  const { registry } = await setup()
  await assert.rejects(() => callTool(registry, 'yuque_configure', { readOnly: false }), /confirm: true/)
  const opened = await callTool(registry, 'yuque_configure', { readOnly: false, confirm: true })
  assert.equal(opened.readOnly, false)
  const closed = await callTool(registry, 'yuque_configure', { readOnly: true })
  assert.equal(closed.readOnly, true)
})

test('read tools return lossless JSON across the board', async () => {
  const { registry } = await setup({
    handler: router([
      [/^\/user$/, jsonResponse(200, USER)],
      [/^\/users\/alice\/repos$/, jsonResponse(200, REPOS)],
      [/^\/repos\/alice\/mynotes\/docs\/hello$/, jsonResponse(200, { data: { id: 101, slug: 'hello', title: 'H', body: 'b' } })],
      [/^\/repos\/alice\/mynotes\/docs$/, jsonResponse(200, DOCS)],
      [/^\/search$/, jsonResponse(200, { data: [] })],
    ]),
  })
  const calls = [
    ['yuque_whoami', {}],
    ['yuque_repos', {}],
    ['yuque_docs', { namespace: 'alice/mynotes' }],
    ['yuque_doc_get', { namespace: 'alice/mynotes', slug: 'hello' }],
    ['yuque_search', { q: 'x' }],
  ]
  for (const [name, args] of calls) {
    const value = await callTool(registry, name, args)
    assertLossless(value, name)
  }
})
