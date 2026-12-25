import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  AUTH_PREFIX,
  attachGuard,
  authCookieNameFor,
  cookieNameOf,
  expireValue,
  headerValues,
  incomingAuthNames,
  staleAuthCookies,
  staleAuthCookiesForAuthority,
  sweepHeaders,
  withSetCookies,
} from '../src/guard.js'

const OLD_A = 'dsh-auth-' + 'a'.repeat(43)
const OLD_B = 'dsh-auth-' + 'b'.repeat(43)
const FRESH = 'dsh-auth-' + 'c'.repeat(43)

const setCookie = (name) =>
  `${name}=v1.eyJ2ZXJzaW9uIjoxfQ.c2ln; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`

test('cookieNameOf 只取第一段的名字', () => {
  assert.equal(cookieNameOf('a=1'), 'a')
  assert.equal(cookieNameOf('a=1; Path=/; HttpOnly'), 'a')
  assert.equal(cookieNameOf(' a = 1 '), 'a')
  assert.equal(cookieNameOf('flag'), 'flag')
  assert.equal(cookieNameOf(''), '')
  assert.equal(cookieNameOf(undefined), '')
})

test('authCookieNameFor 与官方 cookieName() 逐字符一致', () => {
  // 官方实现原文（dsh-client-connection/lib/index.js）：
  //   COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest())
  const official = (authority) =>
    'dsh-auth-' +
    createHash('sha256')
      .update(authority)
      .digest('base64')
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/u, '')

  for (const authority of ['127.0.0.1:57271', '127.0.0.1:1', 'localhost:8080']) {
    assert.equal(authCookieNameFor(authority), official(authority), authority)
  }
  // 名字恒定长度，且只含 base64url 字符
  assert.equal(authCookieNameFor('127.0.0.1:57271').length, AUTH_PREFIX.length + 43)
  assert.match(authCookieNameFor('127.0.0.1:57271'), /^dsh-auth-[A-Za-z0-9_-]+$/u)
  // 大小写归一（URL.host 本来就是小写，这里钉住我们不会因此算出两条名字）
  assert.equal(authCookieNameFor('127.0.0.1:57271'), authCookieNameFor(' 127.0.0.1:57271 '))
  // 算不出来就返回空串，绝不乱猜
  assert.equal(authCookieNameFor(''), '')
  assert.equal(authCookieNameFor(undefined), '')
  assert.equal(authCookieNameFor('127.0.0.1:1/../x'), '')
})

test('incomingAuthNames 去重保序，且只认前缀', () => {
  assert.deepEqual(incomingAuthNames(`${OLD_A}=1; theme=dark; ${OLD_B}=2; ${OLD_A}=3`), [
    OLD_A,
    OLD_B,
  ])
  assert.deepEqual(incomingAuthNames(''), [])
  assert.deepEqual(incomingAuthNames(undefined), [])
})

test('headerValues 认普通对象与 [name, value] 数组两种形状', () => {
  assert.deepEqual(headerValues({ 'set-cookie': 'a=1' }, 'set-cookie'), ['a=1'])
  assert.deepEqual(headerValues({ 'Set-Cookie': ['a=1', 'b=2'] }, 'set-cookie'), ['a=1', 'b=2'])
  assert.deepEqual(headerValues([['set-cookie', 'a=1'], ['x', 'y']], 'set-cookie'), ['a=1'])
  assert.deepEqual(headerValues(undefined, 'set-cookie'), [])
  assert.deepEqual(headerValues({ 'x-y': '1' }, 'set-cookie'), [])
})

test('staleAuthCookies：没有签发新 Cookie 就不动手', () => {
  assert.deepEqual(staleAuthCookies(`${OLD_A}=x; ${OLD_B}=y`, []), [])
  assert.deepEqual(staleAuthCookies('', [setCookie(FRESH)]), [])
})

