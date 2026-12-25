/**
 * Unit tests for the settings page's host half (`src/panel-service.js`).
 *
 * Everything is fake on purpose: no socket is opened, no browser is started and
 * no real `~/.dsh` is touched.
 *
 *   - the bridge is a `fetch` stub answering `/api/status` and `/api/command`;
 *   - `spawn` is a stand-in that records `(exe, args, options)` and returns an
 *     object with `unref()`;
 *   - the clock is a counter, so "poll for 15 seconds" finishes instantly.
 *
 * Two invariants get their own assertions because getting them wrong is silent
 * and expensive: a returned value never contains the stored password, and
 * `checkLogin` never carries the session-cookie name back to the page.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createPanelService, PANEL_METHODS } from '../src/panel-service.js'
import { autofillBody, loginProbeBody, panelExpression } from '../src/panel-scripts.js'
import { ACCOUNT_CREDENTIAL_KEY } from '../src/account.js'
import { writeSettingsFile } from '../src/settings.js'
import {
  assertLossless, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse, makeTempHome,
} from './helpers.mjs'

/** A credentials stub that also records which keys were deleted. */
function spyCredentials() {
  const base = fakeCredentials()
  const deleted = []
  return {
    records: base.records,
    deleted,
    readRecord: (key) => base.readRecord(key),
    modifyRecord: (key, mutate) => base.modifyRecord(key, mutate),
    async deleteRecord(key) {
      deleted.push(key)
      return base.deleteRecord(key)
    },
    describeRecord: (key) => base.describeRecord(key),
  }
}

function panelCtx(credentials) {
  return cordisLikeCtx({ credentials, logger: { info() {} } })
}

/** A host context with no credentials service at all (soft dependency). */
function panelCtxWithoutCredentials() {
  return cordisLikeCtx({ logger: { info() {} } })
}

/** Deterministic clock: `sleep` just moves it forward. */
function fakeClock(start = 1_700_000_000_000) {
  const box = { ms: start }
  return {
    box,
    now: () => box.ms,
    sleep: async (ms) => { box.ms += ms },
  }
}

/**
 * The local browser-control bridge, as the plugin sees it over loopback HTTP.
 *
 * @param {{ reachable?: boolean, extensionConnected?: boolean, probe?: object,
 *   autofill?: object }} [options]
 */
function fakeBridge(options = {}) {
  const state = {
    reachable: options.reachable !== false,
    extensionConnected: options.extensionConnected !== false,
    probe: options.probe ?? { ok: true, loggedIn: true, rootId: 'ROOT-ID-0001', username: 'me@example.com', error: '' },
    autofill: options.autofill ?? { ok: true, autofilled: true, userFilled: true, passFilled: true, reason: '' },
    commands: [],
  }
  const fetchImpl = fakeFetch(async (url, init = {}) => {
    if (String(url).endsWith('/api/status')) {
      if (!state.reachable) throw new Error('connect ECONNREFUSED 127.0.0.1:9777')
      return jsonResponse(200, {
        ok: true, port: 9777, listening: true, extensionConnected: state.extensionConnected,
        protocolCompatible: true, disabled: false,
      })
    }
    if (String(url).endsWith('/api/command')) {
      const body = JSON.parse(String(init.body ?? '{}'))
      state.commands.push(body)
      if (body.command === 'nav') return jsonResponse(200, { ok: true, result: { tabId: 1 } })
      if (body.command === 'eval') {
        const expression = String(body.params?.expression ?? '')
        // The autofill script is the only one that carries the password literal.
        const value = expression.includes('wantedPass') ? state.autofill : state.probe
        return jsonResponse(200, { ok: true, result: { value } })
      }
      return jsonResponse(400, { ok: false, error: `unknown command ${body.command}` })
    }
    return jsonResponse(404, { ok: false, error: 'not found' })
  })
  return { fetchImpl, state }
}

/** A `fetch` that is never even called (bridge disabled) and fails if it is. */
function forbiddenFetch() {
  const calls = []
  const impl = async (url) => { calls.push(String(url)); throw new Error('bridge should not be contacted') }
  impl.calls = calls
  return impl
}

