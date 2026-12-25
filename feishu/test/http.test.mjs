/**
 * Offline tests for feishu/src/http.js — every network call is a fake fetch
 * and the clock is virtual, so `node --test` never waits and never dials out.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  API_ROOT,
  ERROR_CODES,
  createHttp,
  describeError,
  extractApplyLink,
  extractScopes,
  redactSecret,
} from '../src/http.js'

const TOKEN = 'tok-secret-should-never-leak'
const START = 1_700_000_000_000

/** Virtual clock: sleeping moves time forward instead of really waiting. */
function makeClock(start = START) {
  let time = start
  const sleeps = []
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms)
      time += ms
    },
    sleeps,
    get time() {
      return time
    },
  }
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    async text() {
      return JSON.stringify(payload)
    },
  }
}

function rawResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'RAW',
    async text() {
      return text
    },
  }
}

/** await a rejection and hand back the Error itself. */
async function capture(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

function makeHttp({ replies, clock = makeClock(), intervalMs = 300 }) {
  const calls = []
  const http = createHttp({
    getToken: () => TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      const reply = typeof replies === 'function' ? replies(calls.length - 1, url, init) : replies
      if (reply instanceof Error) throw reply
      return reply
    },
    now: clock.now,
    sleep: clock.sleep,
    intervalMs,
  })
  return { http, calls, clock }
}

test('request: bearer header, whole-body result, redirect=error and a deadline signal', async () => {
  const { http, calls } = makeHttp({
    replies: jsonResponse({ code: 0, msg: 'success', data: { content: 'hello' } }),
  })
  const payload = await http.request(
    'get',
    '/docx/v1/documents/doxcnAAA/raw_content',
    { query: { page_size: 5, folder_token: undefined, page_token: '' } },
  )

  assert.equal(payload.code, 0)
  assert.equal(payload.data.content, 'hello')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${API_ROOT}/docx/v1/documents/doxcnAAA/raw_content?page_size=5`)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.body, undefined)
  assert.ok(calls[0].init.signal, 'a timeout signal must be attached')
  assert.equal(calls[0].init.signal.aborted, false)

  // The token is an implementation detail of the request, never of the result.
  assert.ok(!JSON.stringify(payload).includes(TOKEN))
})

test('request: POST serialises the body and declares the content type', async () => {
  const { http, calls } = makeHttp({ replies: jsonResponse({ code: 0, data: { ok: true } }) })
  await http.request('POST', '/suite/docs-api/search/object', { body: { search_key: '笔记', count: 5 } })

  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.body, JSON.stringify({ search_key: '笔记', count: 5 }))
  assert.match(calls[0].init.headers['Content-Type'], /application\/json/)
})

test('request: 99991672 surfaces the scope names and the apply link verbatim', async () => {
  const scope = 'docx:document:readonly'
  const link = `https://open.feishu.cn/app/cli_abc/auth?q=${scope}`
  const { http } = makeHttp({
    replies: jsonResponse({
      code: 99991672,
      msg: `permission denied, scope "${scope}" not applied, apply at ${link}`,
    }),
  })

  const error = await capture(http.request('GET', '/docx/v1/documents/x/raw_content'))
  assert.equal(error.code, 99991672)
  assert.equal(error.status, 200)
  assert.deepEqual(error.scopes, [scope])
  assert.ok(error.message.includes(scope), 'the raw msg is passed through')
  assert.ok(error.message.includes(link), 'the apply link is passed through')
  assert.ok(error.raw && error.raw.code === 99991672)

  const line = describeError(error)
  assert.ok(line.includes(scope), `describeError must name the scope: ${line}`)
  assert.ok(line.includes(link), `describeError must carry the apply link: ${line}`)
  assert.ok(line.includes('99991672'))
})

test('request: non-2xx statuses become errors carrying code/status/raw', async () => {
  const { http } = makeHttp({ replies: rawResponse('{"code":123,"msg":"boom"}', 500) })
  const error = await capture(http.request('GET', '/drive/v1/files'))

  assert.equal(error.status, 500)
  assert.equal(error.code, 123)
  assert.equal(error.message, 'boom')
  assert.ok(describeError(error).includes('HTTP 500'))
})

test('request: a 200 that is not JSON is reported as invalid-json', async () => {
  const { http } = makeHttp({ replies: rawResponse('<html>nope</html>', 200) })
  const error = await capture(http.request('GET', '/drive/v1/files'))
  assert.equal(error.code, 'invalid-json')
  assert.equal(error.status, 200)
})

test('request: timeout and network failures are mapped to distinct codes', async () => {
  const timedOut = new Error('The operation was aborted due to timeout')
  timedOut.name = 'TimeoutError'
  const { http: timeoutHttp } = makeHttp({ replies: timedOut })
  const timeoutError = await capture(timeoutHttp.request('GET', '/docx/v1/documents/x/raw_content'))
  assert.equal(timeoutError.code, 'timeout')
  assert.equal(timeoutError.status, null)
  assert.ok(describeError(timeoutError).includes('超时'))

  const { http: networkHttp } = makeHttp({ replies: new TypeError('fetch failed') })
  const networkError = await capture(networkHttp.request('GET', '/docx/v1/documents/x/raw_content'))
  assert.equal(networkError.code, 'network')
  assert.ok(describeError(networkError).includes('网络错误'))
})