test('staleAuthCookies：作废旧名字，绝不含本次签发的名字', () => {
  const incoming = `${OLD_A}=x; ${OLD_B}=y; theme=dark`
  assert.deepEqual(staleAuthCookies(incoming, [setCookie(FRESH)]), [OLD_A, OLD_B])
  assert.deepEqual(staleAuthCookies(`${OLD_A}=x; ${FRESH}=y`, [setCookie(FRESH)]), [OLD_A])
  assert.deepEqual(staleAuthCookies(`${OLD_A}=1; ${OLD_A}=2`, [setCookie(FRESH)]), [OLD_A])
})

test('staleAuthCookiesForAuthority：只有当前那一条在请求里时才动手', () => {
  const authority = '127.0.0.1:57271'
  const current = authCookieNameFor(authority)

  // 当前那条 + 两条历史名字 → 只作废历史名字
  assert.deepEqual(
    staleAuthCookiesForAuthority(`${OLD_A}=1; ${current}=2; ${OLD_B}=3`, authority),
    [OLD_A, OLD_B],
  )
  // 当前那条不在 → 一条都不动（可能还没拿到 Cookie，或根本不是这个 authority）
  assert.deepEqual(staleAuthCookiesForAuthority(`${OLD_A}=1; ${OLD_B}=2`, authority), [])
  // 算不出 authority → 一条都不动
  assert.deepEqual(staleAuthCookiesForAuthority(`${OLD_A}=1; ${OLD_B}=2`, ''), [])
  assert.deepEqual(staleAuthCookiesForAuthority(`${OLD_A}=1; ${OLD_B}=2`, undefined), [])
  // 只有当前那一条 → 无事可做
  assert.deepEqual(staleAuthCookiesForAuthority(`${current}=1`, authority), [])
})

test('2026-11-16 事故回归：71 条历史 Cookie 的那次请求会被清到只剩当前一条', () => {
  const authority = '127.0.0.1:57271'
  const current = authCookieNameFor(authority)
  // 造 70 条"历史端口"的名字 + 当前这一条（现实中来自 70 次不同端口的启动）
  const historical = Array.from({ length: 70 }, (_, i) => authCookieNameFor(`127.0.0.1:${40000 + i}`))
  assert.equal(new Set(historical).size, 70)

  const incoming = [...historical, current].map((name) => `${name}=v1.x.y`).join('; ')
  const plan = sweepHeaders({ 'content-type': 'text/html' }, incoming, { authority })

  assert.equal(plan.expired.length, 70)
  assert.ok(!plan.expired.includes(current), '当前会话的那条绝不能被作废')
  // 每一条都是可执行的过期指令
  const values = headerValues(plan.headers, 'set-cookie')
  assert.equal(values.length, 70)
  assert.ok(values.every((value) => value.includes('Max-Age=0')))

  // 清理一次之后，再请求就无事可做（说明它不会再反复触发）
  const after = plan.expired.map((name) => `${name}`).join('')
  assert.ok(after.length > 0)
  assert.deepEqual(
    staleAuthCookiesForAuthority(`${current}=1`, authority),
    [],
    '罐子干净后不再产生新的过期头',
  )
})

test('sweepHeaders：按 authority 清扫时也绝不删掉正在签发的那条', () => {
  const authority = '127.0.0.1:57271'
  const current = authCookieNameFor(authority)
  const headers = { 'set-cookie': setCookie(current), 'content-type': 'text/html' }
  const plan = sweepHeaders(headers, `${OLD_A}=1; ${current}=2`, { authority })
  assert.deepEqual(plan.expired, [OLD_A])
  assert.equal(headerValues(plan.headers, 'set-cookie').length, 2)
})

test('sweepHeaders：普通响应 + 单条 Cookie 原样放行', () => {
  const headers = { 'content-type': 'text/html' }
  const authority = '127.0.0.1:57271'
  const current = authCookieNameFor(authority)
  const plan = sweepHeaders(headers, `${current}=1`, { authority })
  assert.equal(plan.headers, headers)
  assert.deepEqual(plan.expired, [])
})

