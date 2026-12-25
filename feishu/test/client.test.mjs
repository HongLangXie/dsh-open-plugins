/**
 * Client-half tests for the feishu tab (offline: no browser, no network).
 *
 * What this file pins down:
 * 1. the remote descriptor list the tab publishes (method order + parameter names) -
 *    a drift there renders a tab whose buttons silently do nothing;
 * 2. the "not connected" card still offers a way out (「连接飞书」 + 「去授权」);
 * 3. clicking that button really calls `window.open(url, '_blank', 'noopener,noreferrer')`;
 * 4. once connected, the tab renders the document list and the body editor.
 *
 * The mini React is deliberately small but *re-renders*: `status()` is async, so the
 * connected branch is only reached after a state update - a fake returning fixed
 * values would never exercise it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_ENTRY = path.resolve(HERE, '..', 'client.js')
const PKG = 'dsh-plugin-feishu'
const AUTH_URL = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?client_id=demo&scope=drive%3Adrive%20offline_access'

/**
 * Captured once, at load time: a test that stubs `globalThis.setTimeout` (to record the
 * tab's poll tick without leaving a real 2s timer behind) must not also stall the drain
 * below - `flush()` has to keep using the real timer or it never resolves.
 */
const realSetTimeout = globalThis.setTimeout
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => realSetTimeout(resolve, 0)) }

/**
 * A hook runtime good enough for one component: state/refs/effects are stored by hook
 * order (the tab calls its hooks unconditionally, so the order is stable), and a
 * `setState` marks the tree dirty so `settle()` renders again until it is quiet.
 */
function createHarness() {
  const states = []
  const refs = []
  const effectSlots = []
  let queue = []
  let cursor = 0
  let dirty = false
  let component = null
  let props = null
  let tree = null

  const React = {
    createElement(type, elementProps, ...children) {
      const kids = children.length <= 1 ? children[0] : children
      return { type, props: Object.assign({}, elementProps || {}, { children: kids }) }
    },
    useState(initial) {
      const slot = cursor
      cursor += 1
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        const next = typeof value === 'function' ? value(states[slot]) : value
        if (next !== states[slot]) { states[slot] = next; dirty = true }
      }
      return [states[slot], set]
    },
    useEffect(fn, deps) {
      const slot = cursor
      cursor += 1
      const previous = effectSlots[slot]
      const changed = !previous || !deps || !previous.deps
        || deps.length !== previous.deps.length
        || deps.some((dep, index) => dep !== previous.deps[index])
      if (changed) { effectSlots[slot] = { deps }; queue.push(fn) }
    },
    useRef(initial) {
      const slot = cursor
      cursor += 1
      if (!(slot in refs)) refs[slot] = { current: initial }
      return refs[slot]
    },
  }

  function pass() {
    cursor = 0
    tree = component(props)
    // Effects queued by *this* render must run before the caller looks at `dirty`:
    // running only the previous wave leaves the mount-time `status()` fetch unstarted,
    // so the tree would never leave its first paint.
    for (let wave = 0; wave < 10 && queue.length; wave += 1) {
      const effects = queue
      queue = []
      for (const fn of effects) fn()
    }
  }

  return {
    React,
    /** Render, await pending promises, re-render until no state changed (bounded). */
    async settle(nextComponent, nextProps) {
      component = nextComponent
      props = nextProps
      pass()
      for (let i = 0; i < 25; i += 1) {
        await flush()
        if (!dirty) return tree
        dirty = false
        pass()
      }
      throw new Error('the component never settled (possible render loop)')
    },
  }
}

function textOf(node) {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.props === undefined) return ''
  return textOf(node.props.children)
}

function collect(node, predicate, out = []) {
  if (node == null || typeof node === 'string') return out
  if (Array.isArray(node)) { node.forEach((child) => collect(child, predicate, out)); return out }
  if (node.type && predicate(node)) out.push(node)
  if (node.props) collect(node.props.children, predicate, out)
  return out
}

