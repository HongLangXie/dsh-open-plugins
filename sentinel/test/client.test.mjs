/**
 * Client half (`client.js`) tests.
 *
 * The point is not coverage but the things that fail quietly:
 *   - the client descriptors must match the host `panelInvocations()` one-to-one (a drift shows
 *     up as "the page renders but no button does anything");
 *   - the page must really render the ledger and really truncate it (with a "show more" step);
 *   - "clear" must ask twice and then hand `confirm: true` to the host.
 *
 * No browser and no dependencies: `window.__ModuleLoader__`, `require('react')` and `ctx` are
 * stubbed, `apply` is called once, and the real descriptors are read out of `ctx.remote.$mount`.
 *
 * Run: node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_NAMESPACE, PANEL_PACKAGE, panelInvocations } from '../src/panel.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_SOURCE = await readFile(path.join(pluginDir, 'client.js'), 'utf8')
const PACKAGE = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const PATCH = await readFile(path.join(pluginDir, 'cordis.patch.yml'), 'utf8')

const NS = 'sentinel'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Minimal React stand-in: enough for `apply` to finish (the component is never rendered). */
const ReactStub = {
  createElement: () => null,
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

/**
 * Evaluate client.js once and run `apply`, collecting what happened.
 * @param {{ react?: object, service?: object }} [options]
 * @returns {{ registration: object, exportsObject: object, mounted: object|null, slots: object[], injected: string[][] }}
 */
function bootstrap(options = {}) {
  const loads = []
  const slots = []
  const injected = []
  const remoteCallbacks = []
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
    inject: (keys, callback) => {
      injected.push(keys)
      if (!callback) return
      // `deferRemote` models "the host namespace arrives after the page mounted".
      if (options.deferRemote === true && keys[0] === 'remote.' + NS) {
        remoteCallbacks.push(callback)
        return
      }
      callback({ remote: options.service ? { [NS]: options.service } : {} })
    },
    slots: {
      inject: (name, fn) => fn(),
      register: (registrationOptions, component) => { slots.push({ options: registrationOptions, component }); return () => {} },
    },
    remote: { $mount: async (contribution) => { mounted = contribution; return async () => {} } },
    logger: { info() {} },
  }

  exportsObject.apply(ctx)

  /** Deliver a Remote namespace that arrived after the page mounted. */
  function provideService(service) {
    for (const callback of remoteCallbacks) callback({ remote: { [NS]: service } })
  }

  return { registration, exportsObject, mounted, slots, injected, provideService }
}

test('client.js 的形态：惰性 CJS 工厂，且只 require 平台种子', () => {
  const { registration, exportsObject } = bootstrap()
  assert.ok(registration, '必须调用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PACKAGE.name, 'id 必须是包名')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.deepEqual(exportsObject.inject, ['slots', 'remote'])

  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  assert.deepEqual([...new Set(requires)], ['react'], '只准 require react（平台种子）')
})

test('两半的描述符**一一对应**（写错的话页面会出现但按钮没反应）', async () => {
  const { mounted } = bootstrap()
  await tick() // $mount is submitted asynchronously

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
  assert.deepEqual(normalize(client).map((item) => item.method), ['status', 'clear'], '只读 + 唯一写动作')

  assert.equal(PANEL_NAMESPACE, NS)
  assert.equal(PANEL_PACKAGE, PACKAGE.name)
  for (const descriptor of host) {
    assert.ok(descriptor.id.startsWith(PANEL_PACKAGE + '#' + PANEL_NAMESPACE + '/'), `id 前缀不对：${descriptor.id}`)
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧用 src-json')
  }
  for (const descriptor of client) {
    assert.equal(descriptor.result.mode, 'strict', '客户端侧 $mount 要求 strict')
    // `create` is mandatory; without it the whole page degrades to read-only.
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
  assert.ok(exportsObject.inject.includes('slots'), '插件级 inject 要包含 slots')
  assert.deepEqual(injected, [['remote.sentinel']], 'apply 里要等 remote.sentinel 就绪')

  const section = slots[0].options
  assert.equal(section.id, 'sentinel', 'list 槽位必填 id（本机实测）')
  assert.equal(typeof section.label, 'function', 'label 必须是 thunk（每次投影重读）')
  assert.equal(typeof section.label(), 'string', 'thunk 要返回普通字符串')
  assert.match(PATCH, new RegExp(`id:\\s*${section.id}\\b`), 'slot id 要与 cordis.patch.yml 的行 id 一致')
})

test('包声明：客户端半边要被正确声明（否则界面根本不加载）', () => {
  const declared = PACKAGE.exports['./client']
  const resolved = typeof declared === 'string' ? declared : declared && declared.default
  assert.equal(resolved, './client.js', 'exports 必须暴露 ./client（宿主只认这个键）')
  assert.ok(PACKAGE.files.includes('client.js'), 'files 白名单里必须有 client.js，否则装出来的包缺文件')
  assert.equal(PACKAGE.dsh.client.platform, 'web')
  assert.deepEqual(PACKAGE.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-slots'])
})

// ---------- rendering stand-in: a traversable tree with working useState / useEffect ----------
// There is no browser here, so these assertions are "the tree really contains these rows and
// clicking really submits this request". The client half is the one half that cannot be checked
// any other way — at least it must not blow up while rendering.
function makeTreeReact() {
  const states = []
  let cursor = 0
  return {
    reset() { cursor = 0 },
    api: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: (initial) => {
        const index = cursor++
        if (!(index in states)) states[index] = initial
        return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
      },
      // Run effects for real, so readStatus() fires and the page receives the host status.
      useEffect: (fn) => { fn() },
      useRef: (initial) => ({ current: initial }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    },
  }
}

function collectText(node, acc = []) {
  if (node === null || node === undefined || node === false) return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.push(String(node)); return acc }
  if (Array.isArray(node)) { for (const child of node) collectText(child, acc); return acc }
  if (node.children) for (const child of node.children) collectText(child, acc)
  return acc
}

function collectButtons(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) collectButtons(child, acc); return acc }
  if (node.type === 'button') acc.push(node)
  if (node.children) for (const child of node.children) collectButtons(child, acc)
  return acc
}

