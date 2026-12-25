/**
 * 宿主半边（`src/panel.js`）的测试。
 *
 * 2026-11-19 起设置页已移除（使用者判定"设置里没有操作入口、不该放状态报表"），
 * 所以宿主半边只剩两个方法：`summary`（会话头部 chip 的单会话摘要）与 `note`（诊断日志）。
 * 整库快照 `status` 与台账 `ledger` 随设置页一并删除，明细改由两个只读工具给出。
 *
 * 钉死这几件"坏了会静默"的事：
 *   1. `summary` 只读**一个**会话、不扫全库；`sessionId` 不合法直接拒；
 *   2. 依赖缺失 / 抛错都回**信封**，绝不把异常抛过界；
 *   3. 跨边界的一切都是**无损 JSON**（`undefined` / `NaN` / `Date` / 函数都不许原样过去）；
 *   4. 宿主与客户端两边的描述符**一一对应**（跨文件契约，直接从 `client.js` 里读出来比）；
 *   5. `provide` 出去的服务带网关要求的 `typertRemote` 绑定（缺了 chip 永远不出现）。
 *
 * 跑：node --test test/panel.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  PANEL_NAMESPACE,
  PANEL_PACKAGE,
  bindPanelService,
  createPanelService,
  panelInvocations,
  registerPanel,
} from '../src/panel.js'

const CLIENT_SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 一个会话摘要（`index.js` 的 `summarizeSession()` 的形状：五态计数 + 时间 + 两个开关）。 */
const sessionSummary = (over = {}) => ({
  sessionId: 'session-aaaa1111bbbb',
  counts: { running: 1, idle: 2, finished: 3, lost: 4, unknown: 5, total: 15 },
  generatedAt: '2026-10-21T02:00:00.000Z',
  ok: true,
  problem: null,
  livenessAvailable: true,
  dirsAvailable: true,
  ...over,
})
/** 无损 JSON：往返后必须相等，且序列化结果里不许出现 `undefined`。 */
function assertLossless(value, path = 'value') {
  const json = JSON.stringify(value)
  assert.ok(!json.includes('undefined'), `${path} 的 JSON 里不该出现 undefined`)
  assert.deepEqual(JSON.parse(json), value, `${path} 必须无损（JSON 往返后相等）`)
}

/**
 * 网关要求的最小绑定（`@deepseek-ai/dsh-api-gateway`：`validateBinding()` :1698 /
 * `readBinding()` :1707，在业务方法之前 :1194 调用）：`typertRemote` 必须指回被提供的对象，
 * `serviceKey` / `namespace` 与命名空间一致。缺了它每次调用都在方法执行前被拒。
 */
function assertGatewayBinding(service) {
  const binding = service.typertRemote
  assert.ok(binding, '服务必须带 typertRemote 绑定（否则网关回 gateway/binding-invalid）')
  assert.equal(binding.service, service, 'binding.service 必须就是被提供的那个对象')
  assert.equal(binding.serviceKey, PANEL_NAMESPACE)
  assert.equal(binding.namespace, PANEL_NAMESPACE)
  assert.ok(Object.isFrozen(binding), '绑定必须是冻结的')
}

/**
 * 把 `client.js` 求值一次并跑 `apply`，只为拿到它提交给 `ctx.remote.$mount` 的描述符。
 * 不渲染组件（那是 client.test.mjs 的事）。
 */
const ReactStub = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

