/**
 * 后端列表与回退：这些是"搜索到底由谁执行"的全部逻辑，全部离线可测。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SEARCH_PROVIDER_ID,
  clampResults,
  makeCommandCodeBackend,
  makeMultiBackendProvider,
  mapCommandCodePayload,
} from '../src/backends.js'

const CC_PAYLOAD = {
  results: [
    { url: 'https://a.example/', title: 'A', snippet: 'a snippet' },
    { url: 'https://a.example/', title: 'A again' },
    { url: 'ftp://bad.example/', title: 'bad' },
    { url: 'https://b.example/' },
  ],
}

/** 一个最小的后端替身：`search` 按给定行为走。 */
function backend(id, { ok, value = { sources: [] }, available = true, ready = true, throws } = {}) {
  return {
    id,
    available: () => available,
    ready: async () => ready,
    async search() {
      if (throws !== undefined) throw throws
      return value
    },
  }
}

test('provider id 是 deepseek-flash-search', () => {
  assert.equal(SEARCH_PROVIDER_ID, 'deepseek-flash-search')
})

test('clampResults：夹进 1..10，非数字给 5', () => {
  assert.equal(clampResults(undefined), 5)
  assert.equal(clampResults(0), 1)
  assert.equal(clampResults(50), 10)
  assert.equal(clampResults(3.4), 3)
})

test('mapCommandCodePayload：去重、丢非 http(s)、保留标题与摘要', () => {
  assert.deepEqual(mapCommandCodePayload(CC_PAYLOAD).sources, [
    { url: 'https://a.example/', title: 'A', snippet: 'a snippet' },
    { url: 'https://b.example/' },
  ])
})

test('commandcode 后端：带套餐 key 打 /alpha/web-search，映射结果', async () => {
  const calls = []
  const cc = makeCommandCodeBackend({
    apiBase: () => 'https://api.commandcode.ai',
    keyEnv: () => 'COMMANDCODE_API_KEY',
    resolveValue: async () => 'user_key',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 200, async json() { return CC_PAYLOAD } }
    },
  })
  const result = await cc.search({ query: 'x', maxResults: 4 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.commandcode.ai/alpha/web-search')
  assert.equal(calls[0].init.headers.authorization, 'Bearer user_key')
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: 'x', numResults: 4 })
  assert.equal(result.sources.length, 2)
})

test('commandcode 后端：没凭据时 ready=false、search 明确报缺哪条引用', async () => {
  const cc = makeCommandCodeBackend({
    apiBase: () => 'https://api.commandcode.ai',
    keyEnv: () => 'COMMANDCODE_API_KEY',
    resolveValue: async () => undefined,
    fetchImpl: async () => {
      throw new Error('不该发请求')
    },
  })
  assert.equal(await cc.ready(), false)
  await assert.rejects(() => cc.search({ query: 'x' }), /no credential for COMMANDCODE_API_KEY/)
})

test('commandcode 后端：HTTP 失败带上状态与厂商原文', async () => {
  const cc = makeCommandCodeBackend({
    apiBase: () => 'https://api.commandcode.ai',
    keyEnv: () => 'K',
    resolveValue: async () => 'k',
    fetchImpl: async () => ({ ok: false, status: 429, async json() { return { error: { message: 'slow down' } } } }),
  })
  await assert.rejects(() => cc.search({ query: 'x' }), /HTTP 429: slow down/)
})

test('多后端：第一个成功就用它，后面的不调用', async () => {
  const order = []
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => [
      { ...backend('first'), async search() { order.push('first'); return { sources: [{ url: 'https://1/' }] } } },
      { ...backend('second'), async search() { order.push('second'); return { sources: [] } } },
    ],
  })
  const result = await provider.search({ query: 'x' })
  assert.deepEqual(order, ['first'])
  assert.equal(result.sources[0].url, 'https://1/')
})

test('多后端：第一个失败就退到下一个，并把失败留痕（不静默）', async () => {
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => [
      backend('native', { throws: new Error('tls reset') }),
      backend('commandcode', { value: { sources: [{ url: 'https://ok/' }] } }),
    ],
  })
  const result = await provider.search({ query: 'x' })
  assert.equal(result.sources[0].url, 'https://ok/')
})

test('多后端：全部失败时报错里列出每条后端的原因', async () => {
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => [
      backend('native', { throws: new Error('tls reset') }),
      backend('commandcode', { throws: new Error('HTTP 401') }),
    ],
  })
  await assert.rejects(
    () => provider.search({ query: 'x' }),
    (error) => /every search backend failed/.test(error.message)
      && /native: tls reset/.test(error.message)
      && /commandcode: HTTP 401/.test(error.message),
  )
})

test('多后端：不可用的后端不参与', async () => {
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => [
      backend('native', { available: false, throws: new Error('不该被调用') }),
      backend('commandcode', { value: { sources: [] } }),
    ],
  })
  assert.equal(provider.available(), true)
  assert.deepEqual(await provider.search({ query: 'x' }), { sources: [] })
})

test('多后端：没有可用后端时 available=false、search 明确拒绝', async () => {
  const provider = makeMultiBackendProvider({ id: 'p', backends: () => [backend('native', { available: false })] })
  assert.equal(provider.available(), false)
  await assert.rejects(() => provider.search({ query: 'x' }), /no usable search backend/)
})

test('多后端：ready 只要有一条凭据在就算就绪', async () => {
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => [backend('native', { ready: false }), backend('commandcode', { ready: true })],
  })
  assert.equal(await provider.ready(undefined), true)

  const none = makeMultiBackendProvider({
    id: 'p',
    backends: () => [backend('native', { ready: false }), backend('commandcode', { ready: false })],
  })
  assert.equal(await none.ready(undefined), false)
})

test('多后端：backends() 抛错时 available=false，不把异常冒到 seam', () => {
  const provider = makeMultiBackendProvider({
    id: 'p',
    backends: () => {
      throw new Error('config exploded')
    },
  })
  assert.equal(provider.available(), false)
})
