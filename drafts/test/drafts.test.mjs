/**
 * client.js tests — the parts that fail quietly in a browser: `window.__ModuleLoader__`, `localStorage`,
 * `require('react')` and `ctx` are stubbed; the overlay is rendered through a React stand-in.
 *
 * Run: node --test test/
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_SOURCE = await readFile(path.join(pluginDir, 'client.js'), 'utf8')
const PACKAGE = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const PATCH = await readFile(path.join(pluginDir, 'cordis.patch.yml'), 'utf8')

const NS = 'drafts'
const OVERLAY = 'shell.overlay'
const CONFIRM_MS = 4000

/** Minimal React stand-in: enough for `apply` to finish (no component render). */
const ReactStub = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

/**
 * Storage stand-in (`setItem` / `removeItem` mutate `entries`, so a test can read it back).
 * @param {Record<string, string>} entries - key → raw value.
 */
function makeStorage(entries) {
  const keys = Object.keys(entries)
  const has = (key) => Object.prototype.hasOwnProperty.call(entries, key)
  const sync = () => {
    for (const key of keys.slice()) if (!has(key)) keys.splice(keys.indexOf(key), 1)
    for (const key of Object.keys(entries)) if (!keys.includes(key)) keys.push(key)
  }
  return {
    get length() { return keys.length },
    key: (index) => (index >= 0 && index < keys.length ? keys[index] : null),
    getItem: (key) => (has(key) ? entries[key] : null),
    setItem: (key, value) => { entries[key] = String(value); sync() },
    removeItem: (key) => { delete entries[key]; sync() },
  }
}

const draftValue = (draft) => JSON.stringify({ draft, view: null, viewRequest: null })

