/**
 * token-usage 客户端的**区间选择器**专项测试（`range-selector`）。
 *
 * 与 `client.test.mjs` 同一套假 harness（假 React 树 / 假 document / 假 remote），这里只多钉一件事：
 * 浮层里的 7 个区间按钮到底改了什么、怎么取数、以及**慢的旧请求不许覆盖新档**。
 *
 * 跑：node --test test/range-selector.test.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_SOURCE = readFileSync(path.join(pluginDir, 'client.js'), 'utf8')

const NS = 'tokenUsage'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 按宿主 `src/summary.js` 的形状造一份回包：会话 / 全局合计都是 `total`，models 为空。 */
function summaryValue(total, range) {
  const bucket = { input: total, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total }
  return {
    generatedAt: '2026-10-22T05:00:00.000Z',
    ...(range ? { range } : {}),
    session: { sessionId: 's1', requests: 1, total: bucket, models: [] },
    global: { requests: 1, total: bucket, models: [] },
  }
}

const SUMMARY = summaryValue(13500)

// ---------- 假 document：Esc / 点外面 / visibilitychange 都注册在它身上 ----------
function makeFakeDocument() {
  const listeners = new Map()
  return {
    hidden: false,
    visibilityState: 'visible',
    // 浮层必须 portal 到 body（否则会被会话头部那一行裁成一条线）；没有它就走"原地渲染"降级。
    body: { tagName: 'BODY' },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    fire(type, event = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event)
    },
    count(type) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

const fakeDocument = makeFakeDocument()
globalThis.document = fakeDocument

/** 组件在 effect 里挂的清理函数（定时器、监听器）：测试收尾时全部执行，进程才能退出。 */
const effectCleanups = []
after(() => {
  for (const cleanup of effectCleanups.splice(0)) {
    try {
      cleanup()
    } catch {
      // 单个清理失败不影响结论。
    }
  }
  delete globalThis.document
})

// ---------- 假 React 树：useState 可记录、useRef 跨渲染同一份 ----------
function makeTreeReact() {
  const states = []
  const refs = []
  let cursor = 0
  return {
    reset() {
      cursor = 0
    },
    api: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState(initial) {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value
        }]
      },
      useEffect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      },
      useRef(initial) {
        const index = cursor++
        if (!(index in refs)) refs[index] = { current: initial }
        return refs[index]
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
  }
}

// ---------- 遍历假树 ----------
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

function collectButtons(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectButtons(child, acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) for (const child of node.children) collectButtons(child, acc)
  return acc
}

/** 头部那个 chip（是 `button`，带 `aria-expanded`；浮层里的「刷新」不是它）。 */
const chipButton = (tree) => collectButtons(tree).find((button) => 'aria-expanded' in button.props)

/** 浮层里的区间按钮（带 `data-range`），按渲染顺序。 */
const rangeButtons = (tree) => collectButtons(tree).filter((button) => 'data-range' in button.props)

/** 按区间键取一个按钮；取不到就直接失败（说明浮层没展开或那一档没渲染）。 */
function rangeButton(tree, key) {
  const found = rangeButtons(tree).find((button) => button.props['data-range'] === key)
  assert.ok(found, `浮层里应该有区间按钮 ${key}`)
  return found
}

/** 整棵树里不许出现 undefined / NaN 字样。 */
function assertNoBadText(node, where) {
  for (const text of collectText(node)) {
    assert.ok(!/undefined/.test(text), `${where}：渲染结果里出现了 undefined（"${text}"）`)
    assert.ok(!/NaN/.test(text), `${where}：渲染结果里出现了 NaN（"${text}"）`)
  }
}

/**
 * 与宿主信封同形的假服务：`summary(sessionId, range)` / `refresh()` 返回 `{ok:true,value}` 或抛。
 * `manual = true` 之后 `summary` 不再立刻回，而是把 resolve/reject 存进 `pending`，由测试自己编排先后。
 */
function makeService(options = {}) {
  const summaryCalls = []
  const summaryRanges = []
  const refreshCalls = []
  const pending = []
  const service = {
    summaryCalls,
    summaryRanges,
    refreshCalls,
    pending,
    manual: options.manual === true,
    value: options.value ?? SUMMARY,
    /** 手动模式：让第 index 个未决请求成功返回（用来造"慢的旧请求"）。 */
    resolve(index, value) {
      pending[index].resolve({ ok: true, value })
    },
    reject(index, error) {
      pending[index].reject(error)
    },
    async summary(sessionId, range) {
      summaryCalls.push(sessionId)
      summaryRanges.push(range)
      if (options.error) throw options.error
      if (service.manual) {
        return new Promise(function (resolve, reject) { pending.push({ range, resolve, reject }) })
      }
      if (options.raw !== undefined) return options.raw
      return { ok: true, value: service.value }
    },
    async refresh(...args) {
      refreshCalls.push(args.length)
      return { ok: true, value: { generatedAt: '2026-10-22T05:00:00.000Z', durationMs: 1, records: 1, stats: null } }
    },
  }
  return service
}

