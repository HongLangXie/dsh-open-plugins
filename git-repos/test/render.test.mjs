import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT = join(import.meta.dirname, '..', 'client.js')

/**
 * A miniature React: state, refs, effects, and a re-render loop. Enough to run
 * the real component against fake data and read the visible text — the closest
 * substitute for a browser while the control extension is offline.
 */
function harness() {
  const states = []
  const refs = []
  const effects = []
  const effectDeps = []
  const effectCleanups = []
  let cursor = 0
  let dirty = false
  let renders = 0

  const React = {
    createElement: (type, props, ...children) => {
      // React throws on a string `style`; mirror it here so that regression cannot ship again
      // (0.2.3 shipped exactly that and blanked the whole tab).
      if (props && props.style !== undefined && props.style !== null && typeof props.style !== 'object') {
        throw new TypeError('The `style` prop expects a mapping from style properties to values, not a string: ' + String(props.style).slice(0, 40))
      }
      return { type, props: props || {}, children: children.flat() }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
        dirty = true
      }
      return [states[index], set]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in refs)) refs[index] = { current: initial }
      return refs[index]
    },
    // Like React: an effect re-runs only when its deps change, and its cleanup runs first.
    useEffect(fn, deps) {
      const index = cursor++
      const prev = effectDeps[index]
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => d !== prev[i])
      if (!changed) return
      effectDeps[index] = deps
      effects.push(() => {
        if (typeof effectCleanups[index] === 'function') effectCleanups[index]()
        const cleanup = fn()
        effectCleanups[index] = typeof cleanup === 'function' ? cleanup : null
      })
    },
  }

  function flatten(node, out = []) {
    if (node === null || node === undefined || node === false || node === true) return out
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    if (Array.isArray(node)) { node.forEach((child) => flatten(child, out)); return out }
    // Function components (FileRow, DiffLines) carry no hooks: render them inline.
    if (typeof node.type === 'function') return flatten(node.type(node.props), out)
    flatten(node.children, out)
    return out
  }

  /** Render until the component stops asking for another pass (bounded). */
  async function render(Component, props, rounds = 6) {
    let tree = null
    for (let i = 0; i < rounds; i += 1) {
      renders += 1
      cursor = 0
      dirty = false
      tree = Component(props)
      for (const effect of effects.splice(0)) effect()
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (!dirty) break
    }
    return { tree, text: flatten(tree).join(' ') }
  }

  return { React, render, renders: () => renders }
}

/** A controllable clock: the poll timer is armed, fired and inspected by the test. */
function fakeClock() {
  const timers = new Map()
  let seq = 0
  return {
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id },
    clearTimeout: (id) => { timers.delete(id) },
    pending: () => [...timers.values()],
    fire: () => { const list = [...timers.entries()]; timers.clear(); for (const [, t] of list) t.fn() },
  }
}

/** A controllable event target for `document` / `window` listeners. */
function fakeEvents() {
  const map = new Map()
  return {
    addEventListener: (name, fn) => { if (!map.has(name)) map.set(name, new Set()); map.get(name).add(fn) },
    removeEventListener: (name, fn) => { if (map.has(name)) map.get(name).delete(fn) },
    emit: (name) => { for (const fn of [...(map.get(name) || [])]) fn() },
  }
}

function loadClient(React, env = {}) {
  const source = readFileSync(CLIENT, 'utf8')
  let entry = null
  const events = env.events || { addEventListener() {}, removeEventListener() {} }
  const doc = env.document || { hidden: false }
  doc.addEventListener = events.addEventListener
  doc.removeEventListener = events.removeEventListener
  const context = vm.createContext({
    window: { __ModuleLoader__: { load(e) { entry = e } }, addEventListener: events.addEventListener, removeEventListener: events.removeEventListener },
    console,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: env.clock ? env.clock.setTimeout : () => 0,
    clearTimeout: env.clock ? env.clock.clearTimeout : () => {},
    document: doc,
  })
  vm.runInContext(source, context, { filename: CLIENT })
  const exported = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  return exported
}

