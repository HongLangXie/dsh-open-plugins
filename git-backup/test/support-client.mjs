/**
 * `client.js` 的测试底座：伪 `window.__ModuleLoader__`、伪 `require('react')`（最小 React 替身 +
 * 能驱动重渲染的小渲染器）、伪 ctx、以及"装好的设置页"。
 *
 * 为什么单独一份：`client.test.mjs` 与 `client-autosave.test.mjs` 都要用这些桩，
 * 而本仓库单个代码文件不许超过 600 行（README.md 1.3 第 3 条）。
 * 底座里**没有任何断言逻辑**，只有造桩；断言都在各自测试文件里。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_DIR = path.resolve(here, '..')
export const CLIENT_FILE = path.join(PLUGIN_DIR, 'client.js')
export const CLIENT_SOURCE = await readFile(CLIENT_FILE, 'utf8')
export const PACKAGE = JSON.parse(await readFile(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
export const PATCH = await readFile(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8')

/** 本机实测的槽位种类：settings.section 是 list（list 必填 id，别的种类各有别的必填项）。 */
export const SLOT_KINDS = { 'settings.section': 'list' }

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// ---------------------------------------------------------------------------
// 桩 1：伪 window.__ModuleLoader__ + 只认 'react' 的 require
// ---------------------------------------------------------------------------

export function bootstrap(options = {}) {
  const loads = []
  const logs = []
  const fakeWindow = { __ModuleLoader__: { load(config) { loads.push(config) } } }
  const fakeConsole = {
    log: (...args) => logs.push(['log', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    error: (...args) => logs.push(['error', ...args]),
  }
  // client.js 只准 require('react')；要别的模块就直接炸 —— 等于把"不许引别的依赖"钉死。
  const fakeRequire = (name) => {
    if (name === 'react') return options.react
    throw new Error(`client.js 请求了未提供的模块：${name}`)
  }

  // 文件里本来就不许有 import/export，所以它是一段普通脚本，包一层 Function 就能跑。
  const runFactory = new Function('window', 'require', 'console', CLIENT_SOURCE)
  runFactory(fakeWindow, fakeRequire, fakeConsole)

  assert.equal(loads.length, 1, 'window.__ModuleLoader__.load 必须被登记恰好一次')
  const config = loads[0]
  assert.equal(typeof config.factory, 'function', 'load 必须带上 factory')

  const exports = config.factory(fakeRequire)
  return { config, exports, logs }
}

// ---------------------------------------------------------------------------
// 桩 2：最小 React 替身（createElement 记账；hooks 由"当前运行时"接管）
// ---------------------------------------------------------------------------

export function createRuntime(onChange) {
  const hooks = []
  const effects = []
  let cursor = 0
  return {
    useState(init) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
      return [hooks[i], (value) => {
        const next = typeof value === 'function' ? value(hooks[i]) : value
        if (Object.is(next, hooks[i])) return
        hooks[i] = next
        if (onChange) onChange()
      }]
    },
    useRef(init) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { current: init }
      return hooks[i]
    },
    useEffect(fn, deps) {
      const i = cursor++
      const prev = effects[i]
      const same = prev && deps !== undefined && prev.deps !== undefined
        && deps.length === prev.deps.length && deps.every((d, k) => Object.is(d, prev.deps[k]))
      if (same) return
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      // 没有 onChange 的运行时是"一次性直接调用"用的：effect 不执行，免得拉出一串异步副作用。
      effects[i] = { deps, cleanup: onChange ? fn() : undefined }
    },
    resetCursor() { cursor = 0 },
    dispose() {
      for (const effect of effects) if (effect && typeof effect.cleanup === 'function') effect.cleanup()
    },
  }
}

export function createFakeReact() {
  const calls = []
  const fake = {
    calls,
    active: null,
    fallback: createRuntime(undefined),   // 直接 component(props) 时用
    createElement(type, props, ...children) {
      const element = { $$element: true, type, props: props || {}, children: children.flat(Infinity) }
      calls.push(element)
      return element
    },
    useState(init) { return (fake.active || fake.fallback).useState(init) },
    useEffect(fn, deps) { return (fake.active || fake.fallback).useEffect(fn, deps) },
    useRef(init) { return (fake.active || fake.fallback).useRef(init) },
  }
  return fake
}

/** 小渲染器：把 setState 记成 dirty，flush() 反复渲染到静止。 */
export function createDriver(fakeReact, Component, props) {
  let dirty = false
  const runtime = createRuntime(() => { dirty = true })
  function render() {
    runtime.resetCursor()
    fakeReact.active = runtime
    try {
      return Component(props)
    } finally {
      fakeReact.active = null
    }
  }
  return {
    render,
    flush() {
      let element = null
      for (let i = 0; i < 20; i += 1) {
        dirty = false
        element = render()
        if (!dirty) break
      }
      return element
    },
    dispose() { runtime.dispose() },
  }
}

export function findAll(element, predicate, found = []) {
  if (!element || typeof element !== 'object') return found
  if (Array.isArray(element)) {
    for (const child of element) findAll(child, predicate, found)
    return found
  }
  if (element.$$element) {
    if (predicate(element)) found.push(element)
    for (const child of element.children) findAll(child, predicate, found)
  }
  return found
}

export const allText = (element) => findAll(element, () => true)
  .flatMap((el) => el.children.filter((child) => typeof child === 'string'))
  .join(' | ')

export const findButton = (element, label) => findAll(element, (el) => el.type === 'button'
  && el.children.some((child) => child === label))[0]

export const findInput = (element, predicate) => findAll(element, (el) => el.type === 'input' && predicate(el.props))[0]

// ---------------------------------------------------------------------------
// 桩 3：伪 ctx（复刻 app.asar 里 slots.register 与本文件用到的那些前置条件）
// ---------------------------------------------------------------------------

