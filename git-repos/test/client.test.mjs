import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT = join(import.meta.dirname, '..', 'client.js')

/**
 * Load `client.js` the way the Web page does: capture the
 * `window.__ModuleLoader__.load` registration, then run its factory with a fake
 * `react`. Returns the module exports plus the captured registration.
 */
function loadClient() {
  const source = readFileSync(CLIENT, 'utf8')
  let registered = null
  const window = {
    __ModuleLoader__: {
      load(entry) { registered = entry },
    },
  }
  const context = vm.createContext({
    window,
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    document: { hidden: false },
  })
  vm.runInContext(source, context, { filename: CLIENT })
  assert.ok(registered, 'client.js must register a module factory')
  assert.equal(registered.id, 'dsh-plugin-git-repos')

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  const exported = registered.factory((name) => {
    if (name === 'react') return react
    throw new Error('unexpected require: ' + name)
  })
  return { exported, registered, react }
}

test('client registers the tab on the conversation view strip, with its own id', () => {
  const { exported } = loadClient()
  const slots = []
  let injectedKey = null
  const ctx = {
    effect: (fn) => { const dispose = fn(); return dispose },
    inject: () => {},
    slots: {
      inject(key, callback) { injectedKey = key; callback() },
      register(options) { slots.push(options); return () => {} },
    },
    remote: {
      async $mount(descriptor) { return () => descriptor },
    },
  }
  exported.apply(ctx)

  assert.equal(injectedKey, 'conversation.view', 'must be a tab on the conversation view strip, not the composer bar')
  assert.equal(slots.length, 1)
  assert.equal(slots[0].name, 'conversation.view')
  assert.equal(slots[0].id, 'git-repos')
  assert.equal(slots[0].order, 20, 'left of 语雀(30) and 飞书(40), right after 对话')
  assert.equal(typeof slots[0].label, 'function')
  assert.equal(slots[0].label(), 'Git', 'the tab must read 「Git」')
})

test('client declares remote methods that match the host panel invocations', () => {
  const { exported } = loadClient()
  let mounted = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: () => {},
    slots: { inject: () => {}, register: () => () => {} },
    remote: { async $mount(descriptor) { mounted = descriptor; return () => {} } },
  }
  exported.apply(ctx)
  // $mount resolves on a microtask.
  return Promise.resolve().then(() => {
    assert.ok(mounted, 'remote.$mount must be called')
    assert.equal(mounted.package, 'dsh-plugin-git-repos')
    // The descriptor array is built inside the vm realm, so join before comparing.
    assert.equal(
      Array.from(mounted.descriptors, (item) => item.method).join(','),
      'overview,refresh,status,diff,commitDiff,log,branches,stage,unstage,discard,commit,checkout,createBranch,push,pull,graph,sync,upstreamDiff',
      'the client must declare every host method, in the same order the host registers them',
    )
    const params = Object.fromEntries(Array.from(mounted.descriptors, (d) => [d.method, Array.from(d.parameters, (p) => p.name)]))
    assert.deepEqual(params.status, ['sessionId', 'repoPath'])
    assert.deepEqual(params.diff, ['sessionId', 'repoPath', 'path', 'staged'])
    assert.deepEqual(params.discard, ['sessionId', 'repoPath', 'paths', 'confirm'])
    assert.deepEqual(params.commit, ['sessionId', 'repoPath', 'message', 'amend'])
    assert.deepEqual(params.createBranch, ['sessionId', 'repoPath', 'name', 'checkout'])
    assert.deepEqual(params.graph, ['sessionId', 'repoPath', 'limit'])
    assert.deepEqual(params.sync, ['sessionId', 'repoPath', 'force'])
    assert.deepEqual(params.upstreamDiff, ['sessionId', 'repoPath', 'path'])
    for (const descriptor of mounted.descriptors) {
      assert.equal(descriptor.service, 'gitRepos')
      assert.equal(descriptor.namespace, 'gitRepos')
      assert.equal(descriptor.id, 'dsh-plugin-git-repos#gitRepos/' + descriptor.method)
      assert.equal(descriptor.result.mode, 'strict')
      assert.equal(typeof descriptor.result.create, 'function')
    }
  })
})

test('the tab explains itself without a session and shows a loading state before data', () => {
  const { exported } = loadClient()
  let component = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: () => {},
    slots: {
      inject: (_key, callback) => { callback() },
      register: (_options, render) => { component = render; return () => {} },
    },
    remote: { async $mount() { return () => {} } },
  }
  exported.apply(ctx)
  assert.equal(typeof component, 'function')

  const noSession = component({})
  assert.equal(typeof noSession, 'object', 'a tab must always paint something')
  assert.equal(textOf(noSession).includes('打开一个会话'), true)

  const loading = component({ sessionId: 's-1' })
  assert.equal(textOf(loading).includes('正在扫描工作区'), true)
})

/** Flatten a fake element tree into its visible text (for the assertions above). */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}
