/**
 * token-usage 客户端半边（`client.js`）的**无浏览器**测试。
 *
 * 做法照抄 `test/client.test.mjs`：`window.__ModuleLoader__`、
 * `require('react')`、`ctx`、`document` 全是假的，用一棵能遍历的"假 React 树"把控件真渲染出来，
 * 断言"树里到底有什么、点一下真调什么"。
 *
 * 钉死的几件"坏了会静默"的事：模块身份与 `inject`；槽位（`conversation.session.header.actions` /
 * `id: token-usage` / `order: 12`）；有数据时的紧凑格式化（13.5K / 2125.3M）；服务 reject、
 * 网关信封失败、服务缺席时**不抛、不出 undefined/NaN**、该不渲染就整条不渲染；点击展开的两张表
 * 与 Esc 收起；`ctx.effect` 交的 disposer 重复调用安全；以及源码只 require 平台种子。
 *
 * 跑：node --test test/client.test.mjs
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
const PKG = 'dsh-plugin-token-usage'
const SLOT = 'conversation.session.header.actions'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 任务给的契约样例：会话 3 次请求 / 13 500 tokens；全局 14 939 次请求。 */
const SUMMARY = {
  generatedAt: '2026-10-22T05:00:00.000Z',
  stale: false,
  session: {
    sessionId: 's1',
    requests: 3,
    total: { input: 1000, output: 500, cacheRead: 12000, cacheWrite: 0, reasoning: 0, total: 13500 },
    models: [{
      model: 'provider-a / deepseek/deepseek-v4.1-flash',
      requests: 3,
      input: 1000,
      output: 500,
      cacheRead: 12000,
      cacheWrite: 0,
      reasoning: 0,
      total: 13500,
      firstAt: null,
      lastAt: null,
    }],
  },
  global: {
    since: '2026-10-13T00:00:00.000Z',
    until: '2026-10-22T00:00:00.000Z',
    sessions: 120,
    requests: 14939,
    total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2125254553 },
    models: [],
  },
}

// ---------- 假 document：Esc / 点外面 / visibilitychange 都注册在它身上 ----------
function makeFakeDocument() {
  const listeners = new Map()
  return {
    hidden: false,
    visibilityState: 'visible',
    // 浮层必须 portal 到 body（否则会被会话头部那一行裁掉）；没有它就走"原地渲染"的降级分支。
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
    /** 某个事件上还挂着几个监听（用来证明"没展开就不挂 keydown"这类事）。 */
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
      createElement: (type, props, ...children) => {
        const node = { type, props: props ?? {}, children: children.flat() }
        // 假 DOM 的 `contains`：只有"被指着的那一个节点"认得自己的后代。真 React 会把 ref 填成 DOM 节点，
        // 这里在造节点时就填好——用来验证"点浮层内部不该把自己关掉"这条逻辑（portal 之后它已不在 rootRef 里）。
        node.contains = (target) => Boolean(target && target.__inside === node)
        // ref 对象（`useRef()` 的 `{current}`）：照真 React 的行为把节点塞进去。
        if (props && props.ref && typeof props.ref === 'object' && 'current' in props.ref) props.ref.current = node
        return node
      },
      useState(initial) {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value
        }]
      },
      // 真跑副作用（否则第一次渲染永远不会去取数）；清理函数收起来等收尾再跑。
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

/** 收集所有 portal 节点（假 `react-dom` 造的那种），用来断言"浮层挂到了哪个容器上"。 */
function collectPortals(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectPortals(child, acc); return acc }
  if (node.type === 'portal') acc.push(node)
  if (node.children) for (const child of node.children) collectPortals(child, acc)
  return acc
}

/** 头部那个 chip（是 `button`，带 `aria-expanded`；浮层里的「刷新」不是它）。 */
const chipButton = (tree) => collectButtons(tree).find((button) => 'aria-expanded' in button.props)