/** Evaluate client.js once and return the factory result. */
function loadClient(options = {}) {
  const loads = []
  const fakeWindow = {
    __ModuleLoader__: { load: (config) => loads.push(config) },
    localStorage: options.storage ?? makeStorage({}),
    addEventListener() {},
    removeEventListener() {},
  }
  const react = options.react ?? ReactStub
  const fakeRequire = (name) => {
    if (name === 'react') return react
    throw new Error(`client.js 只准 require 平台种子，不该 require ${name}`)
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', 'console', CLIENT_SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })
  const registration = loads[0]
  const exportsObject = registration.factory(fakeRequire)
  return { registration, exportsObject, fakeWindow }
}

// ---------- shape ----------

test('client.js 的形态：惰性 CJS 工厂，只 require 平台种子，没有 ESM 语句', () => {
  const { registration, exportsObject } = loadClient()
  assert.ok(registration, '必须调用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PACKAGE.name, 'id 必须是包名')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.deepEqual(exportsObject.inject, ['slots', 'locale'], '服务键：slots + locale')

  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
  assert.ok(!CLIENT_SOURCE.includes('@deepseek-ai/'), '不许 require 宿主的 @deepseek-ai/* 包')
  assert.ok(!/const\s+DIAG\s*=/.test(CLIENT_SOURCE), '临时诊断开关已删除（不留死代码）')
  assert.ok(!CLIENT_SOURCE.includes('data-dsh-drafts-diag'), '诊断标记已删除')
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  assert.deepEqual([...new Set(requires)], ['react'], '只准 require react（平台种子）')
})

test('包声明：客户端半边要被正确声明（缺一处界面就静默不出现）', () => {
  const declared = PACKAGE.exports['./client']
  const resolved = typeof declared === 'string' ? declared : declared && declared.default
  assert.equal(resolved, './client.js', 'exports 必须暴露 ./client（宿主只认这个键）')
  assert.ok(PACKAGE.files.includes('client.js'), 'files 白名单里必须有 client.js')
  assert.equal(PACKAGE.dsh.client.platform, 'web', 'platform 必须是 web')
  assert.deepEqual(PACKAGE.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-slots'])
  assert.equal(PACKAGE.dsh.bundle.patch, './cordis.patch.yml')
})

// ---------- parseDraftText ----------

test('parseDraftText：字符串（旧格式）与 { text }（新格式）都认', () => {
  const { parseDraftText } = loadClient().exportsObject
  const ofDraft = (draft) => parseDraftText(JSON.stringify({ draft }))
  assert.equal(parseDraftText(draftValue('hello 草稿')), 'hello 草稿')
  assert.equal(ofDraft({ text: '新格式', references: [] }), '新格式')
  assert.equal(ofDraft({ text: '带引用', references: [{ path: 'a' }] }), '带引用')
})

test('parseDraftText：坏 JSON、空值、没有 draft 字段一律返回空字符串（不抛）', () => {
  const { parseDraftText } = loadClient().exportsObject
  const bad = [
    '{oops', '', null, undefined, 42, 'null', '[]', JSON.stringify({ view: 'x' }),
    JSON.stringify({ draft: null }), JSON.stringify({ draft: { references: [] } }),
    JSON.stringify({ draft: 7 }), JSON.stringify({ draft: '' }),
  ]
  for (const value of bad) assert.equal(parseDraftText(value), '')
})

// ---------- collectDraftRows ----------

const summariesOf = (rows) => ({ byId: Object.fromEntries(rows.map((row) => [row.id, row])) })
const blankSession = (id, cwd, updatedAt) => ({ id, blank: true, cwd, updatedAt })

test('collectDraftRows：只收空白会话（普通会话即使有草稿也不收）', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const storage = makeStorage({
    'dsh.conversation.blank-1': draftValue('空白会话的草稿'), 'dsh.conversation.real-1': draftValue('普通会话的草稿'),
  })
  const summaries = summariesOf([
    blankSession('blank-1', 'D:/work/alpha', 10), { id: 'real-1', blank: false, cwd: 'D:/work/beta', updatedAt: 20 },
  ])
  const rows = collectDraftRows(storage, summaries, '')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sessionId, 'blank-1')
  assert.equal(rows[0].text, '空白会话的草稿')
  assert.equal(rows[0].directory, 'alpha', '目录名取 cwd 的 basename')
})

test('collectDraftRows：排除当前会话；当前 id 未知时不排除任何会话', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const storage = makeStorage({
    'dsh.conversation.blank-1': draftValue('a'), 'dsh.conversation.blank-2': draftValue('b'),
  })
  const summaries = summariesOf([blankSession('blank-1', 'D:/work/alpha', 10), blankSession('blank-2', 'D:/work/beta', 20)])
  const idsOf = (current) => collectDraftRows(storage, summaries, current).map((row) => row.sessionId)
  assert.deepEqual(idsOf('blank-1'), ['blank-2'])
  assert.deepEqual(idsOf(null), ['blank-2', 'blank-1'], '当前会话未知时两条都要给（宁多勿漏）')
})

test('collectDraftRows：按 updatedAt 从新到旧排序', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const storage = makeStorage({
    'dsh.conversation.old': draftValue('old'), 'dsh.conversation.new': draftValue('new'), 'dsh.conversation.mid': draftValue('mid'),
  })
  const summaries = summariesOf([blankSession('old', 'D:/a', 100), blankSession('new', 'D:/b', 300), blankSession('mid', 'D:/c', 200)])
  const ids = collectDraftRows(storage, summaries, '').map((row) => row.sessionId)
  assert.deepEqual(ids, ['new', 'mid', 'old'])
})

test('collectDraftRows：无草稿 / 只有空白字符 / 会话不在列表里，都不收', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const storage = makeStorage({
    'dsh.conversation.empty': draftValue(''), 'dsh.conversation.spaces': draftValue('   \n\t '),
    'dsh.conversation.unknown': draftValue('宿主不认识的会话'), 'dsh.conversation.contentWidth': '900',
  })
  const summaries = summariesOf([blankSession('empty', 'D:/a', 1), blankSession('spaces', 'D:/b', 2)])
  assert.deepEqual(collectDraftRows(storage, summaries, ''), [])
})

