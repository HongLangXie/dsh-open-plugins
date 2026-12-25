/**
 * Account tools: auth_set / auth_status / auth_clear / configure / status.
 *
 * Two things are pinned here beyond "it works":
 *   - the cookie only ever becomes a credential record, never a tool result;
 *   - a status/probe failure is *reported*, not thrown, so the model can see
 *     "configured but expired" instead of a bare stack.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readSettingsFile, settingsFile } from '../src/settings.js'
import { TOOL_NAMES } from '../src/tools.js'
import {
  COOKIE_HEADER, CSTK, LOGIN, SESS, callTool, fakeCredentials, fakeFetch, fakeYoudaoServer,
  jsonResponse, makeHarness, makeTempHome,
} from './helpers.mjs'

/** A harness whose credential store already holds the fixture cookie. */
async function withCookie(options = {}) {
  const dshHome = options.dshHome ?? await makeTempHome()
  const credentials = options.credentials ?? fakeCredentials()
  await credentials.modifyRecord('youdao/cookie', () => ({ kind: 'api-key', key: COOKIE_HEADER }))
  const harness = makeHarness({ ...options, dshHome, credentials })
  return { dshHome, credentials, harness }
}

test('注册全部工具，dispose 后全部撤销', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  assert.deepEqual([...harness.tools.keys()].sort(), [...TOOL_NAMES].sort())
  assert.equal(harness.tools.size, TOOL_NAMES.length)
  assert.equal(harness.tools.size, 18, '九个 cookie/维护 + 五个本地只读 + 两个会话 + 两个桥')
  harness.dispose()
  assert.equal(harness.tools.size, 0)
})

test('假 ctx 模拟 cordis 的 inject 规则：未声明的服务直接抛错', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  assert.throws(() => harness.ctx.credentials, /without inject/, '插件不许用 ctx.credentials 当软依赖')
  // 但 ctx.get('credentials') 是合法路径。
  assert.ok(harness.ctx.get('credentials'))
})

test('youdao_auth_set：存进凭据服务，形状只有 kind+key，回包不含值', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  const result = await callTool(harness, 'youdao_auth_set', {
    cookie: `YNOTE_SESS=${SESS}; YNOTE_LOGIN=${LOGIN}; YNOTE_CSTK=${CSTK}`,
    confirm: true,
  })
  assert.equal(result.ok, true)
  assert.equal(result.configured, true)
  assert.deepEqual(result.names, ['YNOTE_CSTK', 'YNOTE_LOGIN', 'YNOTE_SESS'])
  assert.equal(result.login, 'me@example.com')
  assert.deepEqual(harness.credentials.records.get('youdao/cookie'), { kind: 'api-key', key: COOKIE_HEADER })
  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes(CSTK), '回包里不许出现 cookie 值')
  assert.ok(!serialized.includes(SESS))
})

test('youdao_auth_set：缺 confirm 直接拒绝，且没写记录', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  await assert.rejects(
    () => callTool(harness, 'youdao_auth_set', { cookie: COOKIE_HEADER }),
    /confirm/,
  )
  assert.equal(harness.credentials.records.size, 0)
})

test('youdao_auth_set：缺 YNOTE_CSTK 报错并说清去哪取', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  await assert.rejects(
    () => callTool(harness, 'youdao_auth_set', { cookie: `YNOTE_SESS=${SESS}`, confirm: true }),
    (error) => {
      assert.match(error.message, /YNOTE_CSTK/)
      assert.match(error.message, /F12/)
      assert.ok(!error.message.includes(SESS))
      return true
    },
  )
  assert.equal(harness.credentials.records.size, 0)
})

test('youdao_auth_status：没配 cookie 时不发请求，只说怎么配', async () => {
  const dshHome = await makeTempHome()
  const fetchImpl = fakeFetch(() => jsonResponse(200, {}))
  const harness = makeHarness({ dshHome, fetchImpl })
  const result = await callTool(harness, 'youdao_auth_status', {})
  assert.equal(result.configured, false)
  assert.equal(result.ok, false)
  assert.match(result.reason, /youdao_auth_set/)
  assert.equal(fetchImpl.count(), 0)
})