/** An unstartable bridge: every request is refused. */
function deadBridgeFetch() {
  return fakeFetch(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9777') })
}

function fakeSpawn() {
  const calls = []
  const spawn = (exe, args, options) => {
    const record = { exe, args, options, unrefCalled: false, listeners: [] }
    calls.push(record)
    return {
      on: (event, handler) => { record.listeners.push(event) },
      unref: () => { record.unrefCalled = true },
    }
  }
  spawn.calls = calls
  return spawn
}

/** Every string inside a value, flattened - for "does it leak X?" assertions. */
function stringsOf(value) {
  const out = []
  const walk = (node) => {
    if (typeof node === 'string') out.push(node)
    else if (Array.isArray(node)) node.forEach(walk)
    else if (node && typeof node === 'object') Object.values(node).forEach(walk)
  }
  walk(value)
  return out
}

function assertNoSecretLeak(value, secrets, label) {
  const joined = stringsOf(value).join('\n')
  for (const secret of secrets) {
    assert.ok(!joined.includes(secret), `${label} 不能包含秘密片段 ${secret}`)
  }
}

// --------------------------------------------------------------------- status

test('status：桥不可达时如实返回 reachable=false，且不抛', async () => {
  const dshHome = await makeTempHome()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.status(), 'status')
  assert.equal(value.bridge.reachable, false)
  assert.equal(value.bridge.extensionConnected, false)
  assert.equal(value.bridge.port, 9777)
  assert.equal(value.login.loggedIn, false)
  assert.equal(value.login.checkedAt, '')
  assert.deepEqual(value.account, { username: '', hasPassword: false })
  assert.deepEqual(value.settings, { bridgeEnabled: true })
  assertNoSecretLeak(value, ['YNOTE_CSTK', 'YNOTE_SESS'], 'status')
})

test('status：桥可达时报告端口与扩展状态，且绝不回密码', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const bridge = fakeBridge()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: bridge.fetchImpl })
  await writeSettingsFile(dshHome, { accountUsername: 'me@example.com' })
  await credentials.modifyRecord(ACCOUNT_CREDENTIAL_KEY, () => ({ kind: 'api-key', key: 'p@ssw0rd' }))
  const value = assertLossless(await service.status(), 'status')
  assert.equal(value.bridge.reachable, true)
  assert.equal(value.bridge.extensionConnected, true)
  assert.equal(value.bridge.port, 9777)
  assert.deepEqual(value.account, { username: 'me@example.com', hasPassword: true })
  // Only the boolean: not the value, not a prefix of it.
  assertNoSecretLeak(value, ['p@ssw0rd'], 'status')
})

test('status：bridgeEnabled=false 时一次请求都不发', async () => {
  const dshHome = await makeTempHome()
  await writeSettingsFile(dshHome, { bridgeEnabled: false })
  const fetchImpl = forbiddenFetch()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl })
  const value = assertLossless(await service.status(), 'status')
  assert.equal(value.bridge.reachable, false)
  assert.deepEqual(value.settings, { bridgeEnabled: false })
  assert.equal(fetchImpl.calls.length, 0, '关掉会话模式就不该去问桥')
})

test('status：没有凭据服务也不抛（软依赖）', async () => {
  const dshHome = await makeTempHome()
  const service = createPanelService({ ctx: panelCtxWithoutCredentials(), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.status(), 'status')
  assert.deepEqual(value.account, { username: '', hasPassword: false })
})

// ------------------------------------------------------------------ checkLogin

test('checkLogin：未登录时 loggedIn=false，且返回值里没有会话 cookie 的名字', async () => {
  const dshHome = await makeTempHome()
  const bridge = fakeBridge({
    probe: { ok: false, loggedIn: false, rootId: '', username: '', error: '这个页面还没有登录会话：先登录一次（扫码/验证码），再点「检测登录」' },
  })
  const clock = fakeClock()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: bridge.fetchImpl, now: clock.now })
  const value = assertLossless(await service.checkLogin(), 'checkLogin')
  assert.equal(value.loggedIn, false)
  assert.equal(value.rootId, '')
  assert.equal(value.username, '')
  assert.match(value.error, /登录/)
  assert.deepEqual(Object.keys(value).sort(), ['error', 'loggedIn', 'rootId', 'username'])
  assertNoSecretLeak(value, ['YNOTE_CSTK', 'YNOTE_SESS', 'YNOTE_LOGIN'], 'checkLogin')
  // It navigated the dedicated window, then asked in the page.
  assert.deepEqual(bridge.state.commands.map((command) => command.command), ['nav', 'eval'])
  assert.equal(bridge.state.commands[0].params.url, 'https://note.youdao.com/')
})

test('checkLogin：已登录时给出 rootId 与账号名，并把状态缓存给 status', async () => {
  const dshHome = await makeTempHome()
  const bridge = fakeBridge()
  const clock = fakeClock()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: bridge.fetchImpl, now: clock.now })
  const value = assertLossless(await service.checkLogin(), 'checkLogin')
  assert.equal(value.loggedIn, true)
  assert.equal(value.username, 'me@example.com')
  assert.equal(value.rootId, 'ROOT-ID-0001')
  const status = assertLossless(await service.status(), 'status')
  assert.equal(status.login.loggedIn, true)
  assert.equal(status.login.username, 'me@example.com')
  assert.equal(status.login.checkedAt, '2023-11-14T22:13:20.000Z')
})