test('collectDraftRows：存储缺失或形状不对时返回空数组（不抛）', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const summaries = summariesOf([blankSession('blank-1', 'D:/a', 1)])
  assert.deepEqual(collectDraftRows(null, summaries, ''), [])
  assert.deepEqual(collectDraftRows({}, summaries, ''), [])
  assert.deepEqual(collectDraftRows(makeStorage({}), undefined, ''), [])
  assert.deepEqual(collectDraftRows(makeStorage({}), null, ''), [])
})

test('collectDraftRows：也接受裸 byId（不只是 { byId } 快照）', () => {
  const { collectDraftRows } = loadClient().exportsObject
  const storage = makeStorage({ 'dsh.conversation.blank-1': draftValue('x') })
  const rows = collectDraftRows(storage, { 'blank-1': blankSession('blank-1', 'D:/a', 1) }, '')
  assert.equal(rows.length, 1)
})

// ---------- clearDraft ----------

test('clearDraft：只把 draft 清空，view 等别的字段原样保留', () => {
  const { clearDraft } = loadClient().exportsObject
  const entries = { 'dsh.conversation.blank-1': JSON.stringify({ draft: { text: 'abc' }, view: 'x' }) }
  assert.equal(clearDraft(makeStorage(entries), 'blank-1'), true)
  const stored = JSON.parse(entries['dsh.conversation.blank-1'])
  assert.equal(stored.draft, '')
  assert.equal(stored.view, 'x', '别人的字段一个都不许动')
})

test('clearDraft：坏 JSON / 形状不对走 removeItem 兜底；没有这条记录时返回 false', () => {
  const { clearDraft } = loadClient().exportsObject
  for (const raw of ['{oops', '[]', '42']) {
    const removed = []
    const storage = {
      getItem: () => raw, removeItem: (key) => removed.push(key),
      setItem: () => { throw new Error('形状不对时不该写回') },
    }
    assert.equal(clearDraft(storage, 'bad'), true)
    assert.deepEqual(removed, ['dsh.conversation.bad'])
  }
  assert.equal(clearDraft({ getItem: () => null }, 'none'), false, '没有记录 = 没清掉')
})

test('clearDraft：storage 缺失或抛错时返回 false，不抛', () => {
  const { clearDraft } = loadClient().exportsObject
  assert.equal(clearDraft(null, 'x'), false)
  assert.equal(clearDraft(undefined, 'x'), false)
  const throwing = { getItem: () => { throw new Error('denied') }, setItem: () => {}, removeItem: () => {} }
  let result
  assert.doesNotThrow(() => { result = clearDraft(throwing, 'x') })
  assert.equal(result, false)
})

// ---------- slot registration ----------

test('插槽注册：只注册 shell.overlay 一条，id/order/locale 精确匹配，composer.dock 已删', () => {
  const { exportsObject } = loadClient()
  const registered = []
  const injected = []
  const effects = []
  const ctx = {
    effect: (fn) => (effects.push(fn()), () => {}),
    locale: {
      register: (namespace, dictionaries) => (registered.push({ namespace, dictionaries }), () => {}),
      bind: (namespace) => (key) => `${namespace}:${key}`,
    },
    slots: {
      inject: (name, callback) => (injected.push(name), callback()),
      register: (options, component) => (registered.push({ options, component }), () => {}),
    },
    get: () => undefined,
  }
  assert.doesNotThrow(() => exportsObject.apply(ctx), 'apply 不许抛')

  // 只有一条挂载：shell.overlay（根作用域，横条钉在右下角）。
  assert.deepEqual(injected, [OVERLAY], '只 inject 一个座位')
  assert.ok(!injected.includes('conversation.composer.dock'), 'composer.dock 座位已删除')
  const localeEntry = registered.find((entry) => entry.dictionaries !== undefined)
  assert.equal(localeEntry.namespace, NS)
  assert.ok(localeEntry.dictionaries.zh && localeEntry.dictionaries.en, '中英文案都要有')
  assert.equal(localeEntry.dictionaries.zh['row.delete'], '删除')
  assert.equal(localeEntry.dictionaries.en['row.delete'], 'Delete')

  const slotEntries = registered.filter((entry) => entry.options !== undefined)
  assert.equal(slotEntries.length, 1, '只允许一条座位注册')
  assert.equal(slotEntries[0].options.name, OVERLAY)
  assert.deepEqual([slotEntries[0].options.id, slotEntries[0].options.order, slotEntries[0].options.locale], ['drafts', 100, NS])
  assert.equal(typeof slotEntries[0].component, 'function')
  assert.ok(!CLIENT_SOURCE.includes('conversation.composer.dock'), '源码里不许再出现 dock 座位名')
  assert.match(PATCH, /id:\s*drafts\s*$/m, 'slot id 与 patch 行 id 一致')

  // Every cleanup the plugin registered must be a function (or absent) — no leaked side effects.
  for (const cleanup of effects) assert.ok(cleanup === undefined || typeof cleanup === 'function')
})

