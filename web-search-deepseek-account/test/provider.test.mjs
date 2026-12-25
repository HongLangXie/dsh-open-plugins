import test from 'node:test'
import assert from 'node:assert/strict'

import {
  PROVIDER_ID,
  buildRequestBody,
  makeProvider,
  messagesEndpoint,
  parseSearchResponse,
  resolveOptions,
} from '../src/provider.js'

const PAYLOAD = {
  model: 'deepseek-flash',
  stop_reason: 'end_turn',
  content: [
    { type: 'text', text: 'I will search.' },
    { type: 'server_tool_use', id: 'toolu_1', name: 'web_search', input: { query: 'x' } },
    {
      type: 'web_search_tool_result',
      content: [
        { type: 'web_search_result', url: 'https://a.example/', title: 'A', snippet: 'a snippet', page_age: '2 days ago' },
        { type: 'web_search_result', url: 'https://a.example/', title: 'A again' },
        { type: 'web_search_result', url: 'ftp://nope.example/', title: 'bad' },
        { type: 'web_search_result', url: 'https://b.example/' },
      ],
    },
    { type: 'text', text: 'done' },
  ],
}

test('resolveOptions 全部走默认值', () => {
  const options = resolveOptions(undefined)
  assert.equal(options.baseURL, 'https://api.deepseek.com/anthropic/v1')
  assert.equal(options.model, 'deepseek-flash')
  assert.equal(options.apiKeyEnv, 'DEEPSEEK_API_KEY')
  assert.equal(options.maxUses, 5)
  assert.equal(options.maxTokens, 4096)
  assert.equal(options.apiKey, '')
})

test('resolveOptions 只覆盖给了的字段，非法数字回落默认', () => {
  const options = resolveOptions({ model: 'deepseek-v4-pro', maxUses: 0, timeoutMs: 'slow' })
  assert.equal(options.model, 'deepseek-v4-pro')
  assert.equal(options.maxUses, 5, '非正数回落默认')
  assert.equal(options.timeoutMs, 30_000, '非数字回落默认')
  assert.equal(options.baseURL, 'https://api.deepseek.com/anthropic/v1')
})

test('messagesEndpoint 不在 baseURL 上留下双斜杠', () => {
  assert.equal(messagesEndpoint('https://api.deepseek.com/anthropic/v1/'), 'https://api.deepseek.com/anthropic/v1/messages')
})

test('buildRequestBody：一条用户消息 + 原生 web_search 工具 + 关闭思考', () => {
  const options = resolveOptions({ maxUses: 3, maxTokens: 512 })
  const body = buildRequestBody(options, 'electron latest')
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.max_tokens, 512)
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.deepEqual(body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }])
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.match(body.messages[0].content, /electron latest/)
})

test('parseSearchResponse：只认结构化结果块，按 URL 去重、丢掉非 http(s)', () => {
  const result = parseSearchResponse(PAYLOAD)
  assert.deepEqual(result.sources, [
    { url: 'https://a.example/', title: 'A', snippet: 'a snippet', publishedAt: '2 days ago' },
    { url: 'https://b.example/' },
  ])
})

test('parseSearchResponse：搜索块报错就抛，不当成"没找到"', () => {
  assert.throws(
    () => parseSearchResponse({ content: [{ type: 'web_search_tool_result', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }] }),
    (error) => error.code === 'WEB_PROVIDER_ERROR' && /max_uses_exceeded/.test(error.message),
  )
})

test('parseSearchResponse：响应里根本没有搜索块就抛', () => {
  assert.throws(
    () => parseSearchResponse({ content: [{ type: 'text', text: 'I cannot search' }] }),
    (error) => error.code === 'WEB_PROVIDER_ERROR' && /no web_search_tool_result/.test(error.message),
  )
})

function jsearchable() {
  return {
    ok: true,
    status: 200,
    async json() {
      return PAYLOAD
    },
  }
}

test('search：账号令牌走 x-dsh-auth-token，并带回 sources', async () => {
  const calls = []
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async (url) => (url.startsWith('https://api.deepseek.com/') ? 'tok-account' : undefined) },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsearchable()
    },
  })
  const result = await provider.search({ query: 'electron latest', maxResults: 5 })
  assert.equal(result.sources.length, 2)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(calls[0].init.headers['x-dsh-auth-token'], 'tok-account')
  assert.equal(calls[0].init.headers['x-api-key'], undefined)
  assert.equal(calls[0].init.redirect, 'manual')
})

