/**
 * The HTTP layer: headers, URL encoding, and the error mapping the caller (and
 * the model) is supposed to act on. No socket is opened - `fetch` is injected.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { API_BASE, YuqueError, authHeaders, codeForStatus, encodeNamespace, retryAfterSecondsOf, yuqueRequest } from '../src/http.js'
import { FAKE_TOKEN, fakeFetch, jsonResponse } from './helpers.mjs'

test('authHeaders: the token travels in X-Auth-Token, never in Authorization', () => {
  const headers = authHeaders(FAKE_TOKEN)
  assert.equal(headers['X-Auth-Token'], FAKE_TOKEN)
  assert.equal(headers.Authorization, undefined)
  assert.equal(headers.Accept, 'application/json')
  assert.deepEqual(authHeaders(''), { Accept: 'application/json' })
})

test('encodeNamespace: the slash stays a separator, every segment is encoded', () => {
  assert.equal(encodeNamespace('alice/mynotes'), 'alice/mynotes')
  assert.equal(encodeNamespace('a b/c d'), 'a%20b/c%20d')
  assert.equal(encodeNamespace('中文/我的笔记'), '%E4%B8%AD%E6%96%87/%E6%88%91%E7%9A%84%E7%AC%94%E8%AE%B0')
  assert.equal(encodeNamespace('/alice/mynotes/'), 'alice/mynotes')
  assert.equal(encodeNamespace(''), '')
  assert.equal(encodeNamespace(undefined), '')
})

test('codeForStatus: 429 is rate limiting, not a generic 4xx', () => {
  assert.equal(codeForStatus(401), 'http-401')
  assert.equal(codeForStatus(403), 'http-403')
  assert.equal(codeForStatus(404), 'http-404')
  assert.equal(codeForStatus(422), 'http-422')
  assert.equal(codeForStatus(429), 'rate-limited')
  assert.equal(codeForStatus(400), 'http-4xx')
  assert.equal(codeForStatus(500), 'http-5xx')
})

test('retryAfterSecondsOf: seconds and HTTP dates both work, missing header is null', () => {
  assert.equal(retryAfterSecondsOf({ 'retry-after': '30' }), 30)
  assert.equal(retryAfterSecondsOf({ 'Retry-After': '0' }), 0)
  assert.equal(retryAfterSecondsOf({}), null)
  const at = new Date(Date.now() + 20_000).toUTCString()
  const seconds = retryAfterSecondsOf({ 'retry-after': at })
  assert.ok(seconds >= 18 && seconds <= 21, `HTTP-date → 约 20 秒，实际 ${seconds}`)
})

test('401: actionable hint, and the token never appears in the message', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(401, { status: 401, message: 'Unauthorized' }))
  await assert.rejects(
    () => yuqueRequest({ token: FAKE_TOKEN, path: '/user', fetchImpl, what: '读当前用户' }),
    (error) => {
      assert.ok(error instanceof YuqueError)
      assert.equal(error.code, 'http-401')
      assert.match(error.message, /HTTP 401/)
      assert.match(error.hint, /设置 → 令牌/)
      assert.equal(error.message.includes(FAKE_TOKEN), false)
      assert.equal(error.hint.includes(FAKE_TOKEN), false)
      return true
    },
  )
})

test('403: the hint names namespace and membership', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(403, { status: 403, message: 'Forbidden' }))
  await assert.rejects(
    () => yuqueRequest({ path: '/repos/alice/x/docs', fetchImpl, what: '列文档' }),
    (error) => {
      assert.equal(error.code, 'http-403')
      assert.match(error.hint, /namespace/)
      assert.match(error.hint, /成员/)
      return true
    },
  )
})

test('404: the hint points at yuque_repos', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(404, { status: 404, message: 'Not Found' }))
  await assert.rejects(
    () => yuqueRequest({ path: '/repos/alice/nope/docs/a', fetchImpl, what: '读文档' }),
    (error) => {
      assert.equal(error.code, 'http-404')
      assert.match(error.hint, /yuque_repos/)
      return true
    },
  )
})

test('429: the wait time is part of the message, from Retry-After', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(429, { status: 429, message: 'Too Many Requests' }, { 'retry-after': '42' }))
  await assert.rejects(
    () => yuqueRequest({ path: '/user', fetchImpl, what: '读当前用户' }),
    (error) => {
      assert.equal(error.code, 'rate-limited')
      assert.equal(error.retryAfterSeconds, 42)
      assert.match(error.message, /等 42 秒/)
      assert.match(error.hint, /串行/)
      return true
    },
  )
})

test('429 without Retry-After says so instead of inventing a number', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(429, { status: 429, message: '慢点' }))
  await assert.rejects(
    () => yuqueRequest({ path: '/user', fetchImpl, what: '读当前用户' }),
    (error) => {
      assert.equal(error.retryAfterSeconds, null)
      assert.match(error.message, /没有给出等待秒数/)
      return true
    },
  )
})

test('422: the hint names the parameter-shaped causes', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(422, { status: 422, message: 'Unprocessable Entity' }))
  await assert.rejects(
    () => yuqueRequest({ method: 'POST', path: '/repos/alice/x/docs', body: {}, fetchImpl, what: '新建文档' }),
    (error) => {
      assert.equal(error.code, 'http-422')
      assert.match(error.hint, /format/)
      return true
    },
  )
})

test('the request refuses redirects and always carries a deadline', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { data: { login: 'alice' } }))
  await yuqueRequest({ token: FAKE_TOKEN, path: '/user', fetchImpl, timeoutMs: 5000 })
  const [call] = fetchImpl.calls
  assert.equal(call.init.redirect, 'error')
  assert.ok(call.init.signal instanceof AbortSignal)
  assert.equal(call.url, `${API_BASE}/user`)
  assert.equal(call.init.headers['X-Auth-Token'], FAKE_TOKEN)
})

test('a JSON body gets its content type; a GET does not', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { data: {} }))
  await yuqueRequest({ method: 'POST', path: '/repos/a/b/docs', body: { title: 'x' }, fetchImpl, what: '新建' })
  assert.equal(fetchImpl.calls[0].init.headers['Content-Type'], 'application/json')
  assert.equal(fetchImpl.calls[0].init.body, JSON.stringify({ title: 'x' }))

  fetchImpl.calls.length = 0
  await yuqueRequest({ path: '/user', fetchImpl, what: '读' })
  assert.equal(fetchImpl.calls[0].init.headers['Content-Type'], undefined)
  assert.equal(fetchImpl.calls[0].init.body, undefined)
})

test('204 / empty body is null, not an error and not a fake object', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(204, ''))
  assert.equal(await yuqueRequest({ method: 'DELETE', path: '/repos/a/b/docs/1', fetchImpl, what: '删除' }), null)
})

test('non-JSON 200 is reported as invalid-json, with an excerpt', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, '<html>login</html>'))
  await assert.rejects(
    () => yuqueRequest({ path: '/user', fetchImpl, what: '读当前用户' }),
    (error) => {
      assert.equal(error.code, 'invalid-json')
      assert.match(error.message, /login/)
      return true
    },
  )
})

test('a transport error masks the exact token even when fetch quotes it', async () => {
  const fetchImpl = fakeFetch(() => { throw new Error(`connect ECONNREFUSED (token=${FAKE_TOKEN})`) })
  await assert.rejects(
    () => yuqueRequest({ token: FAKE_TOKEN, path: '/user', fetchImpl, what: '读当前用户' }),
    (error) => {
      assert.equal(error.code, 'network')
      assert.equal(error.message.includes(FAKE_TOKEN), false)
      assert.match(error.message, /\*\*\*\*/)
      return true
    },
  )
})

test('a timeout is its own code, not a generic network failure', async () => {
  const fetchImpl = fakeFetch(() => {
    const error = new Error('The operation was aborted due to timeout')
    error.name = 'TimeoutError'
    throw error
  })
  await assert.rejects(
    () => yuqueRequest({ path: '/user', fetchImpl, timeoutMs: 1000, what: '读当前用户' }),
    (error) => {
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /1000ms/)
      return true
    },
  )
})