// ---------- rendering ----------

/** Traversable React stand-in with working useState / useEffect / useSyncExternalStore. */
function makeTreeReact() {
  const states = []
  const cleanups = []
  let cursor = 0
  const setAt = (index) => (value) => {
    states[index] = typeof value === 'function' ? value(states[index]) : value
  }
  return {
    cleanups,
    reset() { cursor = 0 },
    api: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], setAt(index)]
      },
      useEffect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      },
      useMemo: (fn) => fn(),
      useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    },
  }
}

function collectText(node, acc = []) {
  if (node === null || node === undefined || node === false) return acc
  if (typeof node === 'string' || typeof node === 'number') return (acc.push(String(node)), acc)
  if (Array.isArray(node)) { for (const child of node) collectText(child, acc); return acc }
  if (node.children) for (const child of node.children) collectText(child, acc)
  return acc
}

function collectNodes(node, predicate, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectNodes(child, predicate, acc); return acc }
  if (predicate(node)) acc.push(node)
  if (node.children) for (const child of node.children) collectNodes(child, predicate, acc)
  return acc
}

/** Nodes carrying a marker attribute (the bar's `data-dsh-drafts` hook). */
const byAttr = (node, attr) => collectNodes(node, (item) => item.props && attr in item.props)
const collectButtons = (node) => collectNodes(node, (item) => item.type === 'button')
const buttonByText = (node, label) => collectButtons(node).find((button) => collectText(button).join('').includes(label))
const draftRowNodes = (node) => collectNodes(node, (item) => item.props && item.props.row && item.props.getWorkspace)

/**
 * Run one scenario with fake timers (`setInterval` scanner + `setTimeout` confirm).
 * @param {(timers: object) => any} body - the scenario.
 */
function withFakeTimers(body) {
  const saved = ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'].map((name) => [name, globalThis[name]])
  const active = new Set()
  const created = []
  const timeouts = []
  const schedule = (list) => (callback, ms) => {
    const handle = { callback, ms }
    active.add(handle)
    list.push(handle)
    return handle
  }
  globalThis.setInterval = schedule(created)
  globalThis.setTimeout = schedule(timeouts)
  const clear = (handle) => active.delete(handle)
  globalThis.clearInterval = clear
  globalThis.clearTimeout = clear
  try {
    return body({ created, active, timeouts })
  } finally {
    for (const [name, value] of saved) globalThis[name] = value
  }
}

/** Bootstrap the plugin with a fake host: slots, locale, sessions service, workspace, storage. */
function bootstrap(options = {}) {
  const react = options.react ?? makeTreeReact()
  const slots = []
  const dictionaries = {}
  const opened = []
  const load = loadClient({ react: react.api, storage: options.storage })
  const services = {
    sessions: { list: { getSnapshot: () => options.snapshot ?? { byId: {} }, subscribe: () => () => {} } },
    uiWorkspace: { openSession: (id) => { if (options.openThrows === true) throw new Error('gone'); opened.push(id) } },
  }
  const ctx = {
    effect: (fn) => (fn(), () => {}),
    locale: {
      register: (namespace, dicts) => ((dictionaries[namespace] = dicts), () => {}),
      bind: (namespace) => (key, params) => String(dictionaries[namespace]?.zh?.[key] ?? key)
        .replace(/\{(\w+)\}/g, (whole, name) => (params?.[name] !== undefined ? String(params[name]) : whole)),
    },
    slots: {
      inject: (name, callback) => callback(),
      register: (slotOptions, component) => (slots.push({ options: slotOptions, component }), () => {}),
    },
    get: (name) => services[name],
  }
  load.exportsObject.apply(ctx)
  return { load, react, slots, opened, services }
}