test('search：账号给不出令牌时回落到环境里的 API key', async () => {
  const calls = []
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => undefined },
    env: { DEEPSEEK_API_KEY: 'key-from-env' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsearchable()
    },
  })
  await provider.search({ query: 'x' })
  assert.equal(calls[0].init.headers['x-api-key'], 'key-from-env')
  assert.equal(calls[0].init.headers.authorization, 'Bearer key-from-env')
  assert.equal(calls[0].init.headers['x-dsh-auth-token'], undefined)
})

test('search：两条凭据都没有时明确报 WEB_PROVIDER_CREDENTIAL_MISSING', async () => {
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => undefined },
    env: {},
    fetchImpl: async () => {
      throw new Error('不该发请求')
    },
  })
  await assert.rejects(
    () => provider.search({ query: 'x' }),
    (error) => error.code === 'WEB_PROVIDER_CREDENTIAL_MISSING' && /sign in|DEEPSEEK_API_KEY/.test(error.message),
  )
})

test('search：HTTP 失败带上状态与端点，不伪装成空结果', async () => {
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => 'tok' },
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      async json() {
        return { error: { message: 'bad model' } }
      },
    }),
  })
  await assert.rejects(
    () => provider.search({ query: 'x' }),
    (error) => error.code === 'WEB_PROVIDER_ERROR' && /HTTP 400/.test(error.message) && /bad model/.test(error.message),
  )
})

test('search：空查询直接拒绝', async () => {
  const provider = makeProvider({ options: () => resolveOptions(undefined), account: { resolveToken: async () => 'tok' } })
  await assert.rejects(() => provider.search({ query: '   ' }), (error) => /non-empty query/.test(error.message))
})

test('ready：有账号令牌就就绪，没有就明确不就绪（不发网络请求）', async () => {
  const withToken = makeProvider({ options: () => resolveOptions(undefined), account: { resolveToken: async () => 'tok' } })
  assert.equal(await withToken.ready('commandcode-goat-autosync'), true)

  const withoutToken = makeProvider({ options: () => resolveOptions(undefined), account: { resolveToken: async () => undefined }, env: {} })
  assert.equal(await withoutToken.ready('commandcode-goat-autosync'), false)

  const throwing = makeProvider({
    options: () => resolveOptions(undefined),
    account: {
      resolveToken: async () => {
        throw new Error('credential store unreadable')
      },
    },
  })
  assert.equal(await throwing.ready(undefined), false, '读凭据失败按不就绪处理，不抛')
})

test('search：传输层失败重试一次就成功（TLS 重置这类抖动）', async () => {
  let calls = 0
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => 'tok' },
    retryDelayMs: 0,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('fetch failed'), { cause: { message: 'read ECONNRESET' } })
      return jsearchable()
    },
  })
  const result = await provider.search({ query: 'x' })
  assert.equal(calls, 2)
  assert.equal(result.sources.length, 2)
})

test('search：两次都传输失败时给出端点与病因，并说明不是插件问题', async () => {
  let calls = 0
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => 'tok' },
    retryDelayMs: 0,
    fetchImpl: async () => {
      calls += 1
      throw Object.assign(new Error('fetch failed'), { cause: { message: 'read ECONNRESET' } })
    },
  })
  await assert.rejects(
    () => provider.search({ query: 'x' }),
    (error) => error.code === 'WEB_PROVIDER_ERROR'
      && error.message.includes('after a retry')
      && error.message.includes('ECONNRESET')
      && error.message.includes('https://api.deepseek.com/anthropic/v1/messages')
      && error.message.includes('不是插件问题'),
  )
  assert.equal(calls, 2, '只重试一次，不做无界重试')
})

test('search：HTTP 错误状态不重试（它是答案，不是抖动）', async () => {
  let calls = 0
  const provider = makeProvider({
    options: () => resolveOptions(undefined),
    account: { resolveToken: async () => 'tok' },
    retryDelayMs: 0,
    fetchImpl: async () => {
      calls += 1
      return {
        ok: false,
        status: 503,
        async json() {
          return { error: { message: 'overloaded' } }
        },
      }
    },
  })
  await assert.rejects(() => provider.search({ query: 'x' }), (error) => /HTTP 503/.test(error.message))
  assert.equal(calls, 1, 'HTTP 状态不重复请求')
})

test('available：只用本地判据，不碰网络', () => {
  assert.equal(makeProvider({ options: () => resolveOptions(undefined) }).available(), true)
  assert.equal(makeProvider({ options: () => resolveOptions({ baseURL: 'not a url' }) }).available(), false)
  assert.equal(makeProvider({ options: () => resolveOptions({ model: '  ' }) }).available(), true, '空 model 会回落到默认')
  assert.equal(PROVIDER_ID, 'deepseek-account-flash')
})
