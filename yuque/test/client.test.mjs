/**
 * The 「语雀」 tab: render tree, click behaviour, and what the page sends over the
 * wire.
 *
 * No DOM, no browser, no dependencies. `client.js` is loaded through a stub
 * `globalThis.__ModuleLoader__`, `require('react')` is a tiny hook-aware stand-in,
 * and the host side of the wire is faked at the remote-service boundary:
 * `ctx.inject(['remote.yuque'])` hands over a service whose methods answer with
 * the `{ok,value}` / `{ok:false,error}` envelope the real gateway uses. So the
 * tests exercise the page's own panel wrapper and `unwrap()` instead of a shortcut
 * past them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_ENTRY = path.join(HERE, '..', 'client.js')

/**
 * Minimal React: `createElement` plus the four hooks the tab uses.
 *
 * Hook slots persist across renders but must be cleared per mount, otherwise one
 * test inherits the previous one's state. `useRef` shares the same slots on
 * purpose: the page keeps a request sequence number there.
 */
function createReact() {
  const slots = []
  let cursor = 0
  let effects = []
  let lastDeps = []
  return {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children: children.flat() } }
    },
    beginPass() { cursor = 0; effects = [] },
    takeEffects() {
      const run = []
      const next = []
      for (const [index, entry] of effects.entries()) {
        const previousDeps = lastDeps[index]
        const changed = entry.deps === undefined
          || !previousDeps || JSON.stringify(previousDeps) !== JSON.stringify(entry.deps)
        next[index] = entry.deps
        if (changed) run.push(entry.fn)
      }
      lastDeps = next
      return run
    },
    reset() { slots.length = 0; cursor = 0; effects = []; lastDeps = [] },
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      const hook = slots[index]
      hook.set = (next) => {
        hook.value = typeof next === 'function' ? next(hook.value) : next
        return hook.value
      }
      return [hook.value, hook.set]
    },
    useEffect(fn, deps) { effects.push({ fn, deps }); return { fn } },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
  }
}

/** Load client.js through the loader stub and materialise its module factory. */
async function loadClient(tag) {
  const captured = []
  const previous = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load: (entry) => captured.push(entry) }
  try {
    await import(`${pathToFileURL(CLIENT_ENTRY).href}?t=${tag ?? Date.now()}`)
  } finally {
    globalThis.__ModuleLoader__ = previous
  }
  assert.equal(captured.length, 1, 'client.js must register exactly one module')
  assert.equal(captured[0].id, 'dsh-plugin-yuque')
  const React = createReact()
  const module = captured[0].factory((name) => {
    if (name === 'react') return React
    throw new Error(`client half must not require "${name}"`)
  })
  return { module, React }
}

/** Every object node reachable from the root, through all props. */
function flatten(node, acc = []) {
  if (!node || typeof node !== 'object') return acc
  acc.push(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) flatten(child, acc)
    } else if (value && typeof value === 'object') {
      flatten(value, acc)
    }
  }
  return acc
}

const collect = (node, predicate) => flatten(node).filter(predicate)

function collectText(node) {
  const parts = []
  for (const item of flatten(node)) {
    for (const child of item.props?.children ?? []) if (typeof child === 'string') parts.push(child)
  }
  return parts.join('\n')
}

// Optional chaining everywhere: `flatten` also visits style objects, and a
// button's own props carry `type: 'button'`, so a props map can look like an
// element with no `props` of its own.
const buttonByText = (tree, text) => collect(tree, (item) => item.type === 'button'
  && (item.props?.children ?? []).some((child) => child === text))[0]
const areaByLabel = (tree, label, type) => collect(tree, (item) => item.type === type
  && item.props?.['aria-label'] === label)[0]
const inputByLabel = (tree, label) => areaByLabel(tree, label, 'input')
const textareaByLabel = (tree, label) => areaByLabel(tree, label, 'textarea')
const listRows = (tree) => collect(tree, (item) => item.type === 'div' && typeof item.props?.onClick === 'function')

/** Let every pending promise chain (and its state updates) settle. */
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * render -> run this pass's effects -> let promises settle, a few times over.
 * Bounded and unconditional: a page whose data arrives in a promise chain needs
 * several passes, and stopping early after an "no new effects" round can leave
 * one stale tree.
 */