/** Render the registered overlay wrapper into a traversable tree. */
function render(react, slot, props) {
  react.reset()
  const element = slot.component(props)
  if (element === null || element === undefined) return null
  // The wrapper renders the overlay component; invoke it with the props it received.
  react.reset()
  return element.type(element.props)
}

/** Render the bar once (the scan writes state), expand it, and hand back the first row. */
function mountExpanded(slot, react, props = currentProps) {
  render(react, slot, props)
  buttonByText(render(react, slot, props), '展开').props.onClick()
  const tree = render(react, slot, props)
  const row = draftRowNodes(tree)[0]
  react.reset()
  return { tree, row, rowTree: row.type(row.props) }
}

/** Render one row element for real (the fake React keeps state per cursor slot). */
function renderRow(react, row) {
  react.reset()
  return row.type(row.props)
}

/** Run `body` while `globalThis.navigator` is temporarily replaced, then restore it. */
async function withNavigator(value, body) {
  const realNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value })
  try {
    await body()
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: realNavigator })
  }
}

const currentProps = { sessionId: 'current-session', t: undefined }

test('空状态：当前会话自己的草稿不算，没有可恢复的草稿就什么都不渲染', () => {
  withFakeTimers(() => {
    const storage = makeStorage({ 'dsh.conversation.current-session': draftValue('正在编辑') })
    const snapshot = summariesOf([blankSession('current-session', 'D:/work/alpha', 5)])
    const { react, slots } = bootstrap({ storage, snapshot })
    // First paint: the scan result has not been written back yet — empty either way.
    assert.equal(render(react, slots[0], currentProps), null, '第一次渲染只登记扫描结果，还未重绘')
    assert.equal(render(react, slots[0], currentProps), null, '空态返回 null（诊断行已删除）')
  })
})

test('有草稿时渲染一行横条，展开后列出预览、目录与「打开」「复制」「删除」', () => {
  withFakeTimers(() => {
    const storage = makeStorage({
      'dsh.conversation.blank-1': draftValue('给 alpha 的草稿'), 'dsh.conversation.blank-2': draftValue('给 beta 的草稿'),
    })
    const snapshot = summariesOf([blankSession('blank-1', 'D:/work/alpha', 10), blankSession('blank-2', 'D:/work/beta', 20)])
    const { react, slots } = bootstrap({ storage, snapshot })
    const slot = slots[0]
    assert.equal(render(react, slot, currentProps), null, '第一次渲染只登记扫描结果，还未重绘')

    const tree = render(react, slot, currentProps)
    assert.ok(tree, '有草稿时必须渲染横条')
    assert.equal(byAttr(tree, 'data-dsh-drafts').length, 1, '只允许一条横条')
    assert.equal(byAttr(tree, 'data-dsh-drafts-diag').length, 0, '诊断标记已删除')
    assert.match(collectText(tree).join('｜'), /未发送的草稿 2 条/)
    assert.ok(buttonByText(tree, '展开'), '默认收起')
    assert.equal(collectNodes(tree, (node) => typeof node.type === 'function').length, 0, '收起时不渲染行')

    buttonByText(tree, '展开').props.onClick()
    const expanded = render(react, slot, currentProps)
    assert.ok(buttonByText(expanded, '收起'), '展开之后按钮变成收起')
    const rows = draftRowNodes(expanded)
    assert.equal(rows.length, 2, '两条草稿都要列出来')
    assert.equal(rows[0].props.row.sessionId, 'blank-2', '新的排前面')

    // Render the first row for real: preview + directory + all three actions.
    const rowTree = renderRow(react, rows[0])
    const rowText = collectText(rowTree).join('｜')
    assert.match(rowText, /给 beta 的草稿/)
    assert.match(rowText, /beta/)
    assert.ok(buttonByText(rowTree, '打开'))
    assert.ok(buttonByText(rowTree, '复制'))
    assert.ok(buttonByText(rowTree, '删除'))
  })
})