/** Load client.js through the host loader stub and capture what `apply()` registers. */
async function loadClient() {
  const registered = []
  const registrations = []
  const previous = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load: (entry) => registered.push(entry) }
  try {
    await import(`${pathToFileURL(CLIENT_ENTRY).href}?t=${Date.now()}`)
  } finally {
    globalThis.__ModuleLoader__ = previous
  }
  assert.equal(registered.length, 1, 'client.js must register exactly one CJS factory')
  assert.equal(registered[0].id, PKG, 'the module id is the package name')

  const harness = createHarness()
  const exports = registered[0].factory((name) => {
    assert.equal(name, 'react', 'the client half may only require "react"')
    return harness.React
  })

  let mounted = null
  let captured = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: (keys, cb) => { cb({ remote: { feishu: {} } }) },
    remote: { $mount: async (contribution) => { mounted = contribution; return () => {} } },
    slots: {
      inject: (key, cb) => cb(),
      register: (entry, Component) => {
        // 两个 slot：页签（conversation.view）与设置页（settings.section）。
        registrations.push({ name: entry && entry.name, entry, Component })
        if (entry && entry.name === 'conversation.view') captured = { entry, Component }
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  await flush()
  assert.ok(mounted, 'apply() must publish descriptors with ctx.remote.$mount')
  assert.ok(captured, 'apply() must register the tab into the conversation view slot')
  const names = registrations.map((item) => item.name)
    assert.ok(names.includes('conversation.view'), '页签 slot')
  assert.ok(names.includes('settings.section'), '设置页 slot（数值在设置里改，不用找会话）')
  return { harness, mounted, entry: captured.entry, Component: captured.Component, registrations }
}

/** `entry.inject()` is the tab's own prop factory: panel + translator. */
function tabProps(entry, panel) {
  return Object.assign({}, entry.inject(), { panel, t: undefined })
}

test('wire: the descriptor list matches the host contract, in order', async () => {
  const { mounted } = await loadClient()
  assert.equal(mounted.package, PKG)
  const expected = [
    ['status', []],
    ['authUrl', []],
    ['authPoll', []],
    ['search', ['q', 'count']],
    ['list', ['folderToken', 'pageToken']],
    ['getDoc', ['id', 'type', 'refresh']],
    ['saveDoc', ['id', 'title', 'body', 'folderToken']],
    ['deleteDoc', ['id', 'type']],
    ['clearCache', ['scope']],
    ['preview', ['text']],
    ['getSettings', []],
    ['updateSettings', ['patch']],
    ['createFolder', ['name', 'folderToken']],
    ['renameDoc', ['id', 'name', 'docType']],
    ['moveDoc', ['id', 'folderToken', 'docType']],
    ['localSearch', ['q', 'limit']],
    ['deleteFolder', ['id']],
    ['renameFolder', ['id', 'name', 'parentToken']],
    ['syncLocal', []],
    ['getImages', ['id']],
  ]
  assert.deepEqual(mounted.descriptors.map((item) => item.method), expected.map((item) => item[0]))
  mounted.descriptors.forEach((descriptor, index) => {
    const [method, params] = expected[index]
    assert.equal(descriptor.id, `${PKG}#feishu/${method}`)
    assert.equal(descriptor.service, 'feishu')
    assert.equal(descriptor.namespace, 'feishu')
    assert.equal(descriptor.invocation.kind, 'direct')
    assert.deepEqual(descriptor.parameters.map((item) => item.name), params, `${method}: parameter names`)
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.wire, parameter.name)
      assert.equal(parameter.source, 'json')
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function', `${method}.${parameter.name}: codec create()`)
    }
    assert.equal(descriptor.result.mode, 'strict')
    assert.equal(typeof descriptor.result.create, 'function')
  })
  // Zero-parameter methods are called with no argument at all.
  const zero = mounted.descriptors.filter((item) => item.parameters.length === 0).map((item) => item.method)
  assert.deepEqual(zero, ['status', 'authUrl', 'authPoll', 'getSettings', 'syncLocal'], '零参方法（含 syncLocal）')
})