const OVERVIEW = {
  ok: true, root: 'D:/work', truncated: false, at: '2026-11-02T08:00:00Z',
  totals: { repos: 2, changed: 3, failing: 0 },
  repos: [
    { path: 'D:/work/deep-seek-harness-plug-in', relPath: 'deep-seek-harness-plug-in', name: 'deep-seek-harness-plug-in', branch: 'work', staged: 1, unstaged: 2, untracked: 0, conflicted: 0, changed: 3 },
    { path: 'D:/work/other', relPath: 'other', name: 'other', branch: 'main', staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0 },
  ],
}

const STATUS = {
  ok: true, branch: 'work', detached: false, upstream: 'origin/work', ahead: 2, behind: 0,
  staged: [{ path: 'git仓库总览.md', code: 'M ' }],
  unstaged: [{ path: 'client.js', code: ' M' }, { path: 'README.md', code: ' M' }],
  untracked: [], conflicted: [],
}

const LOG = {
  ok: true,
  commits: [
    { short: 'abc1234', hash: 'abc1234def', author: 'dev', date: '2026-11-02', refs: 'HEAD -> work', subject: '插件 git-repos 0.2.0' },
  ],
}

/** Graph rows arrive with lanes already laid out by the host. */
const GRAPH = {
  ok: true,
  rows: [
    { hash: 'abc1234def', short: 'abc1234', lane: 0, width: 2, verticals: [], merges: [], parents: [0], refs: ['HEAD', 'work'], author: 'dev', date: '2026-11-20', subject: '插件 git-repos 0.4.0 提交图', body: 'graph body' },
    { hash: 'def5678abc', short: 'def5678', lane: 1, width: 2, verticals: [], merges: [0], parents: [1], refs: [], author: 'dev', date: '2026-11-19', subject: '合并 feature 分支', body: '' },
  ],
}

const SYNC = {
  ok: true, upstream: 'origin/work', ahead: 1, behind: 2, fetched: true, fetchError: '', at: '2026-11-20T08:00:00Z',
  outgoing: [{ short: 'aaa1111', subject: '还没推的提交', author: 'dev', date: '2026-11-20' }],
  incoming: [{ short: 'bbb2222', subject: '远端的新提交', author: 'team', date: '2026-11-20' }],
  files: [{ path: 'README.md', status: 'M' }],
}

function service(overrides = {}) {
  const base = {
    overview: async () => OVERVIEW,
    refresh: async () => OVERVIEW,
    status: async () => STATUS,
    diff: async () => ({ ok: true, text: 'diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new', truncated: false, binary: false }),
    commitDiff: async () => ({ ok: true, files: [{ path: 'a.js', add: 3, del: 1 }], text: '' }),
    log: async () => LOG,
    graph: async () => GRAPH,
    sync: async () => SYNC,
    upstreamDiff: async () => ({ ok: true, text: 'diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-old\n+new', truncated: false, binary: false }),
    branches: async () => ({ ok: true, current: 'work', local: [{ name: 'work', current: true }, { name: 'master', current: false }] }),
    stage: async () => ({ ok: true }),
    unstage: async () => ({ ok: true }),
    discard: async () => ({ ok: true }),
    commit: async () => ({ ok: true, hash: 'abc1234' }),
    checkout: async () => ({ ok: true }),
    createBranch: async () => ({ ok: true }),
    push: async () => ({ ok: true }),
    pull: async () => ({ ok: true }),
  }
  return Object.assign(base, overrides)
}

function mount(Component, svc) {
  const ctx = {
    effect: (fn) => { fn() },
    inject: (_keys, callback) => callback({ remote: { gitRepos: svc } }),
    slots: { inject: (_key, callback) => callback(), register: () => () => {} },
    remote: { async $mount() { return () => {} } },
  }
  Component.apply(ctx)
  return ctx
}

async function boot(svc, env = {}) {
  const h = harness()
  const exported = loadClient(h.React, env)
  let component = null
  const ctx = {
    effect: (fn) => { fn() },
    inject: (_keys, callback) => callback({ remote: { gitRepos: svc } }),
    slots: { inject: (_key, callback) => callback(), register: (_o, c) => { component = c; return () => {} } },
    remote: { async $mount() { return () => {} } },
  }
  exported.apply(ctx)
  assert.equal(typeof component, 'function')
  const first = await h.render(component, { sessionId: 'session-1' })
  // The panel is stateful: let a test click a tab and render the next state.
  return { text: first.text, tree: first.tree, rerender: () => h.render(component, { sessionId: 'session-1' }), renders: h.renders }
}