test('overlay 座位：从快照推出主视图持有的会话，并把它排除在外', () => {
  withFakeTimers(() => {
    const storage = makeStorage({
      'dsh.conversation.live': draftValue('正在编辑'), 'dsh.conversation.blank-1': draftValue('被藏起来的草稿'),
    })
    const live = Object.assign(blankSession('live', 'D:/work/live', 5), { retainedBy: { mainView: 1 } })
    const snapshot = { byId: { live, 'blank-1': blankSession('blank-1', 'D:/work/alpha', 10) } }
    const { react, slots } = bootstrap({ storage, snapshot })
    const overlay = slots.find((slot) => slot.options.name === OVERLAY)
    const props = { useSessions: (select) => select(snapshot) }
    const { tree, row } = mountExpanded(overlay, react, props)
    assert.equal(tree.props.style.position, 'absolute', '浮层样式（唯一形态）')
    assert.match(collectText(tree).join('｜'), /未发送的草稿 1 条/, '主视图持有的那条不算')
    assert.equal(row.props.row.sessionId, 'blank-1', '当前会话自己被排除')
  })
})

test('最多列 5 条，超出的显示「+N 条」', () => {
  withFakeTimers(() => {
    const entries = {}, summaries = []
    for (let index = 0; index < 8; index++) {
      entries[`dsh.conversation.blank-${index}`] = draftValue(`草稿 ${index}`)
      summaries.push(blankSession(`blank-${index}`, `D:/work/w${index}`, index))
    }
    const { react, slots } = bootstrap({ storage: makeStorage(entries), snapshot: summariesOf(summaries) })
    const slot = slots[0]
    render(react, slot, currentProps)
    let tree = render(react, slot, currentProps)
    buttonByText(tree, '展开').props.onClick()
    tree = render(react, slot, currentProps)
    assert.equal(draftRowNodes(tree).length, 5, '只列 5 条')
    assert.match(collectText(tree).join('｜'), /\+3 条/)
  })
})

test('「打开」调用 uiWorkspace.openSession；打不开时行内说一句，不抛到 React 外面', () => {
  withFakeTimers(() => {
    const storage = makeStorage({ 'dsh.conversation.blank-1': draftValue('草稿') })
    const snapshot = summariesOf([blankSession('blank-1', 'D:/work/alpha', 1)])
    const { react, slots, opened } = bootstrap({ storage, snapshot })
    assert.doesNotThrow(() => buttonByText(mountExpanded(slots[0], react).rowTree, '打开').props.onClick())
    assert.deepEqual(opened, ['blank-1'], '必须真的让宿主打开那个会话')

    // The host forgot the session: the click must not throw, and the row says why.
    const failing = bootstrap({ storage, snapshot, openThrows: true })
    const mount = mountExpanded(failing.slots[0], failing.react)
    assert.doesNotThrow(() => buttonByText(mount.rowTree, '打开').props.onClick())
    assert.match(collectText(renderRow(failing.react, mount.row)).join('｜'), /打不开：宿主已不认识该会话/)
  })
})

