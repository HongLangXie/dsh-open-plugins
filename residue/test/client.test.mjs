/**
 * client.js 的测试。
 *
 * 重点不是覆盖率，而是钉死一件最容易出错、且症状最隐蔽的事：
 * **客户端半边的远程描述符与宿主半边的 `panelInvocations()` 是否一一对应。**
 * 写错了不会报错——页面照常出现，按钮点下去没反应（或者回一句"未知错误"）。
 *
 * 不需要浏览器、不装依赖：用桩把 `window.__ModuleLoader__`、`require('react')` 与 `ctx` 造出来，
 * 调一次 `apply`，从 `ctx.remote.$mount` 的参数里把**客户端真实的描述符**取出来，
 * 与宿主真实的 `panelInvocations()` 逐字段比。
 *
 * 跑法：node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_NAMESPACE, PANEL_PACKAGE, panelInvocations } from '../src/panel.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_FILE = path.join(pluginDir, 'client.js')

const CLIENT_SOURCE = await readFile(CLIENT_FILE, 'utf8')
const PACKAGE = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const PATCH = await readFile(path.join(pluginDir, 'cordis.patch.yml'), 'utf8')

/** 最小 React 替身：只够 apply 跑完（组件不渲染）。 */
const ReactStub = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

/**
 * 把 client.js 求值一遍，并调一次 apply，把过程中发生的事收集出来。
 * @param {{ react?: object, service?: object }} [options]
 *   `react`：换一个更完整的 React 替身（默认那个只够跑完 apply，不渲染组件）；
 *   `service`：假的宿主服务（`remote.residue`），给了它页面才"能点"。
 * @returns {{ registration: object, exportsObject: object, mounted: object|null, slots: object[], injected: string[][] }}
 */
function bootstrap(options = {}) {
  const loads = []
  const slots = []
  const injected = []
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
    effect: (fn) => { fn() },
    inject: (keys, cb) => {
      injected.push(keys)
      if (cb) cb({ remote: options.service ? { residue: options.service } : {} })
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (options2, component) => { slots.push({ options: options2, component }); return () => {} },
    },
    remote: { $mount: async (contribution) => { mounted = contribution; return async () => {} } },
    logger: { info() {} },
  }

  exportsObject.apply(ctx)
  return { registration, exportsObject, mounted, slots, injected }
}