async function renderSettled(Component, props, React) {
  const cleanups = []
  const originalError = console.error
  console.error = () => {}
  let tree = null
  try {
    for (let round = 0; round < 6; round += 1) {
      React.beginPass()
      tree = Component(props)
      const effects = React.takeEffects()
      for (const effect of effects) {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      await flush()
    }
  } finally {
    console.error = originalError
  }
  return { tree, cleanups }
}

// ---------- wire fixtures (the host's documented answer shapes) ----------
const view = (overrides = {}) => ({
  tokenConfigured: true,
  loggedIn: true,
  login: 'alice',
  name: 'Alice',
  defaultNamespace: 'alice/mynotes',
  repos: [{ namespace: 'alice/mynotes', name: '我的笔记', docCount: 2 }],
  readOnly: true,
  ...overrides,
})

const listPayload = (overrides = {}) => ({
  items: [
    { id: 101, slug: 'hello', title: 'Hello 世界', updatedAt: '2026-10-02T08:00:00.000Z', public: false, wordCount: 120 },
    { id: 102, slug: 'draft', title: '草稿', updatedAt: null, public: false, wordCount: 3 },
  ],
  total: 2,
  namespace: 'alice/mynotes',
  ...overrides,
})

const docPayload = (overrides = {}) => ({
  id: 101,
  slug: 'hello',
  title: 'Hello 世界',
  body: '# 标题\n\n正文',
  updatedAt: '2026-10-02T08:00:00.000Z',
  wordCount: 120,
  format: 'markdown',
  ...overrides,
})

const ok = (value) => Promise.resolve({ ok: true, value })

/**
 * An override may answer with a bare value (the common case) or with a full
 * envelope, so a failure can be faked exactly as the gateway sends it.
 */
function envelope(result) {
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') return Promise.resolve(result)
  return Promise.resolve({ ok: true, value: result })
}

/**
 * Fake `remote.yuque`. Every call is recorded with its argument count: a
 * zero-parameter method called with one argument is rejected by the gateway
 * before the host method runs, so the count is part of the contract.
 */
function fakeService(overrides = {}) {
  const calls = []
  const record = (name, args, argc) => calls.push({ name, args, argc })
  return {
    calls,
    names: () => calls.map((call) => call.name),
    status: function () {
      record('status', undefined, arguments.length)
      return overrides.status ? envelope(overrides.status()) : ok(view())
    },
    listDocs: function (args) {
      record('listDocs', args, arguments.length)
      return overrides.listDocs ? envelope(overrides.listDocs(args)) : ok(listPayload())
    },
    getDoc: function (args) {
      record('getDoc', args, arguments.length)
      return overrides.getDoc ? envelope(overrides.getDoc(args)) : ok(docPayload())
    },
    saveDoc: function (args) {
      record('saveDoc', args, arguments.length)
      if (overrides.saveDoc) return envelope(overrides.saveDoc(args))
      return ok({ id: 202, slug: 'new-note', title: args.title, updatedAt: '2026-10-22T10:00:00.000Z', created: true })
    },
    deleteDoc: function (args) {
      record('deleteDoc', args, arguments.length)
      return overrides.deleteDoc ? envelope(overrides.deleteDoc(args)) : ok({ ok: true, id: args.id })
    },
    setToken: function (args) {
      record('setToken', args, arguments.length)
      return overrides.setToken ? envelope(overrides.setToken(args)) : ok({ ok: true, login: 'alice' })
    },
  }
}

/**
 * Drive apply(): assert the tab is registered on the conversation view slot,
 * hand the plugin a fake `remote.yuque`, then render exactly what it registered.
 */
function mountTab(module, service, React) {
  React.reset()
  let registered = null
  let mounted = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: (keys, cb) => { if (keys.includes('remote.yuque')) cb({ remote: { yuque: service } }) },
    remote: { $mount: async (contribution) => { mounted = contribution; return () => {} } },
    locale: { register: () => () => {}, bind: () => (key) => key },
    slots: {
      inject: (key, cb) => { assert.equal(key, 'conversation.view', 'the tab belongs to the conversation view row'); cb() },
      register: (options, component) => { registered = { options, component }; return () => {} },
    },
  }
  module.apply(ctx)
  assert.ok(registered, 'must register the conversation.view tab')
  assert.equal(registered.options.name, 'conversation.view')
  assert.equal(registered.options.id, 'yuque')
  assert.equal(registered.options.order, 30, 'right of Git (order 20)')
  assert.equal(typeof registered.options.label, 'function', 'label must be a thunk so it follows the language')
  assert.equal(registered.options.label(), '语雀')
  const injected = registered.options.inject()
  assert.ok(injected.panel, 'the component needs the panel')
  return {
    Component: registered.component,
    props: { panel: injected.panel, t: injected.t },
    contribution: () => mounted,
  }
}