test('expireValue 是一条可执行的过期指令', () => {
  const value = expireValue(OLD_A)
  assert.match(value, new RegExp(`^${OLD_A}=; `))
  assert.match(value, /Max-Age=0/)
  assert.match(value, /Path=\//)
  assert.match(value, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/)
})

test('withSetCookies 合并进已有 Cookie 数组，不覆盖也不改原对象', () => {
  const headers = { 'set-cookie': 'keep=1', 'content-type': 'text/html' }
  const next = withSetCookies(headers, ['kill=0'])
  assert.deepEqual(next['set-cookie'], ['keep=1', 'kill=0'])
  assert.equal(next['content-type'], 'text/html')
  assert.deepEqual(headers, { 'set-cookie': 'keep=1', 'content-type': 'text/html' })

  const pairs = [['set-cookie', 'keep=1'], ['content-type', 'text/html']]
  assert.deepEqual(withSetCookies(pairs, ['kill=0']), [
    ['set-cookie', 'keep=1'],
    ['content-type', 'text/html'],
    ['set-cookie', 'kill=0'],
  ])
  assert.equal(withSetCookies(headers, []), headers)
})

test('sweepHeaders：签发新 Cookie 时把旧名字换成过期指令', () => {
  const headers = { 'set-cookie': setCookie(FRESH), 'content-type': 'text/html' }
  const plan = sweepHeaders(headers, `${OLD_A}=1; ${OLD_B}=2`)
  assert.deepEqual(plan.expired, [OLD_A, OLD_B])
  const values = headerValues(plan.headers, 'set-cookie')
  assert.equal(values.length, 3)
  assert.equal(values[0], setCookie(FRESH))
  assert.ok(values.slice(1).every((value) => value.includes('Max-Age=0')))
  assert.equal(plan.headers['content-type'], 'text/html')
})

test('sweepHeaders：坏输入不抛异常', () => {
  assert.deepEqual(sweepHeaders(null, 'x').expired, [])
  assert.deepEqual(sweepHeaders({}, 12345).expired, [])
  assert.deepEqual(sweepHeaders(undefined, undefined, null).expired, [])
})

/** 假响应：只记 writeHead 的调用参数。 */
function fakeResponse() {
  return {
    calls: [],
    writeHead(statusCode, ...rest) {
      this.calls.push([statusCode, ...rest])
      return this
    },
  }
}

test('attachGuard 包住 writeHead：签发新 Cookie 时追加过期头并回调', () => {
  const server = new EventEmitter()
  const swept = []
  const detach = attachGuard(server, (names) => swept.push(names))
  const res = fakeResponse()
  server.emit('request', { headers: { cookie: `${OLD_A}=1; keep=2` } }, res)

  res.writeHead(303, { 'set-cookie': setCookie(FRESH), location: './' })

  const [, headers] = res.calls[0]
  assert.equal(headers.location, './')
  assert.equal(headerValues(headers, 'set-cookie').length, 2)
  assert.deepEqual(swept, [[OLD_A]])

  // 没有签发新 Cookie、也没有 Host 的响应不动手。
  const plain = fakeResponse()
  server.emit('request', { headers: { cookie: `${OLD_A}=1` } }, plain)
  plain.writeHead(200, { 'content-type': 'text/html' })
  assert.deepEqual(plain.calls[0][1], { 'content-type': 'text/html' })

  detach()
  assert.equal(server.listenerCount('request'), 0)
})

/** 假响应：带 setHeader/getHeaders，模拟宿主「先 setHeader 再 writeHead(status)」的写法。 */
function fakeResponseWithStore() {
  return {
    calls: [],
    store: {},
    setHeader(name, value) {
      this.store[String(name).toLowerCase()] = value
      return this
    },
    getHeaders() {
      return { ...this.store }
    },
    writeHead(statusCode, ...rest) {
      this.calls.push([statusCode, ...rest])
      return this
    },
  }
}

test('attachGuard 兼容「只 setHeader、writeHead 不带头对象」的写法（2026-11-24 真机空转的原因）', () => {
  const server = new EventEmitter()
  const swept = []
  attachGuard(server, (names) => swept.push(names))
  const authority = '127.0.0.1:50515'
  const current = authCookieNameFor(authority)

  const res = fakeResponseWithStore()
  res.setHeader('content-type', 'text/plain')
  server.emit('request', { headers: { cookie: `${current}=v; ${OLD_A}=x`, host: authority } }, res)
  res.writeHead(401)

  // 原样转发（只带 status），清扫结果写回 setHeader
  assert.deepEqual(res.calls[0], [401])
  const written = res.store['set-cookie']
  assert.ok(Array.isArray(written), '作废头应以 set-cookie 数组形式写回')
  assert.ok(written.some((value) => value.includes(OLD_A) && /Max-Age=0/iu.test(value)))
  assert.deepEqual(swept, [[OLD_A]])
})

test('attachGuard 无头对象时也保留已有 Set-Cookie', () => {
  const server = new EventEmitter()
  attachGuard(server, () => {})
  const authority = '127.0.0.1:50515'
  const current = authCookieNameFor(authority)

  const res = fakeResponseWithStore()
  res.setHeader('set-cookie', ['other=1; Path=/'])
  server.emit('request', { headers: { cookie: `${current}=v; ${OLD_A}=x`, host: authority } }, res)
  res.writeHead(200)

  const written = res.store['set-cookie']
  assert.equal(written.length, 2)
  assert.equal(written[0], 'other=1; Path=/')
  assert.ok(written[1].includes(OLD_A))
})

test('attachGuard 从 Host 头取出 authority 并据此清扫旧端口的名字', () => {
  const server = new EventEmitter()
  const swept = []
  attachGuard(server, (names) => swept.push(names))
  const authority = '127.0.0.1:57271'
  const current = authCookieNameFor(authority)

  const res = fakeResponse()
  server.emit(
    'request',
    { headers: { cookie: `${OLD_A}=1; ${current}=2; ${OLD_B}=3`, host: authority } },
    res,
  )
  // 普通页面响应（没有签发新 Cookie）也要清理：这正是旧实现漏掉的时机
  res.writeHead(200, { 'content-type': 'text/html' })

  const [, headers] = res.calls[0]
  const values = headerValues(headers, 'set-cookie')
  assert.equal(values.length, 2)
  assert.ok(values.every((value) => value.includes('Max-Age=0')))
  assert.deepEqual([...swept[0]].sort(), [OLD_A, OLD_B].sort())
})

test('attachGuard 支持 (status, statusMessage, headers) 三参形式', () => {
  const server = new EventEmitter()
  attachGuard(server)
  const res = fakeResponse()
  server.emit('request', { headers: { cookie: `${OLD_A}=1` } }, res)
  res.writeHead(303, 'See Other', { 'set-cookie': setCookie(FRESH) })
  const [, message, headers] = res.calls[0]
  assert.equal(message, 'See Other')
  assert.equal(headerValues(headers, 'set-cookie').length, 2)
})

test('attachGuard 对没有 writeHead 的响应与抛错的响应都放行', () => {
  const server = new EventEmitter()
  attachGuard(server)
  assert.doesNotThrow(() => server.emit('request', { headers: {} }, {}))
  const res = fakeResponse()
  server.emit('request', { headers: { cookie: `${OLD_A}=1` } }, res)
  assert.doesNotThrow(() => res.writeHead(500))
  assert.deepEqual(res.calls[0], [500])
})

test('AUTH_PREFIX 与官方常量一致（改名就等于失效，这里钉住）', () => {
  assert.equal(AUTH_PREFIX, 'dsh-auth-')
})