test('request: neither the message nor raw leaks the token', async () => {
  const { http } = makeHttp({
    replies: jsonResponse({ code: 99991679, msg: `invalid token ${TOKEN}`, extra: { echo: TOKEN } }),
  })
  const error = await capture(http.request('GET', '/docx/v1/documents/x/raw_content'))

  assert.equal(error.code, 99991679)
  assert.ok(!error.message.includes(TOKEN), 'message must be redacted')
  assert.ok(error.message.includes('[redacted]'))
  assert.ok(!JSON.stringify(error.raw).includes(TOKEN), 'raw must be redacted')
  assert.ok(!JSON.stringify(error.scopes).includes(TOKEN))
  assert.ok(!describeError(error).includes(TOKEN))
})

test('request: a missing token fails fast without touching the network', async () => {
  const calls = []
  const http = createHttp({
    getToken: () => {
      throw new Error('no token here')
    },
    fetchImpl: async () => {
      calls.push(1)
      return jsonResponse({ code: 0 })
    },
  })
  const error = await capture(http.request('GET', '/drive/v1/files'))
  assert.equal(error.code, 'token-unavailable')
  assert.equal(calls.length, 0)
  assert.ok(describeError(error).includes('访问令牌'))
})

test('serial: one request in flight at a time, spaced by at least intervalMs', async () => {
  const clock = makeClock()
  const stamps = []
  let active = 0
  let peak = 0
  const http = createHttp({
    getToken: () => TOKEN,
    fetchImpl: async () => {
      active += 1
      peak = Math.max(peak, active)
      stamps.push(clock.now())
      await new Promise((resolve) => setImmediate(resolve))
      active -= 1
      return jsonResponse({ code: 0, data: {} })
    },
    now: clock.now,
    sleep: clock.sleep,
    intervalMs: 300,
  })

  await Promise.all([
    http.request('GET', '/drive/v1/files'),
    http.request('GET', '/wiki/v2/spaces'),
    http.request('GET', '/docx/v1/documents/x/raw_content'),
  ])

  assert.equal(stamps.length, 3)
  assert.equal(peak, 1, 'requests must not overlap')
  assert.ok(stamps[1] - stamps[0] >= 300, `gap 1 was ${stamps[1] - stamps[0]}ms`)
  assert.ok(stamps[2] - stamps[1] >= 300, `gap 2 was ${stamps[2] - stamps[1]}ms`)
  assert.deepEqual(clock.sleeps, [300, 300], 'no wait before the first request, 300ms before each next')
})

test('serial: the interval is configurable and never delays a single request', async () => {
  const clock = makeClock()
  const { http } = makeHttp({ replies: jsonResponse({ code: 0, data: {} }), clock, intervalMs: 1000 })
  await http.request('GET', '/drive/v1/files')
  assert.deepEqual(clock.sleeps, [])

  await http.request('GET', '/drive/v1/files')
  assert.deepEqual(clock.sleeps, [1000])
})

test('createHttp: requires getToken and a usable fetch', () => {
  assert.throws(() => createHttp({}), /getToken/)
  assert.throws(() => createHttp({ getToken: () => TOKEN, fetchImpl: null }), /fetchImpl/)
})

test('scopes and apply links are extracted from the usual message shapes', () => {
  assert.deepEqual(extractScopes('缺少 scope：docx:document'), ['docx:document'])
  assert.deepEqual(extractScopes('scope "drive:drive:readonly" not applied'), ['drive:drive:readonly'])
  assert.deepEqual(extractScopes('scopes "wiki:wiki", "sheets:spreadsheet" miss'), [
    'wiki:wiki',
    'sheets:spreadsheet',
  ])
  assert.deepEqual(extractScopes('code:99992402 invalid parameter'), [])
  assert.deepEqual(extractScopes(''), [])
  assert.equal(
    extractApplyLink('apply at https://open.feishu.cn/app/cli_x/auth?q=docx:document, then retry'),
    'https://open.feishu.cn/app/cli_x/auth?q=docx:document',
  )
  assert.equal(extractApplyLink('no link here'), null)
})

test('redactSecret walks strings, arrays and objects', () => {
  const secret = 'abc'
  assert.deepEqual(redactSecret('abc abc', secret), '[redacted] [redacted]')
  assert.deepEqual(redactSecret(['abc', 1], secret), ['[redacted]', 1])
  assert.deepEqual(redactSecret({ a: { b: 'abc' }, c: 2 }, secret), { a: { b: '[redacted]' }, c: 2 })
  assert.equal(redactSecret('abc', ''), 'abc')
})

test('describeError: every mapped code has a Chinese one-liner', () => {
  for (const code of Object.keys(ERROR_CODES)) {
    const error = Object.assign(new Error('boom'), { code, status: 200, scopes: [], raw: null })
    const line = describeError(error)
    assert.ok(line.length > 0)
    assert.ok(line.includes(code), `${code} should be named in ${line}`)
  }
  assert.ok(describeError(Object.assign(new Error('x'), { code: '20064' })).includes('重新授权'))
  assert.ok(describeError(Object.assign(new Error('x'), { code: '99992402' })).includes('id'))
  assert.ok(
    describeError(Object.assign(new Error('batch_query rejected'), { code: 'doc-token-unresolved' })).includes(
      'batch_query rejected',
    ),
  )
  assert.equal(describeError(null), '未知错误')
  assert.ok(describeError(new Error('plain')).includes('飞书接口失败'))
})