test('setup: one module, six descriptors published, one conversation.view tab', async () => {
  const { module, React } = await loadClient('setup')
  assert.deepEqual(module.inject, ['slots', 'locale', 'remote'])
  const service = fakeService()
  const { contribution } = mountTab(module, service, React)
  await flush()
  const published = contribution()
  assert.ok(published, 'apply() must publish descriptors with ctx.remote.$mount')
  assert.equal(published.package, 'dsh-plugin-yuque')
  assert.deepEqual(published.descriptors.map((item) => item.method), [
    'status', 'listDocs', 'getDoc', 'saveDoc', 'deleteDoc', 'setToken',
  ])
})

test('page: without a token the whole pane is the 「连接语雀」 card', async () => {
  const { module, React } = await loadClient('no-token')
  const service = fakeService({ status: () => view({ tokenConfigured: false, loggedIn: false, login: null, name: null, repos: [] }) })
  const { Component, props } = mountTab(module, service, React)
  const { tree } = await renderSettled(Component, props, React)

  const text = collectText(tree)
  assert.match(text, /连接语雀/)
  assert.match(text, /按钮会打开语雀令牌页；没登录会先跳登录，登录后自动回到这一页。/)
  assert.match(text, /打开语雀令牌页/)
  assert.match(text, /https:\/\/www\.yuque\.com\/settings\/tokens/)
  assert.match(text, /保存并验证/)
  assert.equal(service.calls[0].argc, 0, 'status 必须零实参调用（网关按 JS 参数个数校验）')
  assert.deepEqual(service.names(), ['status'], 'no token -> no list request')

  const boxes = collect(tree, (item) => item.type === 'input' && item.props.type === 'password')
  assert.equal(boxes.length, 1, 'exactly one password box')
  assert.equal(boxes[0].props.value, '', 'the token box must start empty')
  assert.equal(boxes[0].props.autoComplete, 'new-password')
})

test('page: with a token it renders the repo picker, the list, and the status line', async () => {
  const { module, React } = await loadClient('with-token')
  const service = fakeService()
  const { Component, props } = mountTab(module, service, React)
  const { tree } = await renderSettled(Component, props, React)

  const select = collect(tree, (item) => item.type === 'select')[0]
  assert.ok(select, 'a knowledge-base dropdown')
  assert.deepEqual(select.props.value, 'alice/mynotes')
  const options = collect(select, (item) => item.type === 'option')
  assert.equal(options.length, 1)
  assert.equal(options[0].props.children[0], '我的笔记（2）')

  const listCall = service.calls.find((call) => call.name === 'listDocs')
  assert.deepEqual(listCall.args, { namespace: 'alice/mynotes', q: '', limit: 200, offset: 0 })
  assert.equal(listCall.argc, 1)

  const text = collectText(tree)
  assert.match(text, /alice · 我的笔记 · 2 篇/)
  assert.match(text, /Hello 世界/)
  assert.match(text, /草稿/)
  assert.match(text, /2026-10-02 \d{2}:00/, 'the list shows the updated time')
  assert.match(text, /刷新/)
  assert.match(text, /＋ 新建笔记/)
  assert.ok(inputByLabel(tree, '笔记标题'), 'title box')
  assert.ok(textareaByLabel(tree, '正文（Markdown）'), 'body box')
})