export function createFakeCtx(options = {}) {
  const records = { effects: [], injects: [], mounts: [], slotKeys: [], registrations: [] }
  const ctx = {
    effect(fn, label) {
      records.effects.push({ label, dispose: fn() })
      return () => {}
    },
    inject(keys, callback) {
      records.injects.push(keys)
      // 默认"服务永不到来"：这就是宿主半边还没实现时的真实情形，也是降级路径。
      if (options.remote) callback({ remote: { gitBackup: options.remote } })
      return () => {}
    },
    remote: {
      $mount(contribution) {
        records.mounts.push(contribution)
        if (options.mountFails) return Promise.reject(new Error('client api: mount 被拒'))
        return Promise.resolve(() => {})
      },
    },
    slots: {
      inject(key, callback) {
        records.slotKeys.push(key)
        callback()
        return () => {}
      },
      register(registration, component) {
        const kind = SLOT_KINDS[registration.name]
        if (!kind) throw new Error(`slot "${registration.name}" is not declared (a parent entry's children table must declare it)`)
        if (kind === 'list' && registration.id === undefined) throw new Error(`list slot "${registration.name}" requires options.id`)
        records.registrations.push({ registration, component })
        return () => {}
      },
    },
  }
  return { ctx, records }
}

/** 宿主那一半应该给出的样子：方法返回 { ok, value } / { ok: false, error } 信封。 */
export function makeStubService(overrides = {}) {
  const service = {
    status: async () => ({ repo: 'git+https://gitee.com/you/dsh-backup.git', branch: 'main', tokenSet: true }),
    saveConfig: async () => ({ ok: true, value: { message: '已保存' } }),
    setToken: async () => ({ ok: true, value: { message: '令牌已设置' } }),
    clearToken: async () => ({ ok: true, value: { message: '令牌已清除' } }),
    preview: async () => ({ ok: true, value: { text: '计划' } }),
    backup: async () => ({ ok: true, value: { message: '已覆盖式推送' } }),
    snapshot: async () => ({ ok: true, value: { message: '已固化' } }),
    restore: async () => ({ ok: true, value: { message: '已恢复' } }),
    resumeAuto: async () => ({ ok: true, value: { message: '自动备份已重新启用' } }),
    suspendAuto: async () => ({ ok: true, value: { message: '自动备份已暂停' } }),
  }
  service.status = async () => ({ ok: true, value: { repo: service.repo, branch: service.branch, tokenSet: true } })
  service.repo = 'git+https://gitee.com/you/dsh-backup.git'
  service.branch = 'main'
  return Object.assign(service, overrides)
}

/** 组件用的面板桩（组件拿到的是已经 unwrap 过的业务值，不是信封）。 */
export function makeStubPanel() {
  const calls = []
  const auto = {
    enabled: true, intervalMinutes: 60, daily: true, mode: 'rolling', skipUnchanged: true,
    paused: false, pausedReason: null, reason: 'not-due', due: false,
    lastRunAt: '2026-01-01T02:00:00.000Z', lastKind: 'interval', lastResult: 'ok',
    lastMessage: '写入 12 个文件、删除 0 个', consecutiveFailures: 0, runs: 3, skips: 1,
    nextDueAt: '2026-01-01T03:00:00.000Z', startedAt: '2026-01-01T01:00:00.000Z',
    minGapMinutes: 10, maxConsecutiveFailures: 3, stateFile: 'C:\\fake\\.dsh\\git-backup\\auto-state.json',
  }
  return {
    calls,
    auto,
    available: () => true,
    status: async () => ({
      repo: 'git+https://gitee.com/you/dsh-backup.git',
      branch: 'main',
      tokenSet: true,
      machine: 'PC-A',
      lastAction: 'backup',
      lastTime: '2026-01-01 10:00',
      lastResult: 'ok',
      remoteTip: 'abc1234',
      includeCredentials: false,
      auto: auto,
    }),
    saveConfig: async (config) => { calls.push(['saveConfig', config]); return { message: '已保存' } },
    setToken: async (token) => { calls.push(['setToken', token]); return { message: '令牌已设置' } },
    clearToken: async () => { calls.push(['clearToken']); return { message: '令牌已清除' } },
    preview: async (action) => { calls.push(['preview', action]); return { action, text: `「${action}」将要写的文件：3 个会话 + 1 份 manifest` } },
    backup: async () => { calls.push(['backup']); return { message: '已覆盖式推送，远端提交数不变' } },
    snapshot: async () => { calls.push(['snapshot']); return { message: '已固化，远端提交数 +1' } },
    restore: async () => { calls.push(['restore']); return { message: '已恢复（add-only）' } },
    resumeAuto: async () => { calls.push(['resumeAuto']); return { message: '自动备份已重新启用（失败计数清零）' } },
    suspendAuto: async () => { calls.push(['suspendAuto']); return { message: '自动备份已暂停' } },
  }
}

/** 装出"注册好的设置页"，返回注册项与组件。 */
export function mountSection(options = {}) {
  const react = createFakeReact()
  const { exports } = bootstrap({ react })
  const { ctx, records } = createFakeCtx(options.ctx)
  exports.apply(ctx)
  assert.equal(records.registrations.length, 1, 'apply 必须注册恰好一个槽位')
  return { react, exports, ctx, records, ...records.registrations[0] }
}

/** 点一个按钮并把随之而来的异步 setState 都跑干净，返回新的渲染结果。 */
export async function clickAndSettle(driver, element, label) {
  const button = findButton(element, label)
  assert.ok(button, `找不到按钮：${label}`)
  button.props.onClick()
  await tick()
  await tick()
  return driver.flush()
}