test('view: not connected shows the card and 「去授权」 opens the authorize page', async () => {
  const { harness, entry, Component } = await loadClient()
  const openCalls = []
  const timers = []
  const saved = { window: globalThis.window, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  globalThis.window = { open: (...args) => { openCalls.push(args) } }
  // The poll effect would otherwise leave a real 2s timer behind.
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  globalThis.clearTimeout = () => {}
  try {
    const panel = {
      subscribe: () => () => {},
      available: () => true,
      status: async () => ({ configured: false, error: null }),
      authUrl: async () => ({ url: AUTH_URL, redirect: 'http://127.0.0.1:8765/feishu/callback' }),
      authPoll: async () => ({ pending: true, ok: false }),
      list: async () => ({ items: [], nextPageToken: '' }),
      search: async () => ({ items: [], count: 0 }),
      getDoc: async () => ({}),
    }
    const tree = await harness.settle(Component, tabProps(entry, panel))
    const text = textOf(tree)
    assert.match(text, /连接飞书/)
    assert.match(text, /去授权/)
    const button = collect(tree, (node) => node.type === 'button' && textOf(node).includes('去授权'))[0]
    assert.ok(button, 'the authorize button must exist')
    await button.props.onClick()
    // The click's state updates only mark the tree dirty: outside `settle()` nothing
    // re-renders, and the poll effect only schedules its tick on that next render.
    await harness.settle(Component, tabProps(entry, panel))
    await flush()
    assert.equal(openCalls.length, 1, 'clicking must open exactly one tab')
    assert.deepEqual(openCalls[0], [AUTH_URL, '_blank', 'noopener,noreferrer'])
    assert.ok(timers.length >= 1, 'the poll effect must schedule its next tick')
  } finally {
    globalThis.window = saved.window
    globalThis.setTimeout = saved.setTimeout
    globalThis.clearTimeout = saved.clearTimeout
  }
})

test('view: 授权过期（reauthRequired）自动打开一次授权页，卡片给出「重新授权」与链接', async () => {
  const { harness, entry, Component } = await loadClient()
  const openCalls = []
  const timers = []
  const saved = { window: globalThis.window, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  globalThis.window = { open: (...args) => { openCalls.push(args) } }
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length }
  globalThis.clearTimeout = () => {}
  try {
    let authUrlCalls = 0
    const panel = {
      subscribe: () => () => {},
      available: () => true,
      status: async () => ({
        configured: false, reauthRequired: true,
        error: '飞书：令牌刷新失败（oauth-20037）—— 需要重新授权。',
      }),
      authUrl: async () => {
        authUrlCalls += 1
        return { url: AUTH_URL, redirect: 'http://127.0.0.1:8765/feishu/callback' }
      },
      authPoll: async () => ({ pending: true, ok: false }),
      list: async () => ({ items: [], nextPageToken: '' }),
      search: async () => ({ items: [], count: 0 }),
      getDoc: async () => ({}),
    }
    const tree = await harness.settle(Component, tabProps(entry, panel))
    const text = textOf(tree)
    assert.match(text, /飞书授权已过期/)
    assert.match(text, /重新授权/)
    assert.match(text, /20037/)
    assert.equal(authUrlCalls, 1, '自动发起一次授权')
    assert.equal(openCalls.length, 1, '自动打开一次授权页')
    assert.deepEqual(openCalls[0], [AUTH_URL, '_blank', 'noopener,noreferrer'])
    const link = collect(tree, (node) => node.type === 'a' && node.props && node.props.href === AUTH_URL)[0]
    assert.ok(link, '弹窗被拦时卡片里要有可点的授权链接')
    assert.ok(timers.length >= 1, '轮询等待回调')
  } finally {
    globalThis.window = saved.window
    globalThis.setTimeout = saved.setTimeout
    globalThis.clearTimeout = saved.clearTimeout
  }
})

test('view: connected renders the list and the body editor', async () => {
  const { harness, entry, Component } = await loadClient()
  const panel = {
    subscribe: () => () => {},
    available: () => true,
    status: async () => ({
      configured: true, login: 'demo', name: 'demo', expiresAt: null,
      target: { folderToken: '', name: '我的空间' }, docsCount: 1, error: null,
    }),
    authUrl: async () => ({ url: AUTH_URL }),
    authPoll: async () => ({ pending: false, ok: false }),
    list: async () => ({ items: [{ id: 'docx1', title: '读书笔记', type: 'docx', url: null, updatedAt: null }], nextPageToken: '' }),
    search: async () => ({ items: [], count: 0 }),
    getDoc: async () => ({ id: 'docx1', title: '读书笔记', body: '正文', updatedAt: null, url: null }),
  }
  const tree = await harness.settle(Component, tabProps(entry, panel))
  const text = textOf(tree)
  assert.match(text, /读书笔记/)
  assert.ok(!text.includes('＋笔记'), '侧边栏不应出现「＋笔记」按钮（改为悬停 ＋ 弹窗）')
  const areas = collect(tree, (node) => node.type === 'textarea')
  assert.equal(areas.length, 0, 'reading mode renders Markdown blocks, not a raw editor')
  // The view mode lives behind one dropdown (阅读 / 源码 / 实时).
  const menus = (node) => typeof node.type === 'function' && node.props && Array.isArray(node.props.items)
  const modeMenu = collect(tree, menus).find((node) => node.props.items.some((item) => item.id === 'live'))
  assert.ok(modeMenu, 'there must be a mode dropdown')
  assert.deepEqual(modeMenu.props.items.map((item) => item.name), ['阅读', '源码', '实时'], 'all three modes are listed')
  await modeMenu.props.onToggle()
  const opened = await harness.settle(Component, tabProps(entry, panel))
  assert.equal(collect(opened, menus).find((node) => node.props.items.some((item) => item.id === 'live')).props.open, true, 'toggling opens the list')
  const inputs = collect(tree, (node) => node.type === 'input')
  assert.ok(inputs.length >= 1, 'the title input (and the search box) must exist')
})

test('view: 「保存」 really calls saveDoc with the pane content, and 「删除」 needs two clicks', async () => {
  const { harness, entry, Component } = await loadClient()
  const calls = []
  const panel = {
    subscribe: () => () => {},
    available: () => true,
    status: async () => ({
      configured: true, login: 'demo', name: 'demo', expiresAt: null,
      target: { folderToken: 'fld1', name: '我的空间' }, docsCount: 1, error: null,
    }),
    authUrl: async () => ({ url: AUTH_URL }),
    authPoll: async () => ({ pending: false, ok: false }),
    list: async () => ({ items: [{ id: 'sht1', title: '读书笔记', type: 'sheet', url: null, updatedAt: null }], nextPageToken: '' }),
    search: async () => ({ items: [], count: 0 }),
    getDoc: async () => ({ id: 'sht1', title: '读书笔记', body: '正文', updatedAt: null, url: null }),
    saveDoc: async (id, title, body, folderToken) => { calls.push(['saveDoc', id, title, body, folderToken]); return { id: 'sht1', url: null, created: false } },
    deleteDoc: async (id, type) => { calls.push(['deleteDoc', id, type]); return { id, type, taskId: '', deleted: true } },
  }
  let tree = await harness.settle(Component, tabProps(entry, panel))
  // Open the document first so the pane has an id (save then appends, delete becomes possible).
  const item = collect(tree, (node) => node.type === 'div' && typeof node.props.onClick === 'function' && textOf(node).includes('读书笔记'))[0]
  assert.ok(item, 'the document row must be clickable')
  await item.props.onClick()
  await flush()
  tree = await harness.settle(Component, tabProps(entry, panel))

  const saveButton = collect(tree, (node) => node.type === 'button' && textOf(node).trim() === '保存')[0]
  assert.ok(saveButton, 'the save button must exist')
  assert.notEqual(saveButton.props.disabled, true, 'the save button must be enabled now')
  await saveButton.props.onClick()
  await flush()
  assert.equal(calls.length, 1, 'one save call')
  assert.deepEqual(calls[0], ['saveDoc', 'sht1', '读书笔记', '正文', 'fld1'])

  tree = await harness.settle(Component, tabProps(entry, panel))
  const del = () => collect(tree, (node) => node.type === 'button' && /^删除$|再点一次删除/.test(textOf(node).trim()))[0]
  const first = del()
  assert.ok(first, 'a delete button must exist for an open document')
  await first.props.onClick()
  tree = await harness.settle(Component, tabProps(entry, panel))
  assert.equal(calls.filter((c) => c[0] === 'deleteDoc').length, 0, 'the first click only arms')
  assert.match(textOf(tree), /再点一次/)
  const second = del()
  await second.props.onClick()
  await flush()
  assert.deepEqual(calls.filter((c) => c[0] === 'deleteDoc'), [['deleteDoc', 'sht1', 'sheet']])
})
test('reading themes: one dropdown holds all five and a pick becomes the value', async () => {
  const { harness, entry, Component } = await loadClient()
  const panel = {
    subscribe: () => () => {},
    available: () => true,
    status: async () => ({ configured: true, login: 'demo', name: 'demo', expiresAt: null, target: { folderToken: 'fld1', name: '我的空间' }, docsCount: 1, error: null }),
    authUrl: async () => ({ url: AUTH_URL }),
    authPoll: async () => ({ pending: false, ok: false }),
    list: async () => ({ items: [{ id: 'docx1', title: '读书笔记', type: 'docx', url: null, updatedAt: null }], nextPageToken: '' }),
    search: async () => ({ items: [], count: 0 }),
    getDoc: async () => ({ id: 'docx1', title: '读书笔记', body: '# 标题', updatedAt: null, url: null, blocks: [{ type: 'heading', level: 1, runs: [{ text: '标题' }] }], cached: false, fetchedAt: 0, ttlMinutes: 30 }),
  }
  const menus = (node) => typeof node.type === 'function' && node.props && Array.isArray(node.props.items)
  const themeOf = async (tree) => collect(tree, menus).find((node) => node.props.items.some((item) => item.id === 'paper'))
  let tree = await harness.settle(Component, tabProps(entry, panel))
  const theme = await themeOf(tree)
  assert.ok(theme, 'the theme dropdown must exist')
  assert.deepEqual(theme.props.items.map((item) => item.id), ['plain', 'paper', 'dark', 'neon', 'mono'])
  assert.equal(theme.props.value, 'paper', 'default theme is 纸张')
  assert.equal(theme.props.open, false, 'the list stays closed until asked for')
  await theme.props.onToggle()
  tree = await harness.settle(Component, tabProps(entry, panel))
  assert.equal((await themeOf(tree)).props.open, true, 'toggling opens the list')
  await (await themeOf(tree)).props.onPick('dark')
  tree = await harness.settle(Component, tabProps(entry, panel))
  assert.equal((await themeOf(tree)).props.value, 'dark', 'the picked theme becomes the value')
})