test('checkLogin：桥不可达时是数据不是异常（error 里说清原因）', async () => {
  const dshHome = await makeTempHome()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.checkLogin(), 'checkLogin')
  assert.equal(value.loggedIn, false)
  assert.match(value.error, /桥|连不上/)
})

test('checkLogin：桥通但扩展没接上也如实报（不假装未登录）', async () => {
  const dshHome = await makeTempHome()
  const bridge = fakeBridge({ extensionConnected: false })
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: bridge.fetchImpl })
  const value = assertLossless(await service.checkLogin(), 'checkLogin')
  assert.equal(value.loggedIn, false)
  assert.match(value.error, /扩展/)
  assert.equal(bridge.state.commands.length, 0, '扩展没连上就别发命令')
})

// ----------------------------------------------------------------- saveAccount

test('saveAccount：账号进设置文件、密码进凭据服务，两者都不回显密码', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.saveAccount({ username: '  me@example.com  ', password: 'p@ssw0rd' }), 'saveAccount')
  assert.deepEqual(value.account, { username: 'me@example.com', hasPassword: true })
  assert.match(value.message, /已保存/)
  assert.deepEqual(credentials.records.get(ACCOUNT_CREDENTIAL_KEY), { kind: 'api-key', key: 'p@ssw0rd' })
  assertNoSecretLeak(value, ['p@ssw0rd'], 'saveAccount')
  const status = assertLossless(await service.status(), 'status')
  assert.equal(status.account.username, 'me@example.com')
  assert.equal(status.account.hasPassword, true)
})

test('saveAccount：空密码不动已存的密码（清空不等于清除）', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  await service.saveAccount({ username: 'me@example.com', password: 'p@ssw0rd' })
  const value = assertLossless(await service.saveAccount({ username: 'other@example.com', password: '' }), 'saveAccount')
  assert.equal(credentials.records.get(ACCOUNT_CREDENTIAL_KEY).key, 'p@ssw0rd', '空密码不能把已存的密码擦掉')
  assert.deepEqual(value.account, { username: 'other@example.com', hasPassword: true })
  assert.match(value.message, /保持不变/)
})

test('saveAccount：从没存过密码时如实说“密码还没保存”', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.saveAccount({ username: 'me@example.com', password: '   ' }), 'saveAccount')
  assert.deepEqual(value.account, { username: 'me@example.com', hasPassword: false })
  assert.match(value.message, /密码还没保存/)
  assert.equal(credentials.records.has(ACCOUNT_CREDENTIAL_KEY), false)
})

test('saveAccount：只有空白的密码被当成“不改”，显式写空串也拒绝落库', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.saveAccount({ username: 'me@example.com', password: '\n\t ' }), 'saveAccount')
  assert.equal(value.account.hasPassword, false)
  assert.equal(credentials.records.size, 0)
})

test('saveAccount：没有凭据服务时带 code 抛错（密码无处存放）', async () => {
  const dshHome = await makeTempHome()
  const service = createPanelService({ ctx: panelCtxWithoutCredentials(), dshHome, fetchImpl: deadBridgeFetch() })
  await assert.rejects(
    () => service.saveAccount({ username: 'me@example.com', password: 'p@ssw0rd' }),
    (error) => {
      assert.equal(error.code, 'account-failed')
      assert.match(error.message, /credentials/)
      return true
    },
  )
})

// ----------------------------------------------------------------- clearAccount

test('clearAccount：删凭据记录、清设置里的账号名', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  await service.saveAccount({ username: 'me@example.com', password: 'p@ssw0rd' })
  const value = assertLossless(await service.clearAccount(), 'clearAccount')
  assert.deepEqual(credentials.deleted, [ACCOUNT_CREDENTIAL_KEY])
  assert.equal(credentials.records.has(ACCOUNT_CREDENTIAL_KEY), false)
  assert.deepEqual(value.account, { username: '', hasPassword: false })
  const status = assertLossless(await service.status(), 'status')
  assert.equal(status.account.username, '')
  assert.equal(status.account.hasPassword, false)
})