async function mountClient() {
  const loads = []
  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  const fakeRequire = (name) => {
    if (name === 'react') return ReactStub
    throw new Error(`client.js 只准 require 平台种子，不该 require ${name}`)
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', 'console', CLIENT_SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })

  const registration = loads[0]
  const exportsObject = registration.factory(fakeRequire)
  let contribution = null
  exportsObject.apply({
    effect: (fn) => fn(),
    inject: () => {},
    slots: { inject: (_name, fn) => fn(), register: () => () => {} },
    remote: { $mount: async (submitted) => { contribution = submitted; return async () => {} } },
    logger: { info() {} },
  })
  await tick() // $mount 是异步提交的
  return { registration, exportsObject, contribution }
}

test('panelInvocations：两个只读方法（summary / note），契约字段固定', () => {
  const invocations = panelInvocations()
  assert.deepEqual(invocations.map((item) => item.method), ['summary', 'note'])
  for (const descriptor of invocations) {
    assert.equal(descriptor.service, PANEL_NAMESPACE)
    assert.equal(descriptor.namespace, PANEL_NAMESPACE)
    assert.equal(descriptor.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${descriptor.method}`)
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧用 src-json')
    assert.deepEqual(descriptor.parameters.map((parameter) => parameter.name), ['request'])
    assert.equal(descriptor.parameters[0].codec.mode, 'src-json')
    assert.ok(Object.isFrozen(descriptor), '描述符必须冻结')
  }
  assert.equal(PANEL_NAMESPACE, 'subagentStatus')
  assert.equal(PANEL_PACKAGE, 'dsh-plugin-subagent-status')
})

test('summary：信封 + 字段齐全；只读一个会话，不顺手扫全库', async () => {
  const calls = { summary: [] }
  const service = createPanelService({
    summary: async (sessionId) => { calls.summary.push(sessionId); return sessionSummary({ sessionId }) },
  })
  const result = await service.summary({ sessionId: 'session-aaaa1111bbbb' })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.summary, ['session-aaaa1111bbbb'], '依赖拿到的是（去空白后的）sessionId')
  assert.equal(calls.summary.length, 1, '一次调用只问一个会话')
  assert.deepEqual(result.value, sessionSummary(), '字段齐全且稳定（客户端按这个形状画 chip）')
  assertLossless(result.value)
  await service.summary({ sessionId: '  session-aaaa1111bbbb  ' })
  assert.equal(calls.summary[1], 'session-aaaa1111bbbb', '去空白后再交给依赖')
})

test('summary：依赖缺失 / 形状不对 / 抛错 → 都是信封，绝不抛过界', async () => {
  const unavailable = { ok: false, error: { code: 'summary-unavailable', message: '摘要依赖没启用' } }
  for (const deps of [{}, { summary: '不是函数' }, { summary: { nope: 1 } }]) {
    assert.deepEqual(await createPanelService(deps).summary({ sessionId: 'session-aaaa1111bbbb' }), unavailable)
  }
  const boom = await createPanelService({ summary: async () => { throw new Error('缓存炸了') } })
    .summary({ sessionId: 'session-aaaa1111bbbb' })
  assert.equal(boom.error.code, 'summary-failed')
  assert.match(boom.error.message, /缓存炸了/)
})

test('summary：sessionId 不是非空字符串 → summary-bad-session，且**不调依赖**', async () => {
  const calls = []
  const badSession = { ok: false, error: { code: 'summary-bad-session', message: 'sessionId 不合法' } }
  const service = createPanelService({ summary: async (sessionId) => { calls.push(sessionId); return sessionSummary({ sessionId }) } })
  for (const junk of ['', '   ', null, undefined, 5, {}, ['session-x'], true]) {
    assert.deepEqual(await service.summary({ sessionId: junk }), badSession, `${JSON.stringify(junk)} 必须被拒`)
  }
  for (const request of [undefined, null]) assert.deepEqual(await service.summary(request), badSession)
  assert.deepEqual(calls, [], 'sessionId 不合法时一次都不该问依赖')
})

test('summary：值是无损 JSON；"没有缓存"时信封仍 ok，value.ok 才是 false', async () => {
  const empty = { ok: false, problem: 'no-cache', livenessAvailable: false, dirsAvailable: false, counts: { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 } }
  const noCache = createPanelService({ summary: async () => sessionSummary(empty) })
  const result = await noCache.summary({ sessionId: 'session-aaaa1111bbbb' })
  assert.equal(result.ok, true, '调用本身成功：chip 要能区分"没有缓存"与"调用失败"')
  assert.deepEqual(result.value, sessionSummary(empty))
  assertLossless(result.value)

  const messy = createPanelService({
    summary: async () => ({
      sessionId: undefined, counts: { running: 1, idle: NaN, finished: undefined, lost: Infinity, unknown: -2, total: undefined },
      generatedAt: undefined, ok: true, problem: undefined, livenessAvailable: undefined, dirsAvailable: 'yes',
      extra: { deep: [undefined, new Date('2026-10-21T03:00:00.000Z')] },
    }),
    now: () => new Date('2026-10-21T02:00:00.000Z'),
  })
  const value = (await messy.summary({ sessionId: 'session-messy' })).value
  assertLossless(value)
  assert.deepEqual(value, {
    sessionId: 'session-messy',
    counts: { running: 1, idle: 0, finished: 0, lost: 0, unknown: 0, total: 1 },
    generatedAt: '2026-10-21T02:00:00.000Z', ok: true, problem: null, livenessAvailable: false, dirsAvailable: false,
  }, '依赖没给的字段写 null / 兜底，多给的字段不跨边界')
})

// `session-<uuid>` 是 chip 的真实传参（以前它让 readCatalogFor 永远 no-cache）；面板不剥前缀，归一只有一处，返回规范 id。
test('summary：`session-<uuid>` 请求原样交给依赖，信封 ok:true，返回规范 id', async () => {
  const uuid = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
  const calls = []
  const service = createPanelService({
    summary: async (sessionId) => { calls.push(sessionId); return sessionSummary({ sessionId: uuid }) },
  })
  const result = await service.summary({ sessionId: `session-${uuid}` })
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [`session-${uuid}`], '依赖收到的是同一种形式（去空白后原样传）')
  assert.equal(result.value.ok, true, '封装层 ok:true，chip 才可能画出来')
  assert.equal(result.value.sessionId, uuid, '返回的 sessionId 是规范 id（裸 uuid）')
  assertLossless(result.value)
})

test('note：信封透传；依赖缺失 / 抛错都是信封，绝不过界', async () => {
  assert.equal((await createPanelService({}).note({ event: 'x' })).error.code, 'note-unavailable')

  const calls = []
  const service = createPanelService({
    note: async (request) => { calls.push(request); return { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 3 } },
  })
  const result = await service.note({ event: 'diag', sessionId: 'session-1', detail: 'why' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 3 })
  assert.deepEqual(calls, [{ event: 'diag', sessionId: 'session-1', detail: 'why' }])

  const boom = await createPanelService({ note: async () => { throw new Error('日志炸了') } }).note({})
  assert.equal(boom.error.code, 'note-failed')
  assert.match(boom.error.message, /日志炸了/)

  const messy = await createPanelService({ note: async () => ({ file: undefined, lines: 'abc' }) }).note({})
  assert.deepEqual(messy.value, { file: null, lines: null }, '形状不对的返回值写成无损 JSON')
})

test('跨文件描述符契约：panelInvocations() 与 client.js 的 REMOTE.descriptors 一一对应', async () => {
  const { registration, exportsObject, contribution } = await mountClient()
  assert.ok(registration, 'client.js 必须用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PANEL_PACKAGE, '工厂 id 必须是包名')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.ok(contribution, '必须向 ctx.remote.$mount 提交贡献项')
  assert.equal(contribution.package, PANEL_PACKAGE)

  const host = panelInvocations()
  const client = contribution.descriptors
  const normalize = (list) => list.map((item) => ({ id: item.id, service: item.service, namespace: item.namespace, method: item.method, params: item.parameters.map((parameter) => parameter.name) }))
  const byMethod = (list) => Object.fromEntries(normalize(list).map((item) => [item.method, item]))
  const hostMethods = normalize(host).map((item) => item.method)
  const clientMethods = normalize(client).map((item) => item.method)
  // 两边都必须正好是 summary / note：多一个就是重新长出了设置页那套东西，少一个 chip 就取不到数。
  assert.deepEqual(clientMethods, hostMethods, '两半方法必须一一对应，不许有单边的漂移')
  assert.deepEqual(byMethod(client), byMethod(host), '客户端描述符必须与宿主 panelInvocations() 完全对应')
  assert.deepEqual([...clientMethods].sort(), ['note', 'summary'], '只有这两个（都是只读）')

  for (const descriptor of client) {
    assert.equal(descriptor.result.mode, 'strict', '客户端 $mount 要求 strict codec')
    assert.equal(typeof descriptor.result.create, 'function', 'strict codec 必须有 create() 工厂')
    assert.equal(typeof descriptor.result.create().parse, 'function')
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function')
    }
  }
})

test('registerPanel：先声明 typert 接口，再 provide 带绑定的服务；服务面只有 summary / note', async () => {
  const state = { injectKeys: null, invocations: null, provided: null, effects: 0, logs: [] }
  const scope = {
    effect: (fn) => { state.effects += 1; return fn() },
    typert: { register: (declaration) => { state.invocations = declaration; return () => {} } },
    reflect: { provide: (namespace, service) => { state.provided = { namespace, service } } },
  }
  const ctx = {
    logger: { info(message) { state.logs.push(String(message)) }, warn() {} },
    inject: (keys, callback) => { state.injectKeys = keys; callback(scope) },
  }

  registerPanel(ctx, {
    dshHome: 'C:/fake/.dsh',
    summary: async (sessionId) => sessionSummary({ sessionId }),
    note: async () => ({ file: 'C:/fake/.dsh/subagent-status/client.log', lines: 1 }),
  })

  assert.deepEqual(state.injectKeys, ['typert'], 'typert 是软依赖，走 ctx.inject')
  assert.equal(state.effects, 1, '注册要挂在 effect 上（卸载时撤销）')
  assert.equal(state.invocations.package, PANEL_PACKAGE)
  assert.equal(state.invocations.face, 'host')
  assert.deepEqual(state.invocations.schemas, [])
  assert.deepEqual(state.invocations.invocations.map((item) => item.method), ['summary', 'note'])
  assert.ok(Object.isFrozen(state.invocations.model), 'model 必须冻结')
  assert.equal(state.provided.namespace, PANEL_NAMESPACE)
  assert.equal(state.logs.length, 1, '挂载要留一行日志')
  assert.match(state.logs[0], /subagent-status/)
  const service = state.provided.service
  assert.deepEqual(Object.keys(service).sort(), ['note', 'summary'], '除这两个只读方法外不给任何动作')
  assertGatewayBinding(service)
  // summary 依赖确实被递进服务了（不是只加了个描述符）
  const summarized = await service.summary({ sessionId: 'session-aaaa1111bbbb' })
  assert.equal(summarized.ok, true)
  assert.deepEqual(summarized.value.counts, { running: 1, idle: 2, finished: 3, lost: 4, unknown: 5, total: 15 })
  // note 依赖同样被递进服务（诊断日志：宿主写、界面只是照传）
  assert.equal((await service.note({ event: 'diag' })).value.lines, 1)
})

test('服务带网关要求的 typertRemote 绑定（否则 chip 永远不出现）', () => {
  const service = createPanelService({ summary: async () => sessionSummary() })
  assert.equal(bindPanelService(service), service, '原地加绑定，返回同一个对象')
  assertGatewayBinding(service)

  const binding = service.typertRemote
  assert.equal(bindPanelService(service).typertRemote, binding, '幂等：第二次调用不许换掉绑定')
  assert.deepEqual(Object.keys(service).sort(), ['note', 'summary'], '绑定不可枚举（不污染服务面）')
})

test('registerPanel：没有 Web 界面（typert 永远不来）时不许抛', () => {
  const bare = { logger: { info() {} }, inject: () => {} }
  assert.doesNotThrow(() => registerPanel(bare, { dshHome: 'C:/fake/.dsh', summary: async () => sessionSummary() }))
})