/** 整棵树里不许出现 undefined / NaN 字样。 */
function assertNoBadText(node, where) {
  for (const text of collectText(node)) {
    assert.ok(!/undefined/.test(text), `${where}：渲染结果里出现了 undefined（"${text}"）`)
    assert.ok(!/NaN/.test(text), `${where}：渲染结果里出现了 NaN（"${text}"）`)
  }
}

/** 与宿主信封同形的假服务：`summary(sessionId, range)` / `refresh()` 返回 `{ok:true,value}` 或抛。 */
function makeService(options = {}) {
  const summaryCalls = []
  const summaryRanges = []
  const refreshCalls = []
  return {
    summaryCalls,
    summaryRanges,
    refreshCalls,
    async summary(sessionId, range) {
      summaryCalls.push(sessionId)
      summaryRanges.push(range)
      if (options.error) throw options.error
      if (options.raw !== undefined) return options.raw
      return { ok: true, value: options.value ?? SUMMARY }
    },
    /** 宿主描述符是**零参**方法；这里记下"调用时给了几个实参"。 */
    async refresh(...args) {
      refreshCalls.push(args.length)
      if (options.refreshError) throw options.refreshError
      return { ok: true, value: { generatedAt: '2026-10-22T05:00:00.000Z', durationMs: 1, records: 3, stats: null } }
    },
  }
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
  // 假 `react-dom`：只提供 `createPortal`。它的节点把 container 原样记住，测试据此断言
  // "浮层真的挂到了 document.body"，而不是留在会话头部那一行（那就是这次被裁成一条线的 bug）。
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

  const localeDict = options.locale ?? null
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
    // `ctx.locale.bind(ns)` 返回 `t(key)`；这里默认原样返回 key，让客户端落回内置中文兜底。
    locale: {
      bind: () => (key) => (localeDict && typeof localeDict[key] === 'string' ? localeDict[key] : key),
    },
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

/**
 * 装好服务、渲染控件、等异步读回来，再渲染出可断言的树。
 * `first` 是"还没等到数据"那一次的输出（空态断言要用）。
 */
async function mount(options = {}) {
  const react = options.react ?? makeTreeReact()
  const harness = bootstrap({ ...options, react: react.api })
  const registered = harness.registrations[0]
  assert.ok(registered, 'apply 必须向会话头部注册一个组件')
  const Chip = registered.component
  const injectedProps = typeof registered.options.inject === 'function' ? registered.options.inject() : {}
  const props = { ...injectedProps, sessionId: options.sessionId ?? 's1', ...(options.props ?? {}) }

  const first = paint(react, Chip, props)
  await tick()
  const tree = paint(react, Chip, props)
  return { ...harness, react, Chip, props, first, tree }
}

// ---------- 1. 模块身份 ----------
test('模块身份：__ModuleLoader__.load 只调一次、id 是包名、inject 含 slots', () => {
  const harness = bootstrap({ service: makeService() })
  assert.equal(harness.loads.length, 1, '__ModuleLoader__.load 只能被调用一次')
  assert.equal(harness.loads[0].id, PKG, '工厂 id 必须是包名')
  assert.equal(typeof harness.loads[0].factory, 'function')
  assert.ok(harness.exportsObject.inject.includes('slots'), 'exports.inject 必须含 slots')
  // 实际值：比任务描述的 ['slots','locale'] 多一个 'remote'（$mount 要用）。
  assert.deepEqual(harness.exportsObject.inject, ['slots', 'locale', 'remote'])
  assert.equal(typeof harness.exportsObject.apply, 'function')
  // 求值这个文件只有登记工厂这一个副作用：没有 ESM 语句、没有 JSX。
  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
})

// ---------- 2. 槽位注册 ----------
test('槽位注册：conversation.session.header.actions / id token-usage / order 12 / 组件是函数', () => {
  const harness = bootstrap({ service: makeService() })
  assert.deepEqual(harness.slotNames, [SLOT], 'slots.inject 的 key 必须是会话头部那一行')
  assert.equal(harness.registrations.length, 1, '只许注册一个组件')
  const { options, component } = harness.registrations[0]
  assert.equal(options.name, SLOT)
  assert.equal(options.id, 'token-usage')
  assert.equal(options.order, 12, '紧跟在 subagent-catalog（10）之后、job-list（20）之前')
  assert.equal(options.locale, NS, 'locale 命名空间要与宿主一致')
  assert.equal(typeof component, 'function', '注册的组件必须是函数')
  // 文案用 client.js 内置的 `T`（不再经 `ctx.locale.bind(NS)`：那是相对键空间，整键永远命中不了），
  // 所以槽位注册不再注入 `t`。
  assert.equal(options.inject, undefined, '文案走内置 T，槽位不再注入 t')

  // $mount 交的描述符要与宿主 index.js 的 panelInvocations() 对得上：
  // summary 带 sessionId + range、refresh 零参（网关按参数个数校验）。
  const contribution = harness.contribution()
  assert.ok(contribution, '必须向 ctx.remote.$mount 提交描述符')
  assert.equal(contribution.package, PKG)
  assert.deepEqual(contribution.descriptors.map((descriptor) => descriptor.method), ['summary', 'refresh'])
  assert.deepEqual(contribution.descriptors.map((descriptor) => descriptor.parameters.map((parameter) => parameter.name)),
    [['sessionId', 'range'], []])
})

// ---------- 3. 渲染（有数据） ----------
test('渲染（有数据）：本会话 13.5K、M 单位可用，且树里没有 undefined/NaN', async () => {
  const service = makeService({ value: SUMMARY })
  const { tree, react, Chip, props } = await mount({ service })
  assert.ok(tree, '有数据时必须渲染出控件')
  // 每次渲染都会重取一次（假 useEffect 不看依赖数组），所以只断言"取数的参数形状"。
  assert.ok(service.summaryCalls.length >= 1, '挂载后必须真取一次数')
  assert.ok(service.summaryCalls.every((value) => value === 's1'),
    '取数走 summary(sessionId)，位置参数是字符串（不是 {sessionId} 对象——宿主描述符就是位置参数）')

  const texts = collectText(tree).join('｜')
  assert.match(texts, /本会话/, 'chip 上要标出「本会话」')
  assert.match(texts, /13\.5K/, '本会话合计 13 500 → 13.5K（K 单位）')
  assert.match(texts, /近90天/, 'chip 上要标出「全部历史」的区间（默认近90天）')
  assertNoBadText(tree, '有数据')

  // 悬停提示给的是完整数字（千位分隔），不是紧凑格式。
  const button = chipButton(tree)
  assert.equal(typeof button.props.title, 'string')
  assert.match(button.props.title, /Token 消耗/)
  assert.match(button.props.title, /本会话：输入 1,000 · 输出 500 · 缓存读 12,000/)
  assert.match(button.props.title, /全部历史（近90天）/, '悬停提示里的全局合计要带区间')
  assert.equal(button.props['aria-expanded'], 'false')
  assert.equal(collectByRole(tree, 'token-usage-panel').length, 0, '默认不展开')

  // 全局合计 2 125 254 553：`totalOf()` 优先用宿主算好的 `total.total` → 2.1B。
  // 这份 fixture 的分项全是 0，正好证明它没有按分项重算（否则会显示 0）。
  assert.match(texts, /2\.1B/, '全局 2 125 254 553 → 2.1B（优先用 total.total）')

  // M 单位单独验一份：2 125 454 → 2.1M。
  const mid = {
    ...SUMMARY,
    global: {
      ...SUMMARY.global,
      total: { input: 2_000_000, output: 100_000, cacheRead: 25_454, cacheWrite: 0, reasoning: 0, total: 2_125_454 },
    },
  }
  const second = await mount({ service: makeService({ value: mid }) })
  const midText = collectText(second.tree).join('｜')
  assert.match(midText, /2\.1M/, '2 125 454 → 2.1M')
  assertNoBadText(second.tree, 'M 单位')
})

// ---------- 4. 渲染（无数据 / 失败降级） ----------
test('降级：reject、网关信封失败、服务缺席都不抛；空返回只显示加载态；整棵树没有 undefined/NaN', async () => {
  // ① 服务 reject：整条不渲染，且不打印、不抛出。
  const rejected = await mount({ service: makeService({ error: Object.assign(new Error('读不动'), { code: 'summary-failed' }) }) })
  assert.equal(rejected.tree, null, '一路失败且没有兜底 → 整条不渲染，不占位')
  assert.equal(rejected.consoleCalls.length, 0, '失败必须静默：不刷控制台')
  assertNoBadText(rejected.first, 'reject 时的加载态')
  assert.doesNotThrow(() => paint(rejected.react, rejected.Chip, rejected.props), '再渲染一次也不许抛')

  // ② 网关信封里是失败（unwrap 会 throw）：同上。
  const enveloped = await mount({ service: makeService({ raw: { ok: false, error: { code: 'summary-failed', message: '读不动' } } }) })
  assert.equal(enveloped.tree, null)
  assertNoBadText(enveloped.first, '信封失败时的加载态')

  // ③ 服务返回空对象（normalize 认不出来）：不崩，显示加载态而不是 NaN。
  const empty = await mount({ service: makeService({ raw: { ok: true, value: {} } }) })
  assert.ok(empty.tree, '空返回时不崩，也不是整条消失')
  const emptyText = collectText(empty.tree).join('｜')
  assert.match(emptyText, /…/, '拿不到数时显示省略号占位')
  assertNoBadText(empty.tree, '空返回')

  // ④ 服务根本不在（宿主半边没装）→ 整条不渲染；一次 RPC 都不该发。
  const absent = await mount({})
  assert.equal(absent.tree, null, '没有任何数据来源时整条不渲染')
  assertNoBadText(absent.first, '服务缺席时的输出')

  // ⑤ 服务缺席但有宿主投影兜底：显示本会话合计，不画拿不到的全局。
  const projected = await mount({
    props: {
      useSessions: (selector) => selector({
        projectionsBySession: {
          s1: { values: { tokenUsage: { uncachedInputTokens: 2048, outputTokens: 512, cacheReadTokens: 4096, cacheWriteTokens: 0 } } },
        },
      }),
    },
  })
  assert.ok(projected.tree, '投影兜底时必须渲染')
  const projectedText = collectText(projected.tree).join('｜')
  assert.match(projectedText, /本会话/)
  assert.match(projectedText, /6\.7K/, '2048 + 512 + 4096 = 6656 → 6.7K')
  assert.ok(!projectedText.includes('全部历史'), '投影给不出全局时别挂一个永远 "…" 的标签')
  assertNoBadText(projected.tree, '投影兜底')
})

// ---------- 5. 点击展开 ----------
test('点击展开：两张按模型的表（本会话 / 全部历史），Esc 收起', async () => {
  const service = makeService({ value: SUMMARY })
  const { tree, react, Chip, props } = await mount({ service })

  const button = chipButton(tree)
  button.props.onClick()
  await tick() // 让浮层要读的那份数据落地
  const opened = paint(react, Chip, props)

  const panels = collectByRole(opened, 'token-usage-panel')
  assert.equal(panels.length, 1, '点一下展开浮层')
  assert.equal(chipButton(opened).props['aria-expanded'], 'true')

  const panelText = collectText(panels[0]).join('｜')
  assert.match(panelText, /本会话/, '第一张表：本会话')
  assert.match(panelText, /全部历史/, '第二张表：全部历史')
  assert.match(panelText, /模型/, '表头有「模型」列')
  assert.match(panelText, /请求/, '表头有「请求」列')
  // 本会话那一行：模型名 + 请求数 + 输入 / 输出 / 缓存读（紧凑格式）。
  assert.match(panelText, /provider-a \/ deepseek\/deepseek-v4\.1-flash/, '按「渠道 / 模型」显示模型行')
  assert.match(panelText, /1\.0K/, '输入 1000 → 1.0K')
  assert.match(panelText, /12\.0K/, '缓存读 12000 → 12.0K')
  assert.match(panelText, /暂无数据/, '全局 models 为空 → 空态文字（不是空白）')
  assert.ok(collectButtons(panels[0]).some((node) => collectText(node).join('') === '刷新'), '浮层里给刷新')
  assertNoBadText(opened, '展开')

  // 浮层里的「刷新」走 remote.tokenUsage.refresh()——宿主描述符是**零参**，多传一个都会被网关拒。
  const refreshButton = collectButtons(panels[0]).find((node) => collectText(node).join('') === '刷新')
  refreshButton.props.onClick()
  await tick()
  await tick()
  assert.deepEqual(service.refreshCalls, [0], '点了就真调一次 refresh，且是零参')
  assert.ok(service.summaryCalls.length >= 2, '重扫之后再取一次数')

  // Esc 收起：实现用 document.addEventListener('keydown')，测试里手动触发注册过的回调。
  fakeDocument.fire('keydown', { key: 'Escape' })
  const closed = paint(react, Chip, props)
  assert.equal(collectByRole(closed, 'token-usage-panel').length, 0, 'Esc 之后浮层必须消失')
  assert.equal(chipButton(closed).props['aria-expanded'], 'false')
  // 收起后再按一次 Esc 也不能炸。
  assert.doesNotThrow(() => fakeDocument.fire('keydown', { key: 'Escape' }))
})

// ---------- 6. 清理 ----------
test('清理：ctx.effect 交的 disposer 与槽位 disposer 都不抛、重复调用安全', async () => {
  const harness = bootstrap({ service: makeService({ value: SUMMARY }) })
  assert.equal(harness.effects.length, 1, 'apply 用 ctx.effect 交了一条可回收的副作用（$mount）')
  assert.equal(harness.slotDisposers.length, 1, '槽位注册也交了一个 disposer')

  await tick() // 让 $mount 落定
  const { dispose } = harness.effects[0]
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
  assert.doesNotThrow(() => dispose(), '重复调用不许抛')
  assert.ok(harness.unmounts() >= 1, '卸载时要把 $mount 返回的卸载函数调掉')

  assert.equal(harness.slotDisposers.length, 1)
  assert.doesNotThrow(() => harness.slotDisposers[0]())
  assert.doesNotThrow(() => harness.slotDisposers[0](), '槽位 disposer 重复调用也不许抛')

  // `apply` 自己不返回 disposer（回收走 ctx.effect）——用一份新的 ctx 验，别搅乱上面的计数。
  const fresh = bootstrap({ service: makeService({ value: SUMMARY }) })
  assert.equal(fresh.exportsObject.apply(fresh.ctx), undefined, 'apply 只登记，不返回 disposer')
  // 同一个 ctx 上重复 apply 也不许抛（至少做到"不炸"）。
  assert.doesNotThrow(() => harness.exportsObject.apply(harness.ctx))
})

// ---------- 7. 只 require 平台种子 ----------
test('源码只 require 平台种子：没有 @deepseek-ai/，没有 fetch(\'/api/', () => {
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  // `react-dom` 是 2026-11-10 为 `createPortal` 加的：浮层必须挂到 body，否则会被会话头部裁成一条线。
  // 它在白名单里（同写法见 `lib/client.js:9`）。
  assert.deepEqual([...new Set(requires)], ['react', 'react-dom'], '只准 require react 与 react-dom')
  const allowed = new Set(['react', 'react-dom', 'react/jsx-runtime', 'cordis'])
  for (const name of requires) assert.ok(allowed.has(name), `不该 require ${name}`)

  assert.ok(!CLIENT_SOURCE.includes('@deepseek-ai/'), '源码里不许出现 @deepseek-ai/ 包名')
  assert.ok(!/fetch\(\s*['"`]\/api\//.test(CLIENT_SOURCE), '源码里不许出现 fetch(\'/api/')
})

// ---------- 8. 浮层必须 portal 到 body（2026-11-10 真机 bug 的回归） ----------
/**
 * 真机症状：点开浮层只看见**一条 0.5px 的灰线**。
 * 根因不是 z-index：宿主的 `conversation.session.header.actions` 在 catalog 里写明
 * 「overflow is clipped and faded before the utilities, so overlays must portal」，
 * 而浮层当时留在那一行 DOM 树里，被裁剪成只剩边框。
 * 这一组断言就是钉死"必须 portal 到 document.body"，防止有人日后为了省一次 require 把它挪回去。
 */
test('浮层 portal 到 document.body、层级 500、点浮层内部不关、点外面才关', async () => {
  const service = makeService({ value: SUMMARY })
  const { tree, react, Chip, props } = await mount({ service })

  chipButton(tree).props.onClick()
  await tick()
  const opened = paint(react, Chip, props)

  const portals = collectPortals(opened)
  assert.equal(portals.length, 1, '展开时必须恰好有一个 portal')
  assert.equal(portals[0].container, fakeDocument.body, 'portal 的容器必须是 document.body（不是会话头部那一行）')
  assert.equal(portals[0].children.length, 1, 'portal 里装的应该就是浮层本身')

  const panels = collectByRole(opened, 'token-usage-panel')
  assert.equal(panels.length, 1)
  assert.equal(portals[0].children[0], panels[0], 'portal 里装的就是浮层节点')

  // 浮层不能同时还是 chip 的直接子节点（那就是被裁剪的那条路）。
  const root = collectByRole(opened, 'token-usage-chip')[0]
  assert.ok(root, '要有 chip 外壳')
  assert.ok(!root.children.includes(panels[0]), '浮层不许再直接挂在 chip 外壳里')

  // 定位：fixed + zIndex 500（与 restart-button 的 `.dshRestartNotices` 同档：正文之上、弹窗之下）。
  const style = panels[0].props.style
  assert.equal(style.position, 'fixed')
  assert.equal(style.zIndex, 500, 'zIndex 必须是 500；4000 会盖住 DSH 自己的设置弹窗')
  assert.ok(style.maxHeight, '必须有 maxHeight 兜住超长内容')

  // 主题 token 必须用真实存在的名字（`bg-l2` 不存在，会永远走兜底、日夜都不生效）。
  const activeRange = collectButtons(panels[0]).find((node) => node.props['aria-pressed'] === 'true')
  assert.ok(activeRange, '要有一个高亮的区间按钮')
  assert.match(activeRange.props.style.background, /--dsw-alias-bg-layer-2/,
    '高亮底色的 token 必须叫 --dsw-alias-bg-layer-2（不是 --dsw-alias-bg-l2）')

  // 点浮层内部不许把自己关掉：portal 之后浮层已不在 rootRef 的子孙里，要靠 panelRef 兜住。
  fakeDocument.fire('mousedown', { target: { __inside: panels[0] } })
  assert.equal(collectByRole(paint(react, Chip, props), 'token-usage-panel').length, 1,
    '点浮层内部不许把自己关掉（这就是 portal 之后最容易被漏掉的那条）')

  // 真点外面才关。
  fakeDocument.fire('mousedown', { target: { __inside: null } })
  assert.equal(collectByRole(paint(react, Chip, props), 'token-usage-panel').length, 0,
    '点浮层外面必须收起')
})