test('clearAccount：本来就没存时也说清（不假装做过什么）', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const service = createPanelService({ ctx: panelCtx(credentials), dshHome, fetchImpl: deadBridgeFetch() })
  const value = assertLossless(await service.clearAccount(), 'clearAccount')
  assert.match(value.message, /本来就没存/)
  assert.deepEqual(credentials.deleted, [])
})

// ------------------------------------------------------------------- openLogin

test('openLogin：桥不可达时尝试启动带扩展的 Edge 一次，消息里说清要本人完成验证', async () => {
  const dshHome = await makeTempHome()
  const spawn = fakeSpawn()
  const clock = fakeClock()
  const service = createPanelService({
    ctx: panelCtx(spyCredentials()),
    dshHome,
    fetchImpl: deadBridgeFetch(),
    spawnImpl: spawn,
    existsImpl: () => true,
    platform: 'win32',
    now: clock.now,
    sleep: clock.sleep,
  })
  const started = clock.box.ms
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(spawn.calls.length, 1, '桥不可达时应该尝试拉起一次 Edge')
  const call = spawn.calls[0]
  assert.equal(call.exe, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
  const userDataDir = call.args.find((arg) => arg.startsWith('--user-data-dir='))
  const loadExtension = call.args.find((arg) => arg.startsWith('--load-extension='))
  assert.ok(userDataDir, '参数里必须有 --user-data-dir（固定 profile 才能保留登录态）')
  assert.match(userDataDir, /edge-dsh-profile$/)
  assert.ok(loadExtension, '参数里必须有 --load-extension（不带扩展就点不了页面）')
  assert.match(loadExtension, /browser-control-extension[\\/]extension$/)
  assert.ok(call.args.includes('--no-first-run'))
  assert.ok(call.args.includes('--no-default-browser-check'))
  // Detached + ignored stdio: the window must outlive this host, and nothing may
  // pipe through it; no existing Edge process may be touched.
  assert.equal(call.options.detached, true)
  assert.equal(call.options.stdio, 'ignore')
  assert.equal(call.unrefCalled, true, '必须 unref，否则宿主退出会带着浏览器')
  assert.equal(call.listeners.includes('error'), true, 'detached 子进程的 error 必须有监听，否则会冒成未捕获异常')

  assert.equal(value.ok, false)
  assert.equal(value.bridgeReady, false)
  assert.equal(value.autofilled, false)
  assert.equal(value.launched, true)
  assert.equal(value.url, 'https://note.youdao.com/')
  assert.match(value.message, /完成验证/, 'message 要让使用者知道验证码/扫码要他自己做')
  assert.match(value.message, /检测登录/)
  assert.ok(value.hint.length > 0, '桥没连上要给一句可操作的排障话')
  assert.ok(clock.box.ms - started >= 15_000, '应该等满 15 秒的轮询预算再放弃')
})

test('openLogin：桥在跑但扩展没接上时也会拉一次窗口（重启后的常态）', async () => {
  const dshHome = await makeTempHome()
  const bridge = fakeBridge({ extensionConnected: false })
  const spawn = fakeSpawn()
  const clock = fakeClock()
  const service = createPanelService({
    ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: bridge.fetchImpl,
    spawnImpl: spawn, existsImpl: () => true, platform: 'win32',
    now: clock.now, sleep: clock.sleep,
  })
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(spawn.calls.length, 1, '桥起来了但没有扩展 = 没有可用的窗口，应该拉一个')
  assert.equal(value.ok, false)
  assert.equal(value.launched, true)
  assert.equal(value.bridgeReady, false)
  assert.equal(value.extensionConnected, false)
  assert.match(value.message, /扩展还没接上桥/)
  assert.match(value.message, /完成验证/)
  // 桥在跑但没人接命令：一条命令都不要发。
  assert.equal(bridge.state.commands.length, 0)
})

test('openLogin：不是 Windows / 找不到 Edge 时不 launch，而是给出可操作的话', async () => {
  const dshHome = await makeTempHome()
  const spawn = fakeSpawn()
  const clock = fakeClock()
  const service = createPanelService({
    ctx: panelCtx(spyCredentials()),
    dshHome,
    fetchImpl: deadBridgeFetch(),
    spawnImpl: spawn,
    existsImpl: () => false,
    platform: 'linux',
    now: clock.now,
    sleep: clock.sleep,
  })
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(spawn.calls.length, 0)
  assert.equal(value.launched, false)
  assert.equal(value.ok, false)
  assert.match(value.message, /Edge|浏览器/)
  assert.match(value.hint, /9777|扩展/)
})

test('openLogin：桥就绪时导航到 note.youdao.com，没存账号就只等人登录', async () => {
  const dshHome = await makeTempHome()
  const bridge = fakeBridge()
  const spawn = fakeSpawn()
  const service = createPanelService({
    ctx: panelCtx(spyCredentials()), dshHome, fetchImpl: bridge.fetchImpl,
    spawnImpl: spawn, existsImpl: () => true, platform: 'win32',
  })
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(value.ok, true)
  assert.equal(value.bridgeReady, true)
  assert.equal(value.autofilled, false)
  assert.equal(spawn.calls.length, 0, '桥已经在跑，就不该再拉一个窗口')
  assert.deepEqual(bridge.state.commands.map((command) => command.command), ['nav'], '没存账号密码就只导航，不填表')
  assert.equal(bridge.state.commands[0].params.url, 'https://note.youdao.com/')
  assert.match(value.message, /完成验证/)
  assert.match(value.message, /检测登录/)
})

test('openLogin：存了账号密码就用它们填表（只填不点登录），返回值里没有密码', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const bridge = fakeBridge()
  const service = createPanelService({
    ctx: panelCtx(credentials), dshHome, fetchImpl: bridge.fetchImpl,
    spawnImpl: fakeSpawn(), existsImpl: () => true, platform: 'win32',
  })
  await service.saveAccount({ username: 'me@example.com', password: 'p@ssw0rd' })
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(value.ok, true)
  assert.equal(value.autofilled, true)
  assert.match(value.message, /自动填好/)
  assert.deepEqual(bridge.state.commands.map((command) => command.command), ['nav', 'eval'])
  const expression = bridge.state.commands[1].params.expression
  // The password *does* reach the page (that is the point of autofill)...
  assert.ok(expression.includes('p@ssw0rd'), '自动填表必须把密码送进页面')
  // ...but it never comes back, and nothing here clicks the login button.
  assertNoSecretLeak(value, ['p@ssw0rd'], 'openLogin')
  assert.ok(!/\.click\s*\(/.test(expression), '脚本不许点登录按钮')
})

test('openLogin：自动填表失败只记 autofilled:false，不让按钮整体失败', async () => {
  const dshHome = await makeTempHome()
  const credentials = spyCredentials()
  const bridge = fakeBridge({ autofill: { ok: false, autofilled: false, userFilled: false, passFilled: false, reason: '没找到输入框' } })
  const service = createPanelService({
    ctx: panelCtx(credentials), dshHome, fetchImpl: bridge.fetchImpl,
    spawnImpl: fakeSpawn(), existsImpl: () => true, platform: 'win32',
  })
  await service.saveAccount({ username: 'me@example.com', password: 'p@ssw0rd' })
  const value = assertLossless(await service.openLogin(), 'openLogin')
  assert.equal(value.ok, true)
  assert.equal(value.autofilled, false)
  assert.match(value.message, /请登录并完成验证/)
})

// ------------------------------------------------------------ restartBridgeHint

test('restartBridgeHint：只给一句话，不发请求', async () => {
  const dshHome = await makeTempHome()
  const fetchImpl = forbiddenFetch()
  const service = createPanelService({ ctx: panelCtx(spyCredentials()), dshHome, fetchImpl })
  const value = assertLossless(await service.restartBridgeHint(), 'restartBridgeHint')
  assert.equal(typeof value.message, 'string')
  assert.match(value.message, /9777/)
  assert.equal(fetchImpl.calls.length, 0)
})

test('面板方法表：六个方法与参数和文档一致', () => {
  assert.deepEqual([...PANEL_METHODS], [
    'status', 'saveAccount', 'clearAccount', 'openLogin', 'checkLogin', 'restartBridgeHint',
  ])
})

// --------------------------------------------------------------- page scripts

test('页面脚本：两段脚本都能编译，用户输入按 JSON 字面量注入（不可拼接）', () => {
  assert.doesNotThrow(() => new Function(panelExpression(loginProbeBody())), '登录探测脚本必须能编译')
  assert.doesNotThrow(() => new Function(panelExpression(autofillBody('me@example.com', 'secret-1'))), '填表脚本必须能编译')

  // 引号、反斜杠、反引号、</script>：任何手拼字符串都会在这里露出破绽。
  const nastyUser = 'a"b\'c\\d</script>`${x}`'
  const nastyPass = 'p"w\\d`${y}`'
  const expression = panelExpression(autofillBody(nastyUser, nastyPass))
  assert.doesNotThrow(() => new Function(expression))
  assert.ok(expression.includes(JSON.stringify(nastyUser)), '账号必须是 JSON.stringify 的结果')
  assert.ok(expression.includes(JSON.stringify(nastyPass)), '密码必须是 JSON.stringify 的结果')
})