/** Flatten a rendered node to its visible text (mirrors the harness). */
function collectText(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((child) => collectText(child, out)); return out }
  if (typeof node.type === 'function') return collectText(node.type(node.props), out)
  collectText(node.children, out)
  return out
}

/** Find the first button whose text contains `label`. */
function findButton(node, label) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, label)
      if (hit) return hit
    }
    return null
  }
  if (node.type === 'button' && collectText(node).join(' ').includes(label)) return node
  return findButton(node.children, label)
}

/** Every button label in the tree, in render order. */
function buttonLabels(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    node.forEach((child) => buttonLabels(child, out))
    return out
  }
  if (typeof node.type === 'function') return buttonLabels(node.type(node.props), out)
  if (node.type === 'button') out.push(collectText(node).join(''))
  buttonLabels(node.children, out)
  return out
}

test('the panel shows the workspace repositories and their changes', async () => {
  const { text } = await boot(service())
  assert.match(text, /deep-seek-harness-plug-in/, 'the repository must be listed')
  assert.match(text, /已暂存/, 'staged section must render')
  assert.match(text, /git仓库总览\.md/, 'staged file must be listed by name')
  assert.match(text, /client\.js/, 'unstaged file must be listed by name')
  assert.doesNotMatch(text, /docs\/设计\/git仓库总览\.md/, 'a row shows the file name only, never the path')
  assert.match(text, /提交/, 'commit button must render')
  // Batch actions live in one row above the groups, each with its own count.
  assert.match(text, /全部暂存（2）/, 'stage-all must offer the stageable (unstaged + untracked + conflicted) count')
  assert.match(text, /全部取消（1）/, 'unstage-all must offer the staged count')
  assert.match(text, /全部丢弃（2）/, 'discard-all must only count tracked, discardable files')
  assert.doesNotMatch(text, /确认/, 'nothing is confirmed until the user opens the dialog')
})

test('new files can be thrown away: untracked offers 删除, staged-new offers 丢弃', async () => {
  const { text, tree } = await boot(service({
    status: async () => ({
      ok: true, branch: 'work', detached: false, upstream: null, ahead: 0, behind: 0,
      staged: [{ path: 'new.c', code: 'A ' }],
      unstaged: [],
      untracked: [{ path: 'fresh.txt', code: '??' }],
      conflicted: [],
    }),
  }))
  assert.match(text, /未跟踪 · 1/, 'the untracked group must render')
  assert.match(text, /全部删除/, 'the untracked group must offer a bulk delete')
  const labels = buttonLabels(tree)
  assert.ok(labels.includes('删除'), 'an untracked file must offer 删除, got ' + JSON.stringify(labels))
  assert.ok(labels.includes('丢弃'), 'a staged new file must offer 丢弃, got ' + JSON.stringify(labels))
})

test('the panel survives an empty workspace and a failing host', async () => {
  const empty = await boot(service({ overview: async () => ({ ok: true, root: 'D:/empty', repos: [], totals: { repos: 0, changed: 0, failing: 0 } }) }))
  assert.match(empty.text, /没有找到 git 仓库/)

  const broken = await boot(service({ overview: async () => { throw new Error('gateway/binding-invalid') } }))
  assert.match(broken.text, /binding-invalid|出了?错|没有找到/, 'a host failure must not blank the page')
})

test('a clean working tree says so instead of showing empty groups', async () => {
  const clean = await boot(service({
    status: async () => ({ ok: true, branch: 'work', detached: false, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [] }),
  }))
  assert.match(clean.text, /工作区干净/)
})

test('history renders the commit graph with lanes and refs', async () => {
  const view = await boot(service())
  const tab = findButton(view.tree, '历史')
  assert.ok(tab, 'the history tab must exist')
  tab.props.onClick()
  const next = await view.rerender()
  assert.match(next.text, /0\.4\.0 提交图/, 'the first graph row must render')
  assert.match(next.text, /合并 feature 分支/, 'the second (merged) row must render')
  assert.match(next.text, /HEAD/, 'refs chips must be visible')
  assert.match(next.text, /def5678/, 'the merged commit keeps its own short hash')
})

