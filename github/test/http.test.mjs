/**
 * The HTTP layer: headers GitHub demands, rate limiting that names a reset time,
 * and the redaction guarantee (a PAT never survives into an error message).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  API_VERSION, USER_AGENT, authHeaders, codeForStatus, formatResetTime, githubRequest, rateLimitOf, readHeader,
} from '../src/http.js'
import { maskExact, redact, redactUrl } from '../src/redact.js'
import { TOKEN, fakeFetch, hangingFetch, jsonResponse } from './helpers.mjs'

const base = { apiBase: 'https://api.github.com', token: TOKEN }

test('authHeaders：GitHub 要求的四个头，token 只走 Authorization: Bearer', () => {
  const headers = authHeaders(TOKEN)
  assert.deepEqual(Object.keys(headers).sort(), ['Accept', 'Authorization', 'User-Agent', 'X-GitHub-Api-Version'])
  assert.equal(headers.Authorization, `Bearer ${TOKEN}`)
  assert.equal(headers.Accept, 'application/vnd.github+json')
  assert.equal(headers['X-GitHub-Api-Version'], '2022-11-28')
  assert.equal(headers['User-Agent'], 'dsh-plugin-github')
  assert.equal(API_VERSION, '2022-11-28')
  assert.equal(USER_AGENT, 'dsh-plugin-github')
  assert.equal(authHeaders('').Authorization, undefined, '没有 token 时不许编一个空的 Authorization')
})

test('githubRequest：请求真的带上这些头、拒绝重定向、query 拼进 URL', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { ok: true }))
  const result = await githubRequest({
    ...base, path: '/repos/acme/widgets/issues', query: { per_page: 5, state: 'open', labels: '', skipped: null }, fetchImpl,
  })
  const call = fetchImpl.calls[0]
  assert.equal(call.url, 'https://api.github.com/repos/acme/widgets/issues?per_page=5&state=open')
  assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.equal(call.init.headers['X-GitHub-Api-Version'], '2022-11-28')
  assert.equal(call.init.redirect, 'error', '302 不许把 Authorization 带到别的主机')
  assert.equal(call.init.method, 'GET')
  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { ok: true })
})

test('githubRequest：403 + x-ratelimit-remaining: 0 → 限流错误，文案里带重置时间', async () => {
  const resetSeconds = Math.floor(Date.now() / 1000) + 600
  const fetchImpl = fakeFetch(() => jsonResponse(403, { message: 'API rate limit exceeded for 1.2.3.4.' }, {
    'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSeconds),
  }))
  await assert.rejects(
    () => githubRequest({ ...base, path: '/user', fetchImpl, what: '读取当前账户' }),
    (error) => {
      assert.equal(error.code, 'rate-limited')
      assert.match(error.message, /限流/, '必须明说是限流，不是权限问题')
      assert.match(error.message, /剩余额度 0\/60/)
      assert.match(error.message, /重置时间/)
      assert.ok(
        error.message.includes(new Date(resetSeconds * 1000).toISOString()),
        `文案里要有重置时刻：${error.message}`,
      )
      assert.equal(error.resetAt, new Date(resetSeconds * 1000).toISOString())
      assert.ok(!error.message.includes(TOKEN), '错误文案里不许出现 token')
      return true
    },
  )
})

test('githubRequest：429 + retry-after → 也是限流，且给出"多久之后"', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(429, { message: 'You have exceeded a secondary rate limit' }, {
    'retry-after': '60',
  }))
  await assert.rejects(() => githubRequest({ ...base, path: '/user', fetchImpl }), (error) => {
    assert.equal(error.code, 'rate-limited')
    assert.match(error.message, /重置时间/)
    assert.match(error.message, /约 \d+ (秒|分钟)后/)
    assert.match(String(error.resetAt), /^\d{4}-\d\d-\d\dT/)
    return true
  })
})

test('githubRequest：403 但没有额度信息 → 普通权限错误（别把所有 403 都叫限流）', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(403, {
    message: 'Resource not accessible by personal access token',
  }, { 'x-ratelimit-remaining': '4999' }))
  await assert.rejects(() => githubRequest({ ...base, path: '/repos/a/b', fetchImpl }), (error) => {
    assert.equal(error.code, 'http-403')
    assert.match(error.message, /Resource not accessible/)
    assert.match(error.hint, /PAT/)
    return true
  })
})

test('githubRequest：401 → 指向 PAT 本身（hint 说怎么重存）', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(401, { message: 'Bad credentials' }))
  await assert.rejects(() => githubRequest({ ...base, path: '/user', fetchImpl }), (error) => {
    assert.equal(error.code, 'http-401')
    assert.match(error.message, /Bad credentials/)
    assert.match(error.hint, /PAT/)
    return true
  })
})

test('githubRequest：网络错误里混进的 token 必须被抹掉', async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error(`connect ECONNREFUSED (Authorization: Bearer ${TOKEN})`)
  })
  await assert.rejects(() => githubRequest({ ...base, path: '/user', fetchImpl }), (error) => {
    assert.equal(error.code, 'network')
    assert.ok(!error.message.includes(TOKEN), `token 漏出来了：${error.message}`)
    assert.match(error.message, /\*\*\*\*/)
    return true
  })
})

