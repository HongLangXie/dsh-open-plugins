/**
 * The HTTP layer: URL shape, rate limiting, and every failure branch.
 *
 * No network: `createClient` takes its `fetch` by injection. What these tests
 * pin down is the part that would be expensive to discover in production - the
 * `cstk` parameter, the >=300ms gap, and the rule that a bad answer becomes a
 * diagnosable error **without the cookie in it**.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BASE_URL, YoudaoError, apiUrl, createClient, createThrottle, newFileId,
} from '../src/client.js'
import { entriesOf, joinPath, normalizePath, parentPath, toIso } from '../src/paths.js'
import { COOKIE_HEADER, CSTK, fakeFetch, jsonResponse } from './helpers.mjs'

/** A client whose throttle never waits - for single-request tests. */
function quietClient(fetchImpl, extra = {}) {
  return createClient({
    secret: COOKIE_HEADER,
    settings: { requestIntervalMs: 300, timeoutMs: 5000 },
    fetchImpl,
    throttle: createThrottle({ intervalOf: () => 0, sleep: async () => {} }),
    ...extra,
  })
}

test('URL：getByPath 带 method/path/entire/purge/keyfrom，且 cstk 是查询参数', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, { fileEntry: { id: 'R1', name: '根目录', dir: true } }))
  await quietClient(fetchImpl).resolvePath('/')
  const call = fetchImpl.calls[0]
  assert.ok(call.url.startsWith(`${BASE_URL}/yws/api/personal/file?`), call.url)
  const search = new URL(call.url).searchParams
  assert.equal(search.get('method'), 'getByPath')
  assert.equal(search.get('cstk'), CSTK)
  assert.equal(search.get('path'), '/')
  assert.equal(search.get('entire'), 'true')
  assert.equal(search.get('purge'), 'false')
  assert.equal(search.get('keyfrom'), 'web')
  // 会话走 Cookie 头，和网页一致；不许塞进 URL。
  assert.equal(call.init.headers.Cookie, COOKIE_HEADER)
  assert.ok(!call.url.includes('YNOTE_SESS'))
})

test('URL：列目录是 /file/{dirId} + listPageByParentId', () => {
  const url = apiUrl(`${BASE_URL}/yws/api/personal/file/D-1`, { method: 'listPageByParentId', cstk: CSTK })
  const parsed = new URL(url)
  assert.equal(parsed.pathname, '/yws/api/personal/file/D-1')
  assert.equal(parsed.searchParams.get('method'), 'listPageByParentId')
})

test('entriesOf：兼容 fileEntry / entries[].fileEntry / fileEntries 三种形状，并去重', () => {
  const single = entriesOf({ fileEntry: { id: 'A', name: 'a', dir: false } })
  assert.deepEqual(single.map((entry) => entry.id), ['A'])
  assert.equal(single[0].isDir, false)

  const listed = entriesOf({ entries: [{ fileEntry: { id: 'B', name: 'b', dir: true } }] })
  assert.equal(listed[0].isDir, true)

  const legacy = entriesOf({ fileEntries: [{ id: 'C', name: 'c' }] })
  assert.deepEqual(legacy.map((entry) => entry.id), ['C'])

  const duplicated = entriesOf({ entries: [{ fileEntry: { id: 'D' } }, { fileEntry: { id: 'D' } }] })
  assert.equal(duplicated.length, 1)
})

test('时间戳：秒与毫秒都认，非法值给空', () => {
  assert.equal(toIso(1_700_000_000), '2023-11-14T22:13:20.000Z')
  assert.equal(toIso(1_700_000_000_000), '2023-11-14T22:13:20.000Z')
  assert.equal(toIso('1700000000000'), '2023-11-14T22:13:20.000Z')
  assert.equal(toIso(0), null)
  assert.equal(toIso('坏值'), null)
})

test('路径工具：归一化、拼接、取父目录', () => {
  assert.equal(normalizePath('/a//b/'), '/a/b')
  assert.equal(normalizePath('a'), '/a')
  assert.equal(normalizePath(''), '/')
  assert.equal(joinPath('/', 'x.md'), '/x.md')
  assert.equal(joinPath('/工作/', 'a.md'), '/工作/a.md')
  assert.equal(parentPath('/工作/a.md'), '/工作')
  assert.equal(parentPath('/a.md'), '/')
  assert.equal(parentPath('/'), '/')
})

test('新笔记 id：WEB + 32 位十六进制', () => {
  assert.match(newFileId(), /^WEB[0-9a-f]{32}$/)
})