test('the sync tab lists incoming / outgoing commits and the files that differ', async () => {
  const view = await boot(service())
  const tab = findButton(view.tree, '同步')
  assert.ok(tab, 'the sync tab must exist')
  tab.props.onClick()
  const next = await view.rerender()
  assert.match(next.text, /origin\/work/)
  assert.match(next.text, /未推送的提交/)
  assert.match(next.text, /还没推的提交/)
  assert.match(next.text, /未拉取的提交/)
  assert.match(next.text, /远端的新提交/)
  assert.match(next.text, /与远端的文件差异/)
  assert.match(next.text, /README\.md/)
})

test('a repository without an upstream says there is nothing to compare', async () => {
  const view = await boot(service({ sync: async () => ({ ok: true, upstream: null, ahead: 0, behind: 0, outgoing: [], incoming: [], files: [], fetched: false, fetchError: '' }) }))
  const tab = findButton(view.tree, '同步')
  tab.props.onClick()
  const next = await view.rerender()
  assert.match(next.text, /没有配置上游远端/)
})

test('a remote workspace says where its git runs, and marks a repository it sits inside', async () => {
  const remoteOverview = {
    ok: true,
    root: 'C:/Users/x/.dsh/remote-workspaces/abc',
    truncated: false,
    at: '2026-11-19T02:00:00Z',
    remote: { host: '192.0.2.10', user: 'devuser', remotePath: '~/src/app' },
    totals: { repos: 2, changed: 0, failing: 0 },
    repos: [
      { path: 'C:/Users/x/.dsh/remote-workspaces/abc', relPath: '.', name: 'myrepo', branch: 'CNCE/monocle/master', insideRepo: true, partOf: 'myrepo', staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0, remote: true },
      { path: 'C:/Users/x/.dsh/remote-workspaces/abc/app', relPath: 'app', name: 'app', branch: 'main', staged: 0, unstaged: 0, untracked: 0, conflicted: 0, changed: 0, remote: true },
    ],
  }
  const view = await boot(service({ overview: async () => remoteOverview, refresh: async () => remoteOverview }))
  assert.match(view.text, /远程/, 'the toolbar must say the workspace is remote')
  assert.match(view.text, /devuser@192\.0\.2\.10/, 'the connection must be named, not just "remote"')
  assert.match(view.text, /myrepo（工作区是它的子目录）/, 'the enclosing repository must be labelled in the picker')
  assert.match(view.text, /app/, 'the second repository stays selectable')
})

test('background poll refreshes the list silently, pauses while hidden, and wakes on focus', async () => {
  const clock = fakeClock()
  const events = fakeEvents()
  const doc = { hidden: false }
  let calls = 0
  let current = { ok: true, branch: 'work', detached: false, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [] }
  const view = await boot(service({ status: async () => { calls += 1; return current } }), { clock, events, document: doc })
  assert.match(view.text, /工作区干净/)
  assert.equal(calls, 1, 'mount loads status once')
  assert.equal(clock.pending().length, 1, 'the poll timer is armed')

  // A file changes on disk: the next tick picks it up with no user action.
  current = Object.assign({}, current, { unstaged: [{ path: 'src/a.js', code: ' M' }] })
  clock.fire()
  const next = await view.rerender()
  assert.equal(calls, 2, 'the poll asked the host again')
  assert.match(next.text, /a\.js/, 'the new change shows up without clicking anything')

  // Unchanged payload: the poll still runs, but the panel is not re-rendered.
  const before = view.renders()
  clock.fire()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 3, 'the poll still asked the host')
  assert.equal(view.renders(), before, 'an unchanged payload must not re-render the panel')

  // Hidden page: the poll is skipped entirely.
  doc.hidden = true
  clock.fire()
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 3, 'no status call while the page is hidden')

  // Coming back to the window refreshes at once.
  doc.hidden = false
  events.emit('visibilitychange')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 4, 'visibilitychange refreshes immediately')
  events.emit('focus')
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.equal(calls, 5, 'window focus refreshes immediately')
})