test('page: saving a new note calls saveDoc with an empty id (create), then becomes an edit', async () => {
  const { module, React } = await loadClient('save')
  const service = fakeService()
  const { Component, props } = mountTab(module, service, React)
  const first = await renderSettled(Component, props, React)

  inputByLabel(first.tree, '笔记标题').props.onChange({ target: { value: '  周报  ' } })
  textareaByLabel(first.tree, '正文（Markdown）').props.onChange({ target: { value: '第一行\n第二行' } })
  const typed = await renderSettled(Component, props, React)

  const createButton = buttonByText(typed.tree, '创建')
  assert.ok(createButton, 'a new note offers 「创建」')
  assert.ok(!buttonByText(typed.tree, '保存'), '「保存」只有已保存的笔记才有')
  await createButton.props.onClick()
  const { tree } = await renderSettled(Component, props, React)

  const saveCall = service.calls.find((call) => call.name === 'saveDoc')
  assert.deepEqual(saveCall.args, {
    namespace: 'alice/mynotes', id: '', title: '周报', body: '第一行\n第二行', slug: '',
  }, 'id 为空 = 新建；标题两侧空白被去掉')
  assert.equal(saveCall.argc, 1)

  assert.ok(buttonByText(tree, '保存'), 'after a successful create the page is editing a saved note')
  assert.match(collectText(tree), /6 字 \/ 更新于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  assert.ok(service.names().includes('listDocs'), 'the list is refreshed after a save')
})

test('page: deleting needs two clicks; the first one only turns the button red', async () => {
  const { module, React } = await loadClient('delete')
  const service = fakeService()
  const { Component, props } = mountTab(module, service, React)
  const initial = await renderSettled(Component, props, React)

  const rows = listRows(initial.tree)
  assert.equal(rows.length, 2, 'one row per document')
  rows[0].props.onClick()
  const opened = await renderSettled(Component, props, React)
  const getCall = service.calls.find((call) => call.name === 'getDoc')
  assert.deepEqual(getCall.args, { namespace: 'alice/mynotes', id: '101' }, 'id 是字符串（数字会被宿主当成“新建”）')

  const deleteButton = buttonByText(opened.tree, '删除')
  assert.ok(deleteButton)
  assert.ok(!deleteButton.props.disabled, 'a saved note can be deleted')
  deleteButton.props.onClick()
  const armed = await renderSettled(Component, props, React)
  assert.ok(!service.names().includes('deleteDoc'), '第一次点击不能删')
  assert.ok(buttonByText(armed.tree, '再点确认删除'), 'the second click is the confirmation')

  await buttonByText(armed.tree, '再点确认删除').props.onClick()
  const { tree } = await renderSettled(Component, props, React)
  const deleteCall = service.calls.find((call) => call.name === 'deleteDoc')
  assert.deepEqual(deleteCall.args, { namespace: 'alice/mynotes', id: '101', confirm: true })
  assert.equal(deleteCall.argc, 1)
  assert.equal(textareaByLabel(tree, '正文（Markdown）').props.value, '', 'the editor is cleared after a delete')
})

test('page: switching notes with unsaved edits asks window.confirm first', async () => {
  const { module, React } = await loadClient('switch')
  const service = fakeService()
  const { Component, props } = mountTab(module, service, React)
  const initial = await renderSettled(Component, props, React)

  listRows(initial.tree)[0].props.onClick()
  const opened = await renderSettled(Component, props, React)
  assert.equal(textareaByLabel(opened.tree, '正文（Markdown）').props.value, '# 标题\n\n正文')
  textareaByLabel(opened.tree, '正文（Markdown）').props.onChange({ target: { value: '改过了' } })
  const dirty = await renderSettled(Component, props, React)

  const before = service.calls.filter((call) => call.name === 'getDoc').length
  try {
    globalThis.window = { confirm: () => false }
    listRows(dirty.tree)[1].props.onClick()
    await renderSettled(Component, props, React)
    assert.equal(service.calls.filter((call) => call.name === 'getDoc').length, before, '取消 = 不切换')

    globalThis.window.confirm = () => true
    listRows(dirty.tree)[1].props.onClick()
    await renderSettled(Component, props, React)
    const after = service.calls.filter((call) => call.name === 'getDoc')
    assert.equal(after.length, before + 1, '确认后真的切换')
    assert.deepEqual(after[after.length - 1].args, { namespace: 'alice/mynotes', id: '102' })
  } finally {
    delete globalThis.window
  }
})

test('page: a failing status shows one red line and keeps rendering', async () => {
  const { module, React } = await loadClient('status-error')
  const service = fakeService({
    status: () => ({ ok: false, error: { code: 'status-failed', message: '凭据服务不可用' } }),
  })
  const { Component, props } = mountTab(module, service, React)
  const { tree } = await renderSettled(Component, props, React)

  const text = collectText(tree)
  assert.match(text, /status-failed：凭据服务不可用/, 'the host code and message are shown verbatim')
  assert.match(text, /刷新/, 'a way out, not a blank pane')
  assert.ok(collect(tree, (item) => item.type === 'button').length > 0, 'the page still renders')
})

test('page: 「保存并验证」 sends the token once, clears the box and refreshes', async () => {
  const { module, React } = await loadClient('set-token')
  let configured = false
  const service = fakeService({
    status: () => (configured
      ? view()
      : view({ tokenConfigured: false, loggedIn: false, login: null, name: null, repos: [] })),
    setToken: () => { configured = true; return { ok: true, login: 'alice' } },
  })
  const { Component, props } = mountTab(module, service, React)
  const first = await renderSettled(Component, props, React)

  inputByLabel(first.tree, '粘贴个人访问令牌').props.onChange({ target: { value: '  yuque-token  ' } })
  const typed = await renderSettled(Component, props, React)
  await buttonByText(typed.tree, '保存并验证').props.onClick()
  const { tree } = await renderSettled(Component, props, React)

  const tokenCall = service.calls.find((call) => call.name === 'setToken')
  assert.deepEqual(tokenCall.args, { token: 'yuque-token' }, '两侧空白去掉，token 只发一次')
  assert.equal(service.names().filter((name) => name === 'status').length, 2, '成功之后自动刷新一次')
  assert.match(collectText(tree), /alice · 我的笔记 · 2 篇/, '刷新后进入正常界面')
})