test('githubRequest：超时是超时，不是网络错误', async () => {
  await assert.rejects(
    () => githubRequest({ ...base, path: '/user', fetchImpl: hangingFetch(), timeoutMs: 1000 }),
    (error) => {
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /超时（1000ms/)
      return true
    },
  )
})

test('githubRequest：204 / 空 body 当"成功但没有内容"，不是错误', async () => {
  const empty = await githubRequest({ ...base, path: '/user', fetchImpl: fakeFetch(() => jsonResponse(204, '')) })
  assert.equal(empty.data, null)
  assert.equal(empty.status, 204)
})

test('githubRequest：返回不是 JSON 时明说（别把登录页当数据）', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, '<html>login</html>'))
  await assert.rejects(() => githubRequest({ ...base, path: '/user', fetchImpl }), (error) => {
    assert.equal(error.code, 'invalid-json')
    assert.match(error.message, /不是 JSON/)
    return true
  })
})

test('readHeader：Headers 对象与普通对象都能读，大小写无关', () => {
  class FakeHeaders {
    constructor(map) { this.map = map }
    get(name) { return this.map[String(name).toLowerCase()] ?? null }
  }
  assert.equal(readHeader(new FakeHeaders({ 'retry-after': '30' }), 'Retry-After'), '30')
  assert.equal(readHeader({ 'X-RateLimit-Remaining': '7' }, 'x-ratelimit-remaining'), '7')
  assert.equal(readHeader({}, 'x'), null)
  assert.equal(readHeader(null, 'x'), null)
})

test('rateLimitOf / formatResetTime：算得对，缺信息时不瞎猜', () => {
  const rate = rateLimitOf({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' }, 0)
  assert.equal(rate.exceeded, true)
  assert.equal(rate.resetAtMs, 1893456000000)
  assert.match(formatResetTime(rate.resetAtMs, 0), /^\d{4}-\d\d-\d\dT.*Z（约 \d+ 分钟后）$/)
  assert.equal(formatResetTime(null), null)
  // 只有 retry-after 时按"现在 + N 秒"算，这是次要限流唯一的线索
  const secondary = rateLimitOf({ 'retry-after': '45' }, 1_000_000)
  assert.equal(secondary.resetAtMs, 1_045_000)
  assert.equal(secondary.exceeded, true)
  assert.equal(codeForStatus(403, { exceeded: false }), 'http-403')
  assert.equal(codeForStatus(403, { exceeded: true }), 'rate-limited')
  assert.equal(codeForStatus(429, {}), 'rate-limited')
})

test('redact / maskExact / redactUrl：token 进不了任何一段文本', () => {
  assert.ok(!redact(`token is ${TOKEN}`).includes(TOKEN))
  assert.ok(!redact(`Authorization: Bearer ${TOKEN}`).includes(TOKEN))
  assert.ok(!redact('ghp_abcdefghijklmnopqrst').includes('ghp_abcdefghijklmnopqrst'))
  assert.ok(!redact('github_pat_11ABCDEFG0123456789_abcdefghijklmnop').includes('github_pat_11ABCDEFG'))
  assert.equal(maskExact(`before ${TOKEN} after`, [TOKEN]), 'before **** after')
  assert.equal(maskExact('short', ['abc']), 'short', '太短的"秘密"不参与替换（否则会把普通词抹掉）')
  const url = redactUrl('https://user:pass@api.github.com/x?access_token=abc123&page=2')
  assert.ok(!url.includes('pass'))
  assert.ok(!url.includes('abc123'))
  assert.match(url, /page=2/, '可诊断的部分要留下')
})