const buttonByText = (tree, label) => collectButtons(tree).find((button) => collectText(button).join('').includes(label))

/** Count rendered ledger rows: a row starts with an item-top div whose first child is the tag. */
function countRows(node, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc
  if (Array.isArray(node)) { for (const child of node) countRows(child, acc); return acc }
  const top = node.children && node.children[0]
  const tag = top && top.children && top.children[0]
  const tagText = tag && tag.type === 'span' ? collectText([tag]).join('') : ''
  if (/^[高中]$/.test(tagText)) acc.push(node)
  if (node.children) for (const child of node.children) countRows(child, acc)
  return acc
}

/** A fake host service holding `rows`, mirroring the real envelope contract. */
function makeService(rows) {
  const requests = []
  const cleared = []
  let limit = 20
  return {
    requests,
    cleared,
    rows,
    async status(request) {
      requests.push(request ?? {})
      limit = Number(request?.limit) > 0 ? Number(request.limit) : 20
      const all = [...rows].reverse()
      const items = all.slice(0, limit)
      return {
        ok: true,
        value: {
          items,
          shown: items.length,
          total: all.length,
          truncated: all.length - items.length,
          limit,
          maxItems: 200,
          unfinished: all.filter((item) => item.severity === 'high').length,
          keep: 200,
          journalFile: 'C:/x/.dsh/sentinel/journal.json',
          stats: { watching: 1, recorded: all.length, total: all.length, lastEventAt: '2026-10-19T02:00:00.000Z', stallMs: 180000 },
          generatedAt: '2026-10-19T03:00:00.000Z',
        },
      }
    },
    async clear(request) {
      cleared.push(request ?? {})
      if (request?.confirm === true) rows.length = 0
      return { ok: true, value: { cleared: request?.confirm === true, message: request?.confirm === true ? '看护账本已清空（内存与磁盘）。' : '还没清（要显式 confirm: true）。' } }
    },
  }
}

const makeRow = (index) => ({
  at: `2026-10-19T02:00:${String(index % 60).padStart(2, '0')}.000Z`,
  kind: index % 2 ? 'stalled-running' : 'turn-open-while-idle',
  severity: index % 2 ? 'medium' : 'high',
  sessionId: 'session-abcdef123456',
  turn: index,
  detail: `第 ${index} 条`,
})

test('清单渲染：拿得到数据，且按一页截断（显示更多再取下一页）', async () => {
  const rows = Array.from({ length: 25 }, (_, index) => makeRow(index + 1))
  const service = makeService(rows)
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service })
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  const tree = Section()

  const texts = collectText(tree).join('｜')
  assert.match(texts, /运行看护/)
  assert.match(texts, /正在看 1 个会话/)
  assert.match(texts, /账本共 25 条/)
  assert.equal(countRows(tree).length, 20, '第一页只许 20 条')
  assert.match(texts, /还有 5 条更早的事故没显示/)
  assert.ok(buttonByText(tree, '显示更多'), '被截断时必须给「显示更多」')
  assert.deepEqual(service.requests[0].limit, 20, '第一页请求 20 条')

  // Show more → the next page is requested and rendered.
  buttonByText(tree, '显示更多').props.onClick()
  await tick()
  react.reset()
  const more = Section()
  assert.equal(countRows(more).length, 25, '第二页必须把剩下的都显示出来')
  assert.equal(service.requests[service.requests.length - 1].limit, 40, '「显示更多」按 PAGE 递增地问宿主')
  assert.match(collectText(more).join('｜'), /已显示全部 25 条/)
  assert.ok(!buttonByText(more, '显示更多'), '没有更多时不该再给「显示更多」')

  // The truncation hint is bounded by maxItems, never unbounded ("show more" has a ceiling).
  assert.match(collectText(more).join('｜'), /一次最多显示 200 条/)
})