test('client.js 的形态：惰性 CJS 工厂，且只 require 平台种子', () => {
  const { registration, exportsObject } = bootstrap()
  assert.ok(registration, '必须调用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PACKAGE.name, 'id 必须是包名')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.deepEqual(exportsObject.inject, ['slots', 'remote'])

  // 没有 import / export 语句（客户端半边是惰性 CJS，宿主不认 ESM 语法）
  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  assert.deepEqual([...new Set(requires)], ['react'], '只准 require react（平台种子）')
})

test('两半的描述符**一一对应**（写错的话页面会出现但按钮没反应）', async () => {
  const { mounted } = bootstrap()
  // apply 里的 $mount 是异步触发的，等一个 tick
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.ok(mounted, '必须向 ctx.remote.$mount 提交贡献项')
  assert.equal(mounted.package, PANEL_PACKAGE, '贡献项的包名要与宿主一致')

  const host = panelInvocations()
  const client = mounted.descriptors
  assert.equal(client.length, host.length, '方法个数必须一致')

  const normalize = (list) => list.map((item) => ({
    id: item.id,
    service: item.service,
    namespace: item.namespace,
    method: item.method,
    params: item.parameters.map((parameter) => parameter.name),
  }))
  assert.deepEqual(normalize(client), normalize(host), '客户端的描述符必须与宿主 panelInvocations() 完全对应')

  // 命名空间与包名两边都得对上（这两处写错，$mount 能过、服务却永远不来）
  assert.equal(PANEL_NAMESPACE, 'residue')
  assert.equal(PANEL_PACKAGE, PACKAGE.name)
  for (const descriptor of host) {
    assert.ok(descriptor.id.startsWith(PANEL_PACKAGE + '#' + PANEL_NAMESPACE + '/'), `id 前缀不对：${descriptor.id}`)
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧用 src-json')
  }
  for (const descriptor of client) {
    assert.equal(descriptor.result.mode, 'strict', '客户端侧 $mount 要求 strict')
    // strict codec 的形状由宿主 typert 的类型定义逐字规定：必须有 create()，schema 由它返回。
    // 少写 create 的症状是整页只读降级（"result strict codec has no create() factory"）。
    assert.equal(typeof descriptor.result.create, 'function', 'strict codec 必须有 create() 工厂')
    assert.equal(typeof descriptor.result.create().parse, 'function', 'create() 要返回带 parse 的 schema')
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
  }
})

test('插槽注册满足 list 槽位的硬约束：name 与 inject 的 key 一致、id 必填、label 是 thunk', () => {
  const { slots, injected, exportsObject } = bootstrap()
  assert.equal(slots.length, 1, '只注册一页')
  assert.equal(slots[0].options.name, 'settings.section')
  // `slots` 是在插件级 exports.inject 里声明的（不是 apply 里 ctx.inject）
  assert.ok(exportsObject.inject.includes('slots'), '插件级 inject 要包含 slots')
  // apply 里只等远程命名空间就绪
  assert.deepEqual(injected, [['remote.residue']], 'apply 里要等 remote.residue 就绪')

  const section = slots[0].options
  assert.equal(section.id, 'residue', 'list 槽位必填 id（本机实测）')
  assert.equal(typeof section.label, 'function', 'label 必须是 thunk（每次投影重读）')
  assert.equal(typeof section.label(), 'string', 'thunk 要返回普通字符串')

  // id 必须与插件的 patch 行 id 一致，否则与别的插件撞车或对不上
  assert.match(PATCH, new RegExp(`id:\\s*${section.id}\\b`), 'slot id 要与 cordis.patch.yml 的行 id 一致')
})

test('包声明：客户端半边要被正确声明（否则界面根本不加载）', () => {
  assert.equal(PACKAGE.exports['./client'], './client.js', 'exports 必须暴露 ./client')
  assert.ok(PACKAGE.files.includes('client.js'), 'files 白名单里必须有 client.js，否则装出来的包缺文件')
  assert.equal(PACKAGE.dsh.client.platform, 'web')
  // 本机实测：界面插槽的元数据要靠这个包装进 profile 才读得到
  assert.deepEqual(PACKAGE.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-slots'])
})

// ---------- 渲染层的替身：把元素搭成一棵能遍历的树，并让 useState / useEffect 真的工作 ----------
// 没有浏览器可用，所以这里断言的是"组件树里确实有那几个选项、点下去确实把选择提交给了宿主"。
// 它的意义：客户端半边是**唯一没法靠 node --test 之外的手段验**的那半，至少别让它连渲染都炸。
function makeTreeReact() {
  const states = []
  let cursor = 0
  return {
    reset() { cursor = 0; },
    api: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      // 真的跑副作用：这样 readStatus() 会被调起来，页面拿得到宿主的 status
      useEffect: (fn) => { fn() },
      useRef: (initial) => ({ current: initial }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
  }
}

/** 收集一棵元素树里的全部文本叶子。 */
function collectText(node, acc = []) {
  if (node === null || node === undefined || node === false) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { for (const child of node) collectText(child, acc); return acc }
  if (node.children) for (const child of node.children) collectText(child, acc)
  return acc
}

/** 收集一棵元素树里的全部按钮。 */
function collectButtons(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectButtons(child, acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) for (const child of node.children) collectButtons(child, acc)
  return acc
}

const buttonByText = (tree, label) => collectButtons(tree).find((button) => collectText(button).join('').includes(label))

test('「清理触发」真的渲染得出来：手动/定时两个选项 + 三档间隔 + 保存，点下去会把选择提交给宿主', async () => {
  const saved = []
  const schedule = {
    trigger: 'scheduled', enabled: true, intervalDays: 3, intervalTiers: [1, 3, 7],
    minIntervalDays: 1, paused: false, pausedReason: null, due: false, reason: 'not-due',
    lastRunAt: '2026-10-19T02:00:00.000Z', lastResult: 'cleaned', lastMessage: '搬进隔离区 4 项（批次 x）',
    lastBatch: 'x', evidenceFile: 'C:/x/.dsh/residue/runs/x.json',
    runs: 2, cappedRuns: 0, consecutiveFailures: 0, nextDueAt: '2026-10-22T02:00:00.000Z',
    minGapMinutes: 1440, tickMinutes: 60, maxTargetsPerRun: 200, maxBytesPerRun: 64 * 1024 * 1024,
    maxConsecutiveFailures: 3, evidenceKeep: 100,
    settingsFile: 'C:/x/.dsh/residue/settings.json', stateFile: 'C:/x/.dsh/residue/schedule-state.json',
    runsDir: 'C:/x/.dsh/residue/runs',
  }
  const service = {
    async status() {
      return { ok: true, value: { counts: { safe: 1, confirm: 1 }, summary: null, items: [], truncated: 0, quarantine: { batches: 0, bytes: 0, files: 0 }, home: 'C:/x/.dsh', generatedAt: null, batches: [], schedule } }
    },
    async saveSchedule(request) { saved.push(request); return { ok: true, value: { trigger: request.cleanTrigger, intervalDays: request.cleanIntervalDays, message: '已保存' } } },
    async clean() { return { ok: true, value: { applied: false, items: 0, targets: 0, bytes: 0, unmatched: [], message: '计划' } } },
    async restore() { return { ok: true, value: { batch: 'x', restored: 0, failed: 0, message: '' } } },
    async purge() { return { ok: true, value: { batch: 'x', message: '' } } },
  }

  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service })
  const Section = slots[0].component

  // 第一遍：useEffect 里的 readStatus 是异步的，等它回来（拉到宿主的 status）
  react.reset()
  Section()
  await new Promise((resolve) => setTimeout(resolve, 0))
  react.reset()
  const tree = Section()

  const texts = collectText(tree).join('｜')
  assert.match(texts, /清理触发/, '设置页里必须有「清理触发」这一节')
  assert.ok(buttonByText(tree, '手动清理'), '要有「手动清理」这个选项')
  assert.ok(buttonByText(tree, '定时清理'), '要有「定时清理」这个选项')
  for (const days of [1, 3, 7]) {
    assert.ok(buttonByText(tree, `每 ${days} 天`), `要有「每 ${days} 天」这一档`)
  }
  assert.ok(buttonByText(tree, '保存'), '要有「保存」按钮')
  // 有界规则要写在界面上（使用者看得见上限，而不是只有代码知道）
  assert.match(texts, /只清安全档/)
  assert.match(texts, /200 个路径/)
  assert.match(texts, /64 MB/)
  assert.match(texts, /residue\/runs|residue\\runs/)
  // 上次执行 / 下次到点也要看得见
  assert.match(texts, /上次执行/)
  assert.match(texts, /2026-10-19 02:00/)
  assert.match(texts, /2026-10-22 02:00/)

  // 点「每 7 天」→ 重新渲染 → 点「保存」：提交给宿主的必须是刚选的那一档
  buttonByText(tree, '每 7 天').props.onClick()
  react.reset()
  const afterTier = Section()
  buttonByText(afterTier, '保存').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(saved, [{ cleanTrigger: 'scheduled', cleanIntervalDays: 7 }])

  // 切回手动也要能提交（默认那条路：不点按钮就不清）
  react.reset()
  const again = Section()
  buttonByText(again, '手动清理').props.onClick()
  react.reset()
  const manualTree = Section()
  buttonByText(manualTree, '保存').props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(saved[1], { cleanTrigger: 'manual', cleanIntervalDays: 7 })
  assert.match(collectText(manualTree).join('｜'), /不点就不动/, '手动那一档要说明"不点就不动"')
})
