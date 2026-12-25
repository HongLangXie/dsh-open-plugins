/**
 * The settings page: the render tree, and what the page is allowed to show.
 *
 * No DOM and no browser. `client.js` is loaded through a stub
 * `globalThis.__ModuleLoader__`, `require('react')` is a tiny hook-aware
 * stand-in, and the **host side of the wire** is faked at the remote-service
 * boundary: `ctx.inject(['remote.github'])` hands over a service whose methods
 * answer with the `{ ok, value }` envelope the real host uses.
 *
 * That is deliberate: the test exercises the page's own panel wrapper and
 * `unwrap`, not a shortcut past them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_ENTRY = path.join(HERE, '..', 'client.js')

const TOKEN = 'github_pat_11ABCDEFG0123456789_zyxwvutsrqponmlkjihgfedcba'

/**
 * Minimal React: createElement plus the three hooks the component uses.
 *
 * Two details are not obvious and each cost a debugging round:
 *   - hook slots persist across renders, but must be **cleared per mount**,
 *     otherwise one test inherits the previous test's state;
 *   - `useEffect` returns a descriptor the component throws away, so the shim
 *     has to collect effects while rendering - they are never in the tree.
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
    /** Effects whose deps changed since the previous pass - React's own rule. */
    takeEffects() {
      const run = []
      const next = []
      for (const [index, entry] of effects.entries()) {
        const previousDeps = lastDeps[index]
        const changed = entry.deps === undefined
          ? true
          : !previousDeps || JSON.stringify(previousDeps) !== JSON.stringify(entry.deps)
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
    useRef(initial) { return { current: initial } },
  }
}

/** Load client.js through the loader stub and materialise its module factory. */
async function loadClient(tag) {
  const captured = []
  const previous = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load: (entry) => captured.push(entry) }
  try {
    // A fresh query string defeats the ESM cache, so several tests can load the
    // same file without sharing one loader registry.
    await import(`${pathToFileURL(CLIENT_ENTRY).href}?t=${tag ?? Date.now()}`)
  } finally {
    globalThis.__ModuleLoader__ = previous
  }
  assert.equal(captured.length, 1, 'client.js should register exactly one module')
  const entry = captured[0]
  assert.equal(entry.id, 'dsh-plugin-github')
  const React = createReact()
  const module = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error(`client half must not require "${name}"`)
  })
  return { entry, module, React }
}

/** Every object node reachable from the root, through **all** props. */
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

/** render -> run this pass's effects -> let their promises settle -> render again. */
async function renderSettled(Component, props, React) {
  const pending = []
  const original = console.error
  console.error = () => {}
  const render = () => {
    React.beginPass()
    return Component(props)
  }
  try {
    let tree = render()
    let ran = true
    for (let round = 0; round < 4 && ran; round++) {
      const effects = React.takeEffects()
      ran = effects.length > 0
      for (const effect of effects) {
        const cleanup = effect()
        if (typeof cleanup === 'function') pending.push(cleanup)
      }
      for (let i = 0; i < 8; i++) await Promise.resolve()
      if (ran) tree = render()
    }
    return { tree, pending }
  } finally {
    console.error = original
  }
}

const view = (overrides = {}) => ({
  accounts: [
    { alias: 'work', login: 'alice', apiBase: 'https://api.github.com', isDefault: true, hasToken: true },
    { alias: 'personal', login: null, apiBase: 'https://api.github.com', isDefault: false, hasToken: false },
  ],
  defaultAccount: 'work',
  readOnly: true,
  timeoutMs: 30000,
  maxAccounts: 8,
  credentialsAvailable: true,
  ...overrides,
})

/**
 * Fake `remote.github` service. Answers use the host's envelope shape, and every
 * call is recorded so a test can assert on what the page sent.
 */
function fakeService(overrides = {}) {
  const calls = []
  const answer = (name, args, argc, value) => {
    calls.push({ name, args, argc })
    return Promise.resolve({ ok: true, value })
  }
  return {
    calls,
    names: () => calls.map((call) => call.name),
    status: function (args) {
      return answer('status', args, arguments.length, overrides.status ? overrides.status() : view())
    },
    saveAccount: function (args) {
      return answer('saveAccount', args, arguments.length,
        overrides.saveAccount ? overrides.saveAccount(args) : { message: '已保存账户 ' + args.alias, view: view() })
    },
    removeAccount: function (args) {
      return answer('removeAccount', args, arguments.length,
        overrides.removeAccount ? overrides.removeAccount(args) : { message: '已删除账户 ' + args.alias, view: view() })
    },
    testAccount: function (args) {
      return answer('testAccount', args, arguments.length,
        overrides.testAccount ? overrides.testAccount(args) : {
          ok: true, login: 'bob', name: 'Bob', publicRepos: 3,
          rate: { limit: 5000, remaining: 4999, resetAt: '2030-01-01T00:00:00.000Z' }, elapsedMs: 12,
        })
    },
    toggleDefault: function (args) {
      return answer('toggleDefault', args, arguments.length,
        overrides.toggleDefault ? overrides.toggleDefault(args) : { message: '默认账户已设为 ' + args.alias, view: view() })
    },
    setReadOnly: function (args) {
      return answer('setReadOnly', args, arguments.length,
        overrides.setReadOnly ? overrides.setReadOnly(args) : { message: '已改只读', view: view({ readOnly: args.readOnly }) })
    },
  }
}