test('清空：要问两次，第二次才把 confirm: true 交给宿主，并立刻刷新清单', async () => {
  const rows = [makeRow(1), makeRow(2)]
  const service = makeService(rows)
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service })
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  const tree = Section()
  assert.equal(countRows(tree).length, 2)

  // First click only arms the button.
  buttonByText(tree, '清空账本').props.onClick()
  await tick()
  assert.deepEqual(service.cleared, [], '第一次点击不许调用清空')
  react.reset()
  const armed = Section()
  assert.ok(buttonByText(armed, '再点一次就清空'), '第一次点击之后必须变成二次确认的措辞')
  assert.ok(buttonByText(armed, '取消'), '要能取消')

  // Second click clears.
  buttonByText(armed, '再点一次就清空').props.onClick()
  await tick()
  assert.deepEqual(service.cleared, [{ confirm: true }], '清空必须带 confirm: true（后端那一道门）')

  react.reset()
  const after = Section()
  assert.equal(countRows(after).length, 0, '清空后界面立刻反映（不再列旧的事故）')
  assert.match(collectText(after).join('｜'), /账本里还没有事故/)
})

test('空账本：渲染成"还没有事故"，不崩', async () => {
  const service = makeService([])
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service })
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  const tree = Section()
  assert.equal(countRows(tree).length, 0)
  assert.match(collectText(tree).join('｜'), /账本里还没有事故/)
  assert.ok(!buttonByText(tree, '显示更多'))
})

test('宿主半边还没来：页面照常出现，明确说"只能看不能动"，点清空也不崩', async () => {
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api }) // no service
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  const tree = Section()
  assert.match(collectText(tree).join('｜'), /宿主半边还没就绪/)

  const button = buttonByText(tree, '清空账本')
  assert.equal(button.props.disabled, true, '宿主没就绪时清空按钮必须是禁用的')
  assert.doesNotThrow(() => button.props.onClick())
})

test('失败码透传到界面：横幅在标题下方，形状是 code：message（不许静默）', async () => {
  const failing = {
    async status() { return { ok: false, error: { code: 'status-failed', message: '账本读不动' } } },
    async clear() { return { ok: false, error: { code: 'clear-failed', message: '清空炸了' } } },
  }
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service: failing })
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  const tree = Section()

  const texts = collectText(tree).join('｜')
  assert.match(texts, /status-failed：账本读不动/, '宿主信封里的 code 必须原样出现在界面上')
  const top = collectText(tree.children.slice(0, 3)).join('')
  assert.match(top, /status-failed/, '错误必须紧贴标题（长页面底部等于没显示）')
  assert.ok(buttonByText(tree, '刷新'), '失败之后页面不能变成一片空白')

  // A failing write action lands in the same banner.
  buttonByText(tree, '清空账本').props.onClick()
  await tick()
  react.reset()
  const armed = Section()
  buttonByText(armed, '再点一次就清空').props.onClick()
  await tick()
  react.reset()
  assert.match(collectText(Section().children.slice(0, 3)).join(''), /clear-failed：清空炸了/)
})

test('空响应也算失败：宿主回了个没有 value 的信封时要报错', async () => {
  const react = makeTreeReact()
  const { slots } = bootstrap({ react: react.api, service: { async status() { return { ok: true } }, async clear() { return { ok: true } } } })
  const Section = slots[0].component
  react.reset()
  Section()
  await tick()
  react.reset()
  assert.match(collectText(Section().children.slice(0, 3)).join(''), /empty-response/)
})

test('宿主半边晚到：先明确报"未就绪"，命名空间到达后自己恢复可点（不许一直只读）', async () => {
  const rows = [makeRow(1)]
  const service = makeService(rows)
  const react = makeTreeReact()
  const { slots, provideService } = bootstrap({ react: react.api, deferRemote: true })
  const Section = slots[0].component

  react.reset()
  Section()
  await tick()
  react.reset()
  let tree = Section()
  assert.match(collectText(tree.children.slice(0, 3)).join(''), /宿主半边还没就绪/, '未就绪要在顶部说清楚')
  assert.equal(buttonByText(tree, '刷新').props.disabled, true)

  provideService(service)
  await tick()
  react.reset()
  tree = Section()
  assert.equal(buttonByText(tree, '刷新').props.disabled, false, '服务到位后按钮必须自己变成可点')
  const before = service.requests.length
  buttonByText(tree, '刷新').props.onClick()
  await tick()
  assert.equal(service.requests.length, before + 1, '点击之后必须真的调用宿主')
  react.reset()
  assert.match(collectText(Section()).join('｜'), /账本共 1 条/)
})