test('youdao_auth_status：探活成功给出根目录 id 与登录名，不出现 cookie 值', async () => {
  const dshHome = await makeTempHome()
  const server = fakeYoudaoServer()
  const { harness } = await withCookie({ dshHome, fetchImpl: server.fetchImpl })
  const result = await callTool(harness, 'youdao_auth_status', {})
  assert.equal(result.ok, true)
  assert.equal(result.rootId, server.rootId)
  assert.equal(result.rootName, '根目录')
  assert.equal(result.login, 'me@example.com')
  assert.ok(!JSON.stringify(result).includes(CSTK))
})

test('youdao_auth_status：cookie 过期时 ok=false 并给出原因（脱敏）', async () => {
  const dshHome = await makeTempHome()
  const server = fakeYoudaoServer({ cstk: 'CSTK-THE-REAL-ONE-999' })
  const { harness } = await withCookie({ dshHome, fetchImpl: server.fetchImpl })
  const result = await callTool(harness, 'youdao_auth_status', {})
  assert.equal(result.configured, true)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'http-401')
  assert.match(result.reason, /过期/)
  assert.ok(!JSON.stringify(result).includes(CSTK), '原因里不许出现 cookie 值')
})

test('youdao_auth_clear：缺 confirm 拒绝；给了就真的清掉', async () => {
  const { credentials, harness } = await withCookie({})
  await assert.rejects(() => callTool(harness, 'youdao_auth_clear', {}), /confirm/)
  assert.equal(credentials.records.size, 1)
  const result = await callTool(harness, 'youdao_auth_clear', { confirm: true })
  assert.equal(result.ok, true)
  assert.equal(result.configured, false)
  assert.equal(credentials.records.size, 0)
})

test('youdao_configure：关只读必须 confirm，关掉后写进设置文件', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  await assert.rejects(
    () => callTool(harness, 'youdao_configure', { readOnly: false }),
    /confirm/,
  )
  assert.equal((await readSettingsFile(dshHome)).readOnly, true, '没确认就不许关')

  const result = await callTool(harness, 'youdao_configure', { readOnly: false, confirm: true })
  assert.equal(result.readOnly, false)
  assert.equal(result.settingsFile, settingsFile(dshHome))
  assert.equal((await readSettingsFile(dshHome)).readOnly, false)
})

test('youdao_configure：越界值被抬进合法区间，cookie 只报布尔', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  const result = await callTool(harness, 'youdao_configure', {
    requestIntervalMs: 50, maxReadChars: 5, timeoutMs: 100,
  })
  assert.equal(result.requestIntervalMs, 300, '低于 300ms 会被抬到下限')
  assert.equal(result.maxReadChars, 20000, '低于下限用默认')
  assert.equal(result.timeoutMs, 30000, '低于 1s 用默认')
  assert.equal(result.cookie.configured, false)
  assert.equal(result.readOnly, true)
})

test('youdao_status：给出路径与布尔，最近错误脱敏', async () => {
  const dshHome = await makeTempHome()
  const { credentials, harness } = await withCookie({ dshHome })
  const clean = await callTool(harness, 'youdao_status', {})
  assert.equal(clean.dshHome, dshHome)
  assert.equal(clean.settingsFile, settingsFile(dshHome))
  assert.equal(clean.credentialsAvailable, true)
  assert.equal(clean.cookieConfigured, true)
  assert.equal(clean.hasError, false)
  assert.equal(clean.lastError.message, '')
  assert.equal(clean.readOnly, true)
  assert.ok(!JSON.stringify(clean).includes(CSTK))

  // 一次失败请求把 lastError 记下来（并且必须是脱敏后的）。
  const failing = makeHarness({
    dshHome,
    credentials,
    fetchImpl: fakeFetch(() => jsonResponse(401, { error: 'invalid cstk' })),
  })
  await assert.rejects(() => callTool(failing, 'youdao_list', {}))
  const after = await callTool(failing, 'youdao_status', {})
  assert.equal(after.hasError, true)
  assert.equal(after.lastError.code, 'http-401')
  assert.match(after.lastError.message, /\*\*\*\*|HTTP 401/)
  assert.ok(!JSON.stringify(after).includes(CSTK))
})