/**
 * Drive apply(): register the slot, hand the plugin a fake `remote.github`, then
 * render exactly what it registered.
 */
function mountSection(module, service, React) {
  React.reset()
  let registered = null
  let mounted = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: (keys, cb) => {
      if (keys.includes('remote.github')) cb({ remote: { github: service } })
    },
    remote: { $mount: async (contribution) => { mounted = contribution; return () => {} } },
    slots: {
      inject: (key, cb) => { assert.equal(key, 'settings.section'); cb() },
      register: (options, component) => { registered = { options, component }; return () => {} },
    },
  }
  module.apply(ctx)
  assert.ok(registered, 'must register a settings.section page')
  assert.equal(registered.options.id, 'github')
  assert.equal(registered.options.name, 'settings.section')
  const injected = registered.options.inject()
  assert.ok(injected.panel, 'the component needs the panel')
  return { Component: registered.component, props: { panel: injected.panel }, contribution: () => mounted }
}

const buttonByText = (tree, text) => collect(tree, (item) => item.type === 'button'
  && (item.props.children ?? []).some((child) => child === text))[0]
const inputByLabel = (tree, label) => collect(tree, (item) => item.type === 'input'
  && item.props['aria-label'] === label)[0]

test('setup: registers one module, publishes six descriptors, mounts one settings page', async () => {
  const { module, React } = await loadClient('setup')
  assert.deepEqual(module.inject, ['slots', 'remote'])
  const service = fakeService()
  const { Component, props, contribution } = mountSection(module, service, React)
  await renderSettled(Component, props, React)
  const published = contribution()
  assert.ok(published, 'apply() must publish descriptors with ctx.remote.$mount')
  assert.equal(published.package, 'dsh-plugin-github')
  assert.equal(published.descriptors.length, 6)
  assert.deepEqual(published.descriptors.map((item) => item.method).sort(),
    ['removeAccount', 'saveAccount', 'setReadOnly', 'status', 'testAccount', 'toggleDefault'])
})

test('page: status line, account table, empty password box and the footer rule', async () => {
  const { module, React } = await loadClient('render')
  const service = fakeService()
  const { Component, props } = mountSection(module, service, React)
  const { tree } = await renderSettled(Component, props, React)

  const text = collectText(tree)
  assert.match(text, /2 个账户 · 默认 work · 只读开/)
  assert.deepEqual(service.names(), ['status'], 'opening the page reads status once')
  assert.equal(service.calls[0].argc, 0, 'status 必须不带参数调用：网关按 JS 参数个数校验')

  const password = collect(tree, (item) => item.type === 'input' && item.props.type === 'password')
  assert.equal(password.length, 1, 'exactly one password box')
  assert.equal(password[0].props.value, '', 'the box must start empty (nothing is echoed back)')
  assert.equal(password[0].props.autoComplete, 'new-password')

  for (const label of ['别名', '登录名', '令牌', '默认', '操作']) assert.ok(text.includes(label), `missing column: ${label}`)
  assert.match(text, /已配/)
  assert.match(text, /未配/)
  assert.match(text, /（未填）/)
  assert.match(text, /★/)
  assert.match(text, /令牌只进 DSH 凭据服务，不回显、不写日志。最小权限：Metadata 必读 \+ Contents \/ Issues \/ Pull requests \/ Actions 全 Read。/)
  assert.ok(!JSON.stringify(tree).includes(TOKEN), 'the tree must not contain a token')
})

test('page: 空账户表给出下一步，而不是一片空白', async () => {
  const { module, React } = await loadClient('empty')
  const service = fakeService({ status: () => view({ accounts: [], defaultAccount: null }) })
  const { Component, props } = mountSection(module, service, React)
  const { tree } = await renderSettled(Component, props, React)
  const text = collectText(tree)
  assert.match(text, /0 个账户 · 默认 （无） · 只读开/)
  assert.match(text, /还没有账户：在下面贴一个只读 PAT。/)
})