test('节流：请求串行，且两次请求至少隔 300ms（假时钟）', async () => {
  let clock = 0
  const sleeps = []
  const starts = []
  const throttle = createThrottle({
    intervalOf: () => 300,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
  })
  const fetchImpl = async (url) => {
    starts.push(clock)
    return String(url).includes('/file/')
      ? jsonResponse(200, { count: 0, entries: [] })
      : jsonResponse(200, { fileEntry: { id: 'R', name: '根', dir: true } })
  }
  const client = createClient({
    secret: COOKIE_HEADER, settings: { requestIntervalMs: 300 }, fetchImpl, throttle,
  })
  // Deliberately not awaited one by one: the gate must serialise them itself.
  await Promise.all([client.getByPath('/'), client.listChildren('D-1')])
  assert.deepEqual(starts, [0, 300], '第二次请求必须排到 300ms 之后')
  assert.deepEqual(sleeps, [300], '第一次不用等，第二次等满一个间隔')
})

test('节流：间隔跟着设置走（500ms）', async () => {
  let clock = 0
  const sleeps = []
  const throttle = createThrottle({
    intervalOf: () => 500,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
  })
  const fetchImpl = async () => jsonResponse(200, { fileEntry: { id: 'R', name: '根', dir: true } })
  const client = createClient({
    secret: COOKIE_HEADER, settings: { requestIntervalMs: 500 }, fetchImpl, throttle,
  })
  await client.getByPath('/')
  await client.getByPath('/')
  assert.deepEqual(sleeps, [500])
})

test('401：错误码 http-401、提示 cookie 过期，消息里没有 cookie 值', async () => {
  const client = quietClient(fakeFetch(() => jsonResponse(401, { error: 'invalid cstk' })))
  await assert.rejects(() => client.getByPath('/'), (error) => {
    assert.ok(error instanceof YoudaoError)
    assert.equal(error.code, 'http-401')
    assert.match(error.message, /HTTP 401/)
    assert.match(error.hint, /过期/)
    assert.ok(!error.message.includes(CSTK), '消息里不许出现 cstk 值')
    assert.ok(!String(error.url).includes(CSTK), 'URL 字段也要脱敏')
    return true
  })
})

test('登录页 HTML：识别成 auth-expired，而不是把 HTML 当正文', async () => {
  const html = '<!DOCTYPE html><html><head><title>Login</title></head><body>请登录</body></html>'
  const client = quietClient(fakeFetch(() => jsonResponse(200, html)))
  await assert.rejects(() => client.getByPath('/'), (error) => {
    assert.equal(error.code, 'auth-expired')
    assert.match(error.message, /登录页/)
    return true
  })
})

test('网络错误：消息脱敏（fetch 把带 cstk 的 URL 塞进错误里）', async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error(`connect ECONNREFUSED https://note.youdao.com/yws?cstk=${CSTK}`)
  })
  await assert.rejects(() => quietClient(fetchImpl).getByPath('/'), (error) => {
    assert.equal(error.code, 'network')
    assert.ok(!error.message.includes(CSTK), '错误必须脱敏')
    assert.match(error.message, /\*\*\*\*/)
    return true
  })
})

test('push：success=false 的 200 响应必须抛错，不能当成功', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, JSON.stringify({ success: false, error: 'quota exceeded' })))
  const client = quietClient(fetchImpl)
  await assert.rejects(() => client.push({ fileId: 'N1', parentId: 'D1', name: 'a.md', bodyString: 'x' }), (error) => {
    assert.equal(error.code, 'invalid-response')
    assert.match(error.message, /被拒绝/)
    return true
  })
})

test('push：表单字段齐全（cstk / req_from / rootVersion / domain / 时间）', async () => {
  const fetchImpl = fakeFetch(() => jsonResponse(200, JSON.stringify({ success: true })))
  const client = quietClient(fetchImpl)
  await client.push({
    fileId: 'N1', parentId: 'D1', name: 'a.md', domain: 1, bodyString: '你好',
    createTime: 111, modifyTime: 222, reqFrom: 'create',
  })
  const url = new URL(fetchImpl.calls[0].url)
  assert.equal(url.searchParams.get('method'), 'push')
  assert.equal(url.searchParams.get('cstk'), CSTK)
  const form = new URLSearchParams(fetchImpl.calls[0].init.body)
  assert.equal(form.get('fileId'), 'N1')
  assert.equal(form.get('parentId'), 'D1')
  assert.equal(form.get('name'), 'a.md')
  assert.equal(form.get('domain'), '1')
  assert.equal(form.get('rootVersion'), '-1')
  assert.equal(form.get('req_from'), 'create')
  assert.equal(form.get('bodyString'), '你好')
  assert.equal(form.get('createTime'), '111')
  assert.equal(form.get('modifyTime'), '222')
  assert.equal(form.get('cstk'), CSTK)
  assert.ok(form.get('transactionId'), '必须带 transactionId')
  assert.equal(fetchImpl.calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8')
})