test('「复制」写剪贴板；剪贴板不可用时不报错', async () => {
  const storage = makeStorage({ 'dsh.conversation.blank-1': draftValue('要复制的内容') })
  const snapshot = summariesOf([blankSession('blank-1', 'D:/work/alpha', 1)])
  const written = []

  await withNavigator({ clipboard: { writeText: (text) => (written.push(text), Promise.resolve()) } }, async () => {
    withFakeTimers(() => {
      const { react, slots } = bootstrap({ storage, snapshot })
      buttonByText(mountExpanded(slots[0], react).rowTree, '复制').props.onClick()
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(written, ['要复制的内容'])
  })

  // No clipboard at all: the click resolves quietly.
  await withNavigator({}, async () => {
    withFakeTimers(() => {
      const { react, slots } = bootstrap({ storage, snapshot })
      assert.doesNotThrow(() => buttonByText(mountExpanded(slots[0], react).rowTree, '复制').props.onClick())
    })
  })
})

test('「删除」两段确认：第一次只是 armed，第二次才真清掉；定时器随卸载回收', () => {
  withFakeTimers((timers) => {
    const entries = { 'dsh.conversation.blank-1': draftValue('要删的草稿') }
    const snapshot = summariesOf([blankSession('blank-1', 'D:/work/alpha', 1)])
    const { react, slots } = bootstrap({ storage: makeStorage(entries), snapshot })
    const mount = mountExpanded(slots[0], react)

    buttonByText(mount.rowTree, '删除').props.onClick()
    assert.match(entries['dsh.conversation.blank-1'], /要删的草稿/, '第一次点击不许动存储')

    // Re-render as React would after `setArmed(true)`: the effect is what arms the timer.
    const armedRow = renderRow(react, mount.row)
    assert.ok(buttonByText(armedRow, '确认删除'), '按钮文案变成「确认删除」')
    assert.equal(timers.timeouts.length, 1, 'armed 之后挂一个复位定时器')
    assert.equal(timers.timeouts[0].ms, CONFIRM_MS)
    buttonByText(armedRow, '确认删除').props.onClick()
    assert.equal(JSON.parse(entries['dsh.conversation.blank-1']).draft, '', '第二次点击才真正清掉')

    assert.ok(timers.timeouts.some((handle) => timers.active.has(handle)), '确认态挂着定时器')
    for (const cleanup of react.cleanups) cleanup()
    assert.equal(timers.timeouts.filter((handle) => timers.active.has(handle)).length, 0, '卸载后不许留下定时器')
  })
})

test('删除成功后该行立刻从列表消失（渲染出的行数减一）', () => {
  withFakeTimers(() => {
    const entries = {
      'dsh.conversation.blank-1': draftValue('甲的草稿'), 'dsh.conversation.blank-2': draftValue('乙的草稿'),
    }
    const snapshot = summariesOf([blankSession('blank-1', 'D:/a', 10), blankSession('blank-2', 'D:/b', 20)])
    const { react, slots } = bootstrap({ storage: makeStorage(entries), snapshot })
    const mount = mountExpanded(slots[0], react)
    const doomed = mount.row.props.row.sessionId
    assert.equal(draftRowNodes(render(react, slots[0], currentProps)).length, 2, '删除前两行')

    buttonByText(renderRow(react, mount.row), '删除').props.onClick()
    buttonByText(renderRow(react, mount.row), '确认删除').props.onClick()
    const after = draftRowNodes(render(react, slots[0], currentProps))
    assert.equal(after.length, 1, '删掉一行后只剩一行')
    assert.ok(!after.some((node) => node.props.row.sessionId === doomed), '被删的那一行必须立刻消失')
  })
})

test('副作用有回收：卸载时清掉定时器并摘掉 storage 监听', () => {
  withFakeTimers((timers) => {
    const storage = makeStorage({ 'dsh.conversation.blank-1': draftValue('草稿') })
    const snapshot = summariesOf([blankSession('blank-1', 'D:/work/alpha', 1)])
    const { react, slots, load } = bootstrap({ storage, snapshot })
    const listeners = []
    load.fakeWindow.addEventListener = (type, listener) => listeners.push({ type, listener })
    load.fakeWindow.removeEventListener = (type, listener) => {
      const index = listeners.findIndex((entry) => entry.type === type && entry.listener === listener)
      if (index !== -1) listeners.splice(index, 1)
    }
    render(react, slots[0], currentProps)
    assert.equal(timers.created.length, 1, '扫描用的是一个定时器')
    assert.equal(listeners.length, 1, '必须监听 storage（其他标签页写草稿时才及时）')

    // Every cleanup must be a function, and calling it must release both side effects.
    assert.ok(react.cleanups.length > 0)
    for (const cleanup of react.cleanups) cleanup()
    assert.equal(timers.active.size, 0, '卸载后不许留下定时器')
    assert.equal(listeners.length, 0, '卸载后不许留下监听')
  })
})