test('page: 保存并测试 → saveAccount 收到输入、令牌框清空、紧接着 testAccount 并显示结果', async () => {
  const { module, React } = await loadClient('save')
  const service = fakeService()
  const { Component, props } = mountSection(module, service, React)
  const first = await renderSettled(Component, props, React)

  inputByLabel(first.tree, '账户别名').props.onChange({ target: { value: 'personal' } })
  inputByLabel(first.tree, 'PAT 令牌').props.onChange({ target: { value: TOKEN } })
  const afterTyping = await renderSettled(Component, props, React)

  assert.equal(inputByLabel(afterTyping.tree, 'PAT 令牌').props.value, TOKEN)
  await buttonByText(afterTyping.tree, '保存并测试').props.onClick()
  const { tree } = await renderSettled(Component, props, React)

  const saveCall = service.calls.find((call) => call.name === 'saveAccount')
  assert.deepEqual(saveCall.args, {
    alias: 'personal', token: TOKEN, apiBase: '', login: '', makeDefault: false,
  })
  assert.equal(saveCall.argc, 1, 'saveAccount 的参数个数必须与描述符一致（1 个）')
  assert.equal(inputByLabel(tree, 'PAT 令牌').props.value, '', '保存成功后必须清空令牌框')

  const testCall = service.calls.find((call) => call.name === 'testAccount')
  assert.deepEqual(testCall.args, { alias: 'personal' }, '保存后立刻测试同一个别名')
  assert.match(collectText(tree), /测试结果：personal/)
  assert.match(collectText(tree), /登录成功：bob/)
  assert.match(collectText(tree), /额度 4999\/5000/)
  assert.ok(!JSON.stringify(tree).includes(TOKEN), '令牌不能出现在渲染树里')
})

test('page: 删除要点两次，第一次只把按钮变红', async () => {
  const { module, React } = await loadClient('delete')
  const service = fakeService()
  const { Component, props } = mountSection(module, service, React)
  const first = await renderSettled(Component, props, React)

  const [deleteButton] = collect(first.tree, (item) => item.type === 'button'
    && (item.props.children ?? []).includes('删除'))
  assert.notEqual(deleteButton.props.style.color, '#e88585', '第一次点击之前不该是红的')
  await deleteButton.props.onClick()
  const armed = await renderSettled(Component, props, React)
  assert.ok(!service.names().includes('removeAccount'), '第一次点击不能删')
  assert.match(collectText(armed.tree), /再点一次确认删除 work（会连同它的 PAT 一起清掉）/)

  const confirmButton = buttonByText(armed.tree, '再点确认')
  assert.ok(confirmButton, '第二次点击的按钮要变成「再点确认」')
  assert.equal(confirmButton.props.style.color, '#e88585', '点一次之后要变红')
  await confirmButton.props.onClick()
  await renderSettled(Component, props, React)
  const call = service.calls.find((item) => item.name === 'removeAccount')
  assert.deepEqual(call.args, { alias: 'work' })
})

test('page: 关只读也要两次；第二次带 confirm: true', async () => {
  const { module, React } = await loadClient('readonly')
  const service = fakeService()
  const { Component, props } = mountSection(module, service, React)
  const first = await renderSettled(Component, props, React)

  await buttonByText(first.tree, '关闭只读').props.onClick()
  const armed = await renderSettled(Component, props, React)
  assert.ok(!service.names().includes('setReadOnly'), '第一次点击不能关只读')
  assert.match(collectText(armed.tree), /再点一次确认关闭/)

  await buttonByText(armed.tree, '再点确认关闭').props.onClick()
  const { tree } = await renderSettled(Component, props, React)
  const call = service.calls.find((item) => item.name === 'setReadOnly')
  assert.deepEqual(call.args, { readOnly: false, confirm: true })
  assert.ok(buttonByText(tree, '切回只读'), '关掉之后按钮要变成「切回只读」')
})

test('page: 每行的「设为默认」调 toggleDefault，不碰表单', async () => {
  const { module, React } = await loadClient('default')
  const service = fakeService()
  const { Component, props } = mountSection(module, service, React)
  const first = await renderSettled(Component, props, React)

  const [defaultButton] = collect(first.tree, (item) => item.type === 'button'
    && (item.props.children ?? []).includes('设为默认'))
  await defaultButton.props.onClick()
  await renderSettled(Component, props, React)
  const call = service.calls.find((item) => item.name === 'toggleDefault')
  assert.deepEqual(call.args, { alias: 'work' })
})

test('page: 宿主半边缺席时降级渲染，而不是白屏', async () => {
  const { module, React } = await loadClient('degraded')
  React.reset()
  let registered = null
  const waiting = []
  module.apply({
    effect: (fn) => { fn(); return () => {} },
    inject: (keys, cb) => { if (keys.includes('remote.github')) waiting.push(cb) },
    // $mount also fails here: the host half may not have registered its typert
    // invocations yet. That must not throw out of apply() or blank the page.
    remote: { $mount: async () => { throw new Error('typert not ready') } },
    slots: {
      inject: (key, cb) => cb(),
      register: (options, component) => { registered = { options, component }; return () => {} },
    },
  })
  assert.ok(registered, 'must register a settings.section page even without the host half')
  const panel = registered.options.inject().panel
  const { tree } = await renderSettled(registered.component, { panel }, React)
  const text = collectText(tree)
  assert.match(text, /GitHub（PAT 多账户）/)
  assert.match(text, /只读降级模式/)
  assert.match(text, /补齐办法/)
  assert.ok(collect(tree, (item) => item.type === 'input').length > 0, 'the page stays usable')
  assert.deepEqual(waiting.length, 1, 'it waits for remote.github exactly once')
})