/** 求值 client.js 一次并跑 `apply`，收集它登记/注入/挂载了什么。 */
function bootstrap(options = {}) {
  const loads = []
  const injected = []
  const slotNames = []
  const registrations = []
  const slotDisposers = []
  const effects = []
  const consoleCalls = []
  const ReactImpl = options.react ?? makeTreeReact().api

  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  // 假 `react-dom`：浮层要 portal 到 document.body（见 client.test.mjs 第 8 节）。
  const fakeReactDom = {
    createPortal: (children, container) => ({
      type: 'portal', props: { 'data-portal-of': 'token-usage-panel' }, container, children: [children],
    }),
  }
  const fakeRequire = (name) => {
    if (name === 'react') return ReactImpl
    if (name === 'react-dom') return fakeReactDom
    throw new Error(`client.js 只准 require 平台种子（react / react-dom），不该 require ${name}`)
  }
  const fakeConsole = {
    log: (...args) => consoleCalls.push({ method: 'log', args }),
    warn: (...args) => consoleCalls.push({ method: 'warn', args }),
    error: (...args) => consoleCalls.push({ method: 'error', args }),
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', 'console', CLIENT_SOURCE)
  run(fakeWindow, fakeRequire, fakeConsole)

  const registration = loads[0]
  const exportsObject = registration.factory(fakeRequire)

  let contribution = null
  let unmounts = 0

  const ctx = {
    effect: (fn, label) => {
      effects.push({ label, dispose: fn() })
    },
    inject: (keys, callback) => {
      injected.push(keys)
      if (typeof callback !== 'function') return
      callback({ remote: options.service ? { [NS]: options.service } : {} })
    },
    slots: {
      inject: (name, fn) => {
        slotNames.push(name)
        return fn()
      },
      register: (registrationOptions, component) => {
        registrations.push({ options: registrationOptions, component })
        const dispose = () => {}
        slotDisposers.push(dispose)
        return dispose
      },
    },
    locale: { bind: () => (key) => key },
    remote: {
      async $mount(value) {
        contribution = value
        return async () => {
          unmounts += 1
        }
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  }

  exportsObject.apply(ctx)

  return {
    loads,
    registration,
    exportsObject,
    ctx,
    injected,
    slotNames,
    registrations,
    slotDisposers,
    effects,
    consoleCalls,
    contribution: () => contribution,
    unmounts: () => unmounts,
  }
}

/** 渲染一次（hook 游标归零 → 调组件 → 返回树）。 */
function paint(react, Chip, props) {
  react.reset()
  return Chip(props)
}

async function mount(options = {}) {
  const react = options.react ?? makeTreeReact()
  const harness = bootstrap({ ...options, react: react.api })
  const registered = harness.registrations[0]
  assert.ok(registered, 'apply 必须向会话头部注册一个组件')
  const Chip = registered.component
  const props = { sessionId: options.sessionId ?? 's1', ...(options.props ?? {}) }

  const first = paint(react, Chip, props)
  await tick()
  const tree = paint(react, Chip, props)
  return { ...harness, react, Chip, props, first, tree }
}

/** 点开浮层再渲染一次，返回展开后的树（区间按钮只在浮层里）。 */
async function openOverlay(m) {
  const chip = chipButton(m.tree)
  assert.ok(chip, '有数据时必须先有 chip 才能展开浮层')
  chip.props.onClick()
  await tick()
  const opened = paint(m.react, m.Chip, m.props)
  assert.equal(collectByRole(opened, 'token-usage-panel').length, 1, '点一下必须展开浮层')
  return opened
}

// ---------- ① 按钮顺序与默认高亮 ----------
test('区间按钮：7 档按 近90天/上月/本月/近30天/近7天/今天/昨天 渲染，默认只有近90天高亮', async () => {
  const service = makeService({ value: SUMMARY })
  const m = await mount({ service })
  const opened = await openOverlay(m)

  assert.equal(collectByRole(opened, 'token-usage-ranges').length, 1, '浮层里要有一行区间按钮')
  const buttons = rangeButtons(opened)
  assert.deepEqual(buttons.map((button) => button.props['data-range']),
    ['90d', 'lastMonth', 'thisMonth', '30d', '7d', 'today', 'yesterday'], '顺序即 RANGE_KEYS')
  assert.deepEqual(buttons.map((button) => collectText(button).join('')),
    ['近90天', '上月', '本月', '近30天', '近7天', '今天', '昨天'])
  assert.deepEqual(
    buttons.filter((button) => button.props['aria-pressed'] === 'true').map((button) => button.props['data-range']),
    ['90d'], '默认只有近90天是按下态')

  // 点当前档不发请求（区间没变就别白抖一次）。
  const before = service.summaryRanges.length
  rangeButton(opened, '90d').props.onClick()
  await tick()
  assert.equal(service.summaryRanges.length, before, '重复点同一档不许再取数')
  assertNoBadText(opened, '区间按钮行')
})

// ---------- ② 点「近7天」 ----------
test('点「近7天」：summary 收到 7d 实参，高亮跟着切过去', async () => {
  const service = makeService({ value: SUMMARY })
  const m = await mount({ service })
  const opened = await openOverlay(m)

  rangeButton(opened, '7d').props.onClick()
  await tick()
  assert.equal(service.summaryRanges[service.summaryRanges.length - 1], '7d', '切档后立刻按新区间取数')
  assert.ok(service.summaryRanges.every((range) => typeof range === 'string' && range),
    '每次 summary 都要带区间实参（宿主描述符是位置参数）')

  const after = paint(m.react, m.Chip, m.props)
  assert.equal(rangeButton(after, '7d').props['aria-pressed'], 'true')
  assert.equal(rangeButton(after, '90d').props['aria-pressed'], 'false')
  assertNoBadText(after, '切到近7天')
})

// ---------- ③ 区间标签以宿主为准 ----------
test('区间标签：宿主给 range.label 就以它为准，没有 range 字段回落内置文案', async () => {
  const hosted = makeService({ value: summaryValue(13500, { key: '7d', label: '近 7 天' }) })
  const a = await mount({ service: hosted })
  const initial = collectText(a.tree).join('｜')
  assert.match(initial, /近90天/, '当前档是 90d、宿主回的是 7d：键对不上就不能用宿主的 label')
  assert.ok(!initial.includes('近 7 天'), '键不匹配时不许把别的区间的 label 拿来用')

  const opened = await openOverlay(a)
  rangeButton(opened, '7d').props.onClick()
  await tick()
  const after = paint(a.react, a.Chip, a.props)
  assert.match(collectText(after).join('｜'), /近 7 天/, '键匹配时以宿主给定的文案为准')
  assert.match(chipButton(after).props.title, /全部历史（近 7 天）/, '悬停提示同样用宿主的 label')

  const plain = makeService({ value: summaryValue(13500) })
  const b = await mount({ service: plain })
  const openedB = await openOverlay(b)
  rangeButton(openedB, '7d').props.onClick()
  await tick()
  const afterB = paint(b.react, b.Chip, b.props)
  assert.match(collectText(afterB).join('｜'), /近7天/, '没有 range 字段就回落内置标签表')
  assert.match(chipButton(afterB).props.title, /全部历史（近7天）/)
})

// ---------- ④ 竞态：慢的旧请求不许覆盖新档 ----------
test('竞态：先点近7天再点今天，慢的旧请求返回后不许覆盖新档数据', async () => {
  const service = makeService({ value: SUMMARY })
  const m = await mount({ service })
  assert.match(collectText(m.tree).join('｜'), /13\.5K/, '先用初始数据落定')

  service.manual = true
  const opened = await openOverlay(m) // 这次重渲染会发一次请求：pending[0]（90d）
  rangeButton(opened, '7d').props.onClick() // pending[1]（7d）
  await tick() // panel 的调用走一层微任务，等它真的进到假服务
  rangeButton(opened, 'today').props.onClick() // pending[2]（today）
  await tick()
  assert.deepEqual(service.pending.map((request) => request.range), ['90d', '7d', 'today'],
    '三次请求都还悬着（手动模式下不回包）')

  // 新档先回、旧档后回：后到的旧请求必须被 seq 挡掉。
  service.resolve(2, summaryValue(9000, { key: 'today', label: '今天' }))
  await tick()
  service.resolve(1, summaryValue(7000))
  await tick()
  service.resolve(0, summaryValue(1000))
  await tick()

  const finalTree = paint(m.react, m.Chip, m.props)
  const texts = collectText(finalTree).join('｜')
  assert.match(texts, /9\.0K/, '界面必须停在新档（今天）的数据上')
  assert.ok(!texts.includes('7.0K'), '慢的近7天回包不许覆盖今天的数据')
  assert.ok(!texts.includes('1.0K'), '更早的 90d 回包也不许覆盖')
  assert.equal(rangeButton(finalTree, 'today').props['aria-pressed'], 'true')
  assert.deepEqual(service.summaryRanges.slice(-3), ['90d', '7d', 'today'], '请求确实按点的顺序发出')
  assert.match(texts, /今天/, '高亮档的标签与数据要一致')
  assertNoBadText(finalTree, '竞态收尾')
})

// ---------- ⑤ 服务缺席 ----------
test('服务缺席：mount({}) 整条不渲染、不抛、一次 RPC 都不发', async () => {
  const m = await mount({})
  assert.equal(m.tree, null, '没有任何数据来源时整条不渲染')
  assert.equal(m.first, null, '首次渲染也不许占位')
  assertNoBadText(m.first, '服务缺席')
  assert.doesNotThrow(() => paint(m.react, m.Chip, m.props), '再渲染一次也不许抛')
})
