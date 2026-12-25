/**
 * 客户端半边（`client.js`）的测试。
 *
 * 这里没有浏览器：`window.__ModuleLoader__`、`require('react')` 与 `ctx` 都是假的，
 * 用一棵能遍历的"假 React 树"把会话头部那条 chip 真渲染出来，断言的是"树里到底有什么、点一下真发什么参数"。
 *
 * 2026-11-19 起设置页已移除（使用者判定"设置里没有操作入口、不该放状态报表"），所以这里钉的是：
 *   1. 客户端只登记两个槽位（会话头部 chip + 只记不画的会话探针，探针不是设置页：没有 `settings.section`）；
 *   2. 两半描述符一一对应（`summary` / `note`，都是只读）；
 *   3. chip：某个状态为 0 不显示、总数 0 / 子会话 / RPC 失败都不渲染、旧请求不覆盖新请求、投影变了要等 800ms；
 *   4. **「进行中」那行只画主视图所属会话的数字**（2026-11-19 真机缺陷：新会话会显示别的会话的计数）。
 *
 * 跑：node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_NAMESPACE, PANEL_PACKAGE, panelInvocations } from '../src/panel.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_SOURCE = await readFile(path.join(pluginDir, 'client.js'), 'utf8')
const NS = 'subagentStatus'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const TOTALS = { running: 1, idle: 1, finished: 1, lost: 1, unknown: 1, total: 5 }
/** 与宿主信封契约同形的假服务：只有 `summary` 与诊断用的 `note`。 */
function makeService(options = {}) {
  const summaryRequests = []
  return {
    summaryRequests,
    async summary(request) {
      const body = request ?? {}
      summaryRequests.push(body)
      if (options.summaryError) return { ok: false, error: { code: 'summary-failed', message: '摘要读不动' } }
      const counts = options.summaryCounts ?? TOTALS
      return { ok: true, value: { sessionId: body.sessionId ?? null, counts, generatedAt: '2026-10-21T02:00:00.000Z', ok: options.summaryOk ?? true, problem: null } }
    },
    async note() {
      return { ok: true, value: { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 1 } }
    },
  }
}
/** 只用来跑 `apply` 的 React 替身（组件不渲染）。 */
const ReactStub = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}
/** 求值 client.js 一次并跑 `apply`，收集它登记/注入/挂载了什么。 */
function bootstrap(options = {}) {
  const loads = []
  const slots = []
  const injected = []
  const remoteCallbacks = []
  const effects = []
  let mounted = null
  const ReactImpl = options.react ?? ReactStub
  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  const fakeRequire = (name) => {
    if (name === 'react') return ReactImpl
    throw new Error(`client.js 只准 require 平台种子，不该 require ${name}`)
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', 'console', CLIENT_SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })
  const registration = loads[0]
  const exportsObject = registration.factory(fakeRequire)
  const ctx = {
    effect: (fn, label) => { effects.push(label); fn() },
    inject: (keys, callback) => {
      injected.push(keys)
      if (!callback) return
      // `deferRemote` 模拟"命名空间在这条 chip 挂载之后才到"。
      if (options.deferRemote === true && keys[0] === 'remote.' + NS) {
        remoteCallbacks.push(callback)
        return
      }
      callback({ remote: options.service ? { [NS]: options.service } : {} })
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (registrationOptions, component) => {
        slots.push({ options: registrationOptions, component })
        return () => {}
      },
    },
    // 客户端 ctx 的服务查找（`env.getService` 的同一入口）：只有 `sessions` 会被用到。
    get: (name) => (name === 'sessions' ? (options.sessions ?? undefined) : undefined),
    remote: { $mount: async (contribution) => { mounted = contribution; return async () => {} } },
    logger: { info() {} },
  }
  exportsObject.apply(ctx)
  /** 把晚到的命名空间投递进来。 */
  function provideService(service) {
    for (const callback of remoteCallbacks) callback({ remote: { [NS]: service } })
  }
  return { registration, exportsObject, slots, injected, effects, provideService, mounted: () => mounted }
}
// ---------- 渲染替身：一棵能遍历、useState/useEffect 真跑的假 React 树 ----------
function makeTreeReact() {
  const states = []
  // `useRef` 的对象必须跨渲染是**同一个**（与真 React 一致），否则"记住上一次"的组件会被测成每次都是新的。
  const refs = []
  let cursor = 0
  return {
    reset() { cursor = 0 },
    api: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      // 真跑副作用，`refresh()` 才会真的发出请求。
      useEffect: (fn) => { fn() },
      useRef: (initial) => {
        if (!(cursor in refs)) refs[cursor] = { current: initial }
        return refs[cursor++]
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
  }
}
function collectText(node, acc = []) {
  if (node === null || node === undefined || node === false) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { for (const child of node) collectText(child, acc); return acc }
  if (node.children) for (const child of node.children) collectText(child, acc)
  return acc
}
function collectByRole(node, role, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectByRole(child, role, acc); return acc }
  if (node.props && node.props['data-role'] === role) acc.push(node)
  if (node.children) for (const child of node.children) collectByRole(child, role, acc)
  return acc
}
/** 宿主的 session store 替身：`byId` 给会话条目，`projectionsBySession` 给投影。 */
const makeStore = (entry = { origin: 'root' }) => ({ byId: { 'sess-1': entry }, projectionsBySession: {} })
/** 渲染会话头部那条 chip（props 与宿主给的一致：`sessionId` + `useSessions`）。 */
async function renderChip(options = {}) {
  const react = makeTreeReact()
  const { slots, ...rest } = bootstrap({ react: react.api, ...options })
  const store = options.store ?? makeStore()
  const props = { sessionId: options.sessionId ?? 'sess-1', useSessions: (selector) => selector(store) }
  react.reset()
  slots[0].component(props)
  await tick()
  react.reset()
  return { tree: slots[0].component(props), Chip: slots[0].component, store, props, react, slots, ...rest }
}

test('client.js 的形态：惰性 CJS 工厂，只 require react，且没有写操作入口', () => {
  const { registration, exportsObject, injected, slots } = bootstrap()
  assert.ok(registration, '必须用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PANEL_PACKAGE, '工厂 id 必须是包名')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.deepEqual(exportsObject.inject, ['slots', 'remote'])
  assert.equal(slots.length, 2, '两处登记：会话头部 chip + 只记不画的会话探针（设置页已移除）')
  assert.deepEqual(slots.map((slot) => slot.options.id), ['subagent-status', 'subagent-status-session'])

  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  assert.deepEqual([...new Set(requires)], ['react'], '只准 require react（平台种子）')
  // 只读：客户端半边不许有任何"清理/删除"的宿主能力。
  assert.ok(!/panel\.(clear|clean|delete|remove|purge)\s*\(/.test(CLIENT_SOURCE), '客户端半边不许调写操作')
  assert.ok(!/subagent_cleanup|subagent-cleanup/.test(CLIENT_SOURCE), '不许再碰旧插件的清理能力')
  // 设置页确实没了：不再有 settings.section，也不再请求 status / ledger。
  assert.ok(!/settings\.section/.test(CLIENT_SOURCE), '不许再登记设置页')
  assert.ok(!/descriptor\('(status|ledger)'/.test(CLIENT_SOURCE), '不再声明 status / ledger 远程方法')
  assert.deepEqual(injected, [['remote.' + NS]], 'apply 里要等 remote.subagentStatus 就绪')
})

test('两半描述符一一对应（summary / note）+ 槽位契约（会话头部一条，不替换宿主那枚）', async () => {
  const react = makeTreeReact()
  const { slots, mounted } = bootstrap({ react: react.api, service: makeService() })
  await tick() // $mount 是异步提交的
  const contribution = mounted()
  assert.ok(contribution, '必须向 ctx.remote.$mount 提交贡献项')
  assert.equal(contribution.package, PANEL_PACKAGE)

  const normalize = (list) => list.map((item) => ({
    id: item.id,
    service: item.service,
    namespace: item.namespace,
    method: item.method,
    params: item.parameters.map((parameter) => parameter.name),
  }))
  const host = normalize(panelInvocations())
  const client = normalize(contribution.descriptors)
  assert.deepEqual(client, host, '客户端描述符必须与宿主 panelInvocations() 完全对应')
  assert.deepEqual(client.map((item) => item.method), ['summary', 'note'])
  for (const descriptor of contribution.descriptors) {
    assert.equal(descriptor.result.mode, 'strict', '客户端 $mount 要求 strict')
    assert.equal(typeof descriptor.result.create, 'function', 'strict codec 必须有 create() 工厂')
    assert.equal(typeof descriptor.result.create().parse, 'function')
  }

  assert.equal(slots.length, 2, '会话头部 chip + 只记不画的会话探针')
  const chipSlot = slots[0].options
  assert.equal(chipSlot.name, 'conversation.chat.assistant-actions')
  assert.equal(chipSlot.id, 'subagent-status', '复用自己的 id 就不会替换宿主那枚 subagent-catalog')
  assert.equal(chipSlot.order, 20, '排在 message-feedback（order 10）之后；再靠 flex order 视觉上排到时间后面')
  assert.equal(typeof slots[0].component, 'function')

  const markerSlot = slots[1].options
  assert.equal(markerSlot.name, 'conversation.session.header.actions', '探针挂在会话工具行：新会话没有助手消息时它也在')
  assert.equal(markerSlot.id, 'subagent-status-session', '单独 id，别撞 tokenUsage 那枚')
  assert.equal(slots[1].component({ sessionId: 'sess-1' }), null, '探针只记不画：渲染结果是 null')
})

// ---------- 会话头部那条 chip ----------

test('头部 chip：按状态拆开（运行 2 · 空闲 1 · 完成 14 · 失联 2），某项为 0 就不出现', async () => {
  const service = makeService({ summaryCounts: { running: 2, idle: 1, finished: 14, lost: 2, unknown: 0, total: 19 } })
  const { tree } = await renderChip({ service })
  assert.equal(service.summaryRequests.length, 1, '挂载时取一次')
  assert.equal(service.summaryRequests[0].sessionId, 'sess-1')
  const chip = collectByRole(tree, 'subagent-status-chip')
  assert.equal(chip.length, 1, '头部只加一条 chip')
  assert.equal(chip[0].type, 'span', '是 span，不是 button')
  assert.equal(collectText(chip[0]).join(''), '🔵 运行 2 · ⚪ 空闲 1 · 🟢 完成 14 · 🔴 失联 2')
  assert.ok(!collectText(chip[0]).join('').includes('未知'), '为 0 的那项不显示')
  const style = chip[0].props.style
  assert.deepEqual([style.fontSize, style.color, style.whiteSpace], ['12px', 'var(--dsw-alias-label-tertiary)', 'nowrap'])
  assert.equal(chip[0].props.title, '运行中 2 / 空闲 1 / 已完成 14 / 失联 2', 'title 给完整措辞')
  assert.ok(collectText(chip[0]).join('').includes('🔵'), '状态灯是圆形 emoji')
  assert.equal(collectByRole(chip[0], 'filter').length, 0, '头部不放筛选按钮')
})

test('头部 chip：没有子智能体（总数 0）时整条不渲染', async () => {
  const zeros = { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 }
  const { tree } = await renderChip({ service: makeService({ summaryCounts: zeros }) })
  assert.equal(tree, null)
})

test('头部 chip：value.ok 为 false 但总数大于 0 时仍要渲染（判据只看 counts.total）', async () => {
  const counts = { running: 3, idle: 0, finished: 1, lost: 0, unknown: 0, total: 4 }
  const { tree } = await renderChip({ service: makeService({ summaryCounts: counts, summaryOk: false }) })
  const chip = collectByRole(tree, 'subagent-status-chip')
  assert.equal(chip.length, 1, 'ok:false 不再等于"不画"：判据是 counts.total > 0')
  assert.equal(collectText(chip[0]).join(''), '🔵 运行 3 · 🟢 完成 1')
  assert.equal(chip[0].props.title, '运行中 3 / 已完成 1')
})

test('头部 chip：子会话（origin=subagent）不渲染，也不打 RPC', async () => {
  const service = makeService()
  const { tree } = await renderChip({ service, store: makeStore({ origin: 'subagent' }) })
  assert.equal(tree, null)
  assert.equal(service.summaryRequests.length, 0, '子会话自己不说"我有几个子智能体"')
})

test('头部 chip：RPC 失败 → 不渲染、不抛、不显示错误条', async () => {
  const { tree } = await renderChip({ service: makeService({ summaryError: true }) })
  assert.equal(tree, null)
  assert.doesNotThrow(() => tree)
})

test('头部 chip：只有最后一次请求的结果能落到界面上（旧的晚到也不覆盖）', async () => {
  const pending = []
  const service = { summary: async (request) => new Promise((resolve) => pending.push({ request, resolve })) }
  const react = makeTreeReact()
  const Chip = bootstrap({ react: react.api, service }).slots[0].component
  const useSessions = (selector) => selector(makeStore())
  react.reset()
  Chip({ sessionId: 'sess-1', useSessions })
  await tick()
  react.reset()
  Chip({ sessionId: 'sess-2', useSessions })
  await tick()
  assert.deepEqual(pending.map((item) => item.request.sessionId), ['sess-1', 'sess-2'], '换会话立刻重取')
  pending[1].resolve({ ok: true, value: { sessionId: 'sess-2', counts: { running: 5, total: 5 }, generatedAt: '2026-10-21T02:00:00.000Z', ok: true, problem: null } })
  pending[0].resolve({ ok: true, value: { sessionId: 'sess-1', counts: { running: 99, total: 99 }, generatedAt: '2026-10-21T02:00:00.000Z', ok: true, problem: null } })
  await tick()
  react.reset()
  const tree = Chip({ sessionId: 'sess-2', useSessions })
  assert.equal(collectText(tree).join(''), '🔵 运行 5', '旧请求（sess-1 的 99）不许覆盖新结果')
})

test('头部 chip：投影变了要等 800ms 才补取（不每次渲染都打 RPC）', async () => {
  const service = makeService()
  const store = makeStore()
  const { Chip, props, react } = await renderChip({ service, store })
  assert.equal(service.summaryRequests.length, 1)
  store.projectionsBySession['sess-1'] = { state: 'ready', values: { subagentCatalog: [{ id: 'c1' }] } }
  react.reset()
  Chip(props)
  assert.equal(service.summaryRequests.length, 1, '投影刚变时不许立刻打 RPC')
  await new Promise((resolve) => setTimeout(resolve, 900))
  assert.equal(service.summaryRequests.length, 2, '去抖 800ms 之后补取一次')
})

test('头部 chip：宿主半边晚到（命名空间后到）也能自己醒过来', async () => {
  const react = makeTreeReact()
  const { slots, provideService } = bootstrap({ react: react.api, deferRemote: true })
  const Chip = slots[0].component
  const store = makeStore()
  const props = { sessionId: 'sess-1', useSessions: (selector) => selector(store) }
  react.reset()
  Chip(props)
  await tick()
  react.reset()
  assert.equal(Chip(props), null, '还没有服务：什么都不画')

  provideService(makeService())
  await tick()
  react.reset()
  Chip(props) // 服务到位这一帧会发出请求
  await tick()
  react.reset()
  const tree = Chip(props)
  assert.equal(collectText(tree).join(''), '🔵 运行 1 · ⚪ 空闲 1 · 🟢 完成 1 · 🔴 失联 1 · 🟡 未知 1', '服务到位后自己补画')
})

// ---------- 「进行中」那行（DOM + CSS ::after 注入）----------
// 2026-11-19 真机缺陷：新会话里那行会显示**别的会话**的 `运行 2 · 完成 46`。
// 根因是它用两个模块级变量判归属，而其中「当前会话」只在会话头部 chip 渲染时被赋值——
// 新会话没有助手消息时那枚 chip 不渲染，变量就停在上一个会话上。
// 下面这套假 DOM 把那条链路真跑一遍：文本节点 → 属性 → 断言属性上的数字属于哪条会话。

const ATTR = 'data-subagent-status'
const ZERO = { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 极简假 DOM：只实现 client.js 用到的那几个口（行、文本节点、属性、观察器、样式表）。 */
function installFakeDom() {
  const holder = {
    attrs: new Map(),
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null },
    setAttribute(name, value) { this.attrs.set(name, String(value)) },
    removeAttribute(name) { this.attrs.delete(name) },
  }
  const state = { rows: [{ __text: { data: '深度求索中，用时 10分28秒…', parentNode: holder } }], observers: [] }
  const fakeDocument = {
    head: { appendChild() {} },
    body: {},
    createElement() { return { textContent: '', remove() {} } },
    querySelectorAll(selector) {
      if (selector === 'div[data-chat-running]') return state.rows.slice()
      if (selector === '[' + ATTR + ']') return holder.getAttribute(ATTR) === null ? [] : [holder]
      return []
    },
    createTreeWalker(target) {
      let served = false
      return { nextNode() { if (served) return null; served = true; return target.__text ?? null } }
    },
  }
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; state.observers.push(this) }
    observe() {}
    disconnect() { state.observers = state.observers.filter((observer) => observer !== this) }
  }
  const previous = { document: globalThis.document, MutationObserver: globalThis.MutationObserver, NodeFilter: globalThis.NodeFilter }
  globalThis.document = fakeDocument
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.NodeFilter = { SHOW_TEXT: 4 }
  return {
    /** 行上现在写着什么（没写 = `null`）。 */
    painted() { return holder.getAttribute(ATTR) },
    /** 模拟宿主重画（节点变化 → 观察器 → 250ms 后重扫）。 */
    mutate() { for (const observer of state.observers.slice()) observer.callback() },
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    },
  }
}

/** 宿主会话表替身：`retainedBy.mainView` 决定"主视图正在显示哪条会话"（可中途改）。 */
function makeSessionsStore() {
  const state = { main: '' }
  const row = (id) => ({ id, retainedBy: state.main === id ? { mainView: 1 } : {} })
  return {
    state,
    list: { getSnapshot: () => ({ byId: { 'sess-a': row('sess-a'), 'sess-b': row('sess-b') } }) },
  }
}

/** 按会话返回不同数字的假服务：没列进 `table` 的会话一律「0 个子智能体」。 */
function makeScopedService(table) {
  const requests = []
  return {
    requests,
    async summary(request) {
      const sessionId = request?.sessionId
      requests.push(sessionId)
      return { ok: true, value: { sessionId, counts: table[sessionId] ?? ZERO, generatedAt: '2026-11-19T10:00:00.000Z', ok: true, problem: null } }
    },
    async note() { return { ok: true, value: { file: 'C:/fake/.dsh/subagent-status/client.log', lines: 1 } } },
  }
}

/** 渲染一次会话头部 chip（把该会话的数字真的弄进插件那张按会话的小表）。 */
async function renderHeaderChip(slots, react, sessionId) {
  const store = { byId: { [sessionId]: { origin: 'root' } }, projectionsBySession: {} }
  react.reset()
  slots[0].component({ sessionId, useSessions: (selector) => selector(store) })
  await tick()
}

test('「进行中」那行：主视图换到新会话时，绝不画上一个会话的计数', async () => {
  const dom = installFakeDom()
  try {
    const sessions = makeSessionsStore()
    sessions.state.main = 'sess-a'
    const service = makeScopedService({ 'sess-a': { running: 2, finished: 46, total: 48 } })
    const react = makeTreeReact()
    const { slots } = bootstrap({ react: react.api, service, sessions })

    await renderHeaderChip(slots, react, 'sess-a')
    await sleep(400) // 第一期扫描
    assert.equal(dom.painted(), ' 🔵 运行 2 · 🟢 完成 46', '会话 A 的数字先画得出来')

    // 切到全新的 B：没有任何助手消息 → 头部 chip 不渲染（正是缺陷发生的时刻）
    sessions.state.main = 'sess-b'
    dom.mutate()
    await sleep(300)
    assert.equal(dom.painted(), null, '新会话不许显示别的会话的计数')
    assert.ok(service.requests.includes('sess-b'), '而是按 B 自己取一次数')
  } finally {
    dom.restore()
  }
})

test('「进行中」那行：切回会话 A 时只画 A 的数字（B 的不会串过来）', async () => {
  const dom = installFakeDom()
  try {
    const sessions = makeSessionsStore()
    sessions.state.main = 'sess-a'
    const service = makeScopedService({
      'sess-a': { running: 2, finished: 46, total: 48 },
      'sess-b': { running: 1, total: 1 },
    })
    const react = makeTreeReact()
    const { slots } = bootstrap({ react: react.api, service, sessions })

    await renderHeaderChip(slots, react, 'sess-a')
    await sleep(400)
    sessions.state.main = 'sess-b'
    await renderHeaderChip(slots, react, 'sess-b')
    dom.mutate()
    await sleep(300)
    assert.equal(dom.painted(), ' 🔵 运行 1', 'B 只有 1 个子智能体')

    sessions.state.main = 'sess-a'
    dom.mutate()
    await sleep(300)
    assert.equal(dom.painted(), ' 🔵 运行 2 · 🟢 完成 46', '切回 A 就是 A 自己的数字')
  } finally {
    dom.restore()
  }
})

test('「进行中」那行：同时挂着两个主视图会话（并排）时什么都不画', async () => {
  const dom = installFakeDom()
  try {
    const sessions = { list: { getSnapshot: () => ({ byId: { 'sess-a': { id: 'sess-a', retainedBy: { mainView: 1 } }, 'sess-b': { id: 'sess-b', retainedBy: { mainView: 1 } } } }) } }
    const service = makeScopedService({ 'sess-a': { running: 2, finished: 46, total: 48 } })
    const react = makeTreeReact()
    const { slots } = bootstrap({ react: react.api, service, sessions })
    await renderHeaderChip(slots, react, 'sess-a')
    await sleep(400)
    assert.equal(dom.painted(), null, '判不出归属就空着，不猜')
  } finally {
    dom.restore()
  }
})

test('「进行中」那行：会话表读得到、但主视图还没落定（切换一瞬间）→ 不许退回旧探针', async () => {
  const dom = installFakeDom()
  try {
    // 表里只有 sess-a，而且它此刻没有任何 mainView 引用（切换动画里会出现这一瞬间）
    const sessions = { list: { getSnapshot: () => ({ byId: { 'sess-a': { id: 'sess-a', retainedBy: {} } } }) } }
    const service = makeScopedService({ 'sess-a': { running: 2, finished: 46, total: 48 } })
    const react = makeTreeReact()
    const { slots } = bootstrap({ react: react.api, service, sessions })
    await renderHeaderChip(slots, react, 'sess-a')
    react.reset()
    slots[1].component({ sessionId: 'sess-a' }) // 探针还记着上一条会话
    dom.mutate()
    await sleep(300)
    assert.equal(dom.painted(), null, '主视图没落定就空着——退回探针会闪一下别人的数字')
  } finally {
    dom.restore()
  }
})

test('「进行中」那行：拿不到 sessions 服务时退回会话探针（探针也没渲染 → 不画）', async () => {
  const dom = installFakeDom()
  try {
    const service = makeScopedService({ 'sess-a': { running: 2, finished: 46, total: 48 } })
    const react = makeTreeReact()
    const { slots } = bootstrap({ react: react.api, service })
    await renderHeaderChip(slots, react, 'sess-a')
    await sleep(400)
    assert.equal(dom.painted(), null, '探针没渲染过 → 判不出归属 → 不画')

    // 会话工具行的探针渲染一次：它在新会话里也会渲染，于是有了归属
    react.reset()
    slots[1].component({ sessionId: 'sess-a' })
    dom.mutate()
    await sleep(300)
    assert.equal(dom.painted(), ' 🔵 运行 2 · 🟢 完成 46', '探针给出会话 A → 画 A 的数字')
  } finally {
    dom.restore()
  }
})

