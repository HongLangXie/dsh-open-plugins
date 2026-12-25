/**
 * 左栏分组器的真渲染测试（假 DOM + 假 React + 假 ctx），不依赖浏览器。
 *
 * 为什么值得写：这个插件的全部价值就在「左栏 DOM 被摆成三组」这一件事上，
 * 而本机浏览器控制扩展离线，界面根本没法目视。假 DOM 能把 ①分组顺序 ②标题插入
 * ③折叠只隐藏不卸载 ④幂等（不重复插标题） ⑤对齐失败时不动手 这五条钉死。
 *
 * 假 DOM 只实现 client.js 真正用到的那几个成员（appendChild / removeChild / children /
 * querySelector(All) / setAttribute / style），宁可窄也不做成「比浏览器宽松」的替身。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client.js')

/** tiny element. */
function el(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    textContent: '',
    parentElement: null,
    _listeners: {},
    get childrenList() { return node.children },
    appendChild(child) {
      if (child && child.isFragment) {
        for (const item of child.children.slice()) node.appendChild(item)
        child.children.length = 0
        return child
      }
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = node
      node.children.push(child)
      return child
    },
    removeChild(child) {
      const at = node.children.indexOf(child)
      if (at >= 0) node.children.splice(at, 1)
      child.parentElement = null
      return child
    },
    remove() { if (node.parentElement) node.parentElement.removeChild(node) },
    setAttribute(name, value) { node.attrs[name] = String(value) },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : null },
    addEventListener(type, handler) { (node._listeners[type] || (node._listeners[type] = [])).push(handler) },
    dispatch(type) { for (const handler of node._listeners[type] || []) handler({ preventDefault() {}, stopPropagation() {} }) },
    querySelector(selector) {
      const found = node.querySelectorAll(selector)
      return found.length ? found[0] : null
    },
    querySelectorAll(selector) {
      return qsa(node, predicateFor(selector))
    },
  }
  return node
}

/** 只支持本插件真正用到的两种选择器：标签名、[属性] / [属性="值"]。 */
function predicateFor(selector) {
  const text = String(selector).trim()
  const attr = /^\[\s*([^\]=\s]+)\s*(?:=\s*"([^"]*)"\s*)?\]$/.exec(text)
  if (attr) {
    const name = attr[1]
    const want = attr[2]
    return (node) => {
      if (!Object.prototype.hasOwnProperty.call(node.attrs, name)) return false
      return want === undefined ? true : node.attrs[name] === want
    }
  }
  return (node) => node.tagName === text.toUpperCase()
}

function fragment() {
  const node = el('fragment')
  node.isFragment = true
  return node
}

function matches(node, test) {
  return test(node)
}

function walk(node, out) {
  for (const child of node.children) { out.push(child); walk(child, out) }
  return out
}

function qsa(root, predicate) {
  return walk(root, []).filter(predicate)
}

/** 造一个「设置面板 + 左栏按钮」的假 DOM，返回句柄。 */
function makePanel(ids) {
  const body = el('body')
  const panel = el('div')
  panel.setAttribute('data-shortcut-modal', 'settings')
  const nav = el('nav')
  const title = el('div')
  title.textContent = '设置'
  const list = el('div')
  const cells = ids.map((id) => {
    const cell = el('button')
    const span = el('span')
    span.textContent = '页 ' + id
    cell.appendChild(span)
    cell.setAttribute('data-id', id) // 只为测试断言用，client.js 不读它
    list.appendChild(cell)
    return cell
  })
  nav.appendChild(title)
  nav.appendChild(list)
  panel.appendChild(nav)
  body.appendChild(panel)
  return { body, panel, nav, list, cells }
}

function installGlobals(handle) {
  const store = new Map()
  const observers = []
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this) }
    observe() {}
    disconnect() {}
    fire() { this.callback([]) }
  }
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
  }
  globalThis.window = { localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)) },
  } }
  globalThis.document = {
    body: handle.body,
    querySelector(selector) {
      if (selector === '[data-shortcut-modal="settings"]') return handle.panel
      return null
    },
    createElement: (tag) => el(tag),
    createDocumentFragment: () => fragment(),
  }
  globalThis.MutationObserver = FakeMutationObserver
  return {
    store,
    observers,
    restore() {
      globalThis.window = previous.window
      globalThis.document = previous.document
      globalThis.MutationObserver = previous.MutationObserver
    },
  }
}

function fakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
}

/** 载入 client.js，返回它注册出来的模块。 */
async function loadClient() {
  let captured = null
  globalThis.window.__ModuleLoader__ = { load: (entry) => { captured = entry } }
  const url = `file:///${CLIENT.replace(/\\/g, '/')}?t=${Math.random()}`
  await import(url)
  assert.ok(captured, 'client.js 没有向 __ModuleLoader__ 注册自己')
  const module = captured.factory((name) => {
    assert.equal(name, 'react', '客户端半边只许 require("react")，实际还 require 了：' + name)
    return fakeReact()
  })
  return { entry: captured, module }
}

/** 等异步链跑完（apply 里有 void(async …)）。 */
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function makeCtx(ids, service, { withEntries = true } = {}) {
  const registered = []
  const slots = {
    snapshot: (key) => [{
      type: 'slot',
      name: key,
      occupants: ids.map((id, index) => ({ id, order: index * 10, priority: 0, active: true })),
    }],
    register: (options, component) => { registered.push({ options, component }); return () => {} },
    inject: (key, callback) => { callback(); return () => {} },
  }
  // 首选路径：外壳渲染左栏用的就是 entries()；测试默认给上，另有一条测 snapshot 兜底
  if (withEntries) {
    slots.entries = (key) => ids.map((id, index) => ({ component: () => null, options: { id, order: index * 10, label: () => '页 ' + id } }))
  }
  const mounted = []
  const ctx = {
    slots,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') dispose() },
    inject: (keys, callback) => {
      if (keys.some((key) => key === 'remote.settingsGroups')) callback({ remote: { settingsGroups: service } })
    },
    remote: { $mount: async (contribution) => { mounted.push(contribution); return () => {} } },
  }
  return { ctx, registered, mounted }
}

const ENTRIES = [
  { kind: 'official', bundle: '@deepseek-ai/dsh-client-ui-settings-account', version: '1', source: null, keys: ['account'] },
  { kind: 'official', bundle: '@deepseek-ai/dsh-client-ui-settings-general', version: '1', source: null, keys: ['general'] },
  { kind: 'own', bundle: 'dsh-plugin-jira', version: '0.1.5', source: 'link:D:/x', keys: ['jira'] },
  { kind: 'thirdparty', bundle: 'dsh-better-sidebar', version: '0.28.0', source: '^0.28.0', keys: ['better-sidebar'] },
]

const IDS = ['account', 'general', 'better-sidebar', 'jira']

test('把左栏按三类重排，并在每组前插一个分组标题；原生按钮一个不丢', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const query = () => undefined
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    const { ctx } = makeCtx(IDS, service)
    void query
    module.apply(ctx)
    await settle()

    const heads = handle.list.children.filter((node) => node.getAttribute('data-sg-head'))
    assert.equal(heads.length, 3, '应有三组标题')
    // 视觉顺序靠 flex order，**按钮本身一个都没动**
    const sorted = heads.slice().sort((a, b) => Number(a.style.order) - Number(b.style.order))
    assert.deepEqual(sorted.map((node) => node.getAttribute('data-sg-head')), ['official', 'own', 'thirdparty'])
    assert.deepEqual(sorted.map((node) => node.children[2].textContent), ['2', '1', '1'])
    assert.match(sorted[0].children[1].textContent, /官方/)

    const orderOf = (id) => handle.cells.find((cell) => cell.getAttribute('data-id') === id).style.order
    assert.deepEqual(
      [orderOf('account'), orderOf('general'), orderOf('jira'), orderOf('better-sidebar')],
      ['1', '2', '4', '6'],
      '官方两页在前、自写其次、开源最后；标题占 0/3/5',
    )
    // 原生 DOM 顺序一个都没改，每个按钮仍挂在同一个父容器上（React 的引用不会失效）
    assert.deepEqual(
      handle.list.children.filter((node) => node.tagName === 'BUTTON').map((node) => node.getAttribute('data-id')),
      IDS,
    )
    for (const cell of handle.cells) assert.equal(cell.parentElement, handle.list, '原生按钮被挪出原父容器了')
  } finally {
    env.restore()
  }
})

test('点分组标题 = 折叠：只 display:none，不移动也不卸载', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    const { ctx } = makeCtx(IDS, service)
    module.apply(ctx)
    await settle()

    const head = handle.list.children.find((node) => node.getAttribute('data-sg-head') === 'own')
    assert.ok(head, '没找到 own 分组标题')
    head.dispatch('click')
    await settle()

    const jira = handle.cells.find((cell) => cell.getAttribute('data-id') === 'jira')
    assert.equal(jira.style.display, 'none', '折叠后该组按钮应被隐藏')
    assert.equal(jira.parentElement, handle.list, '隐藏不等于移出 DOM')
    const account = handle.cells.find((cell) => cell.getAttribute('data-id') === 'account')
    assert.notEqual(account.style.display, 'none', '别的组不该被一起隐藏')
    // 折叠状态落 localStorage
    assert.match(env.store.get('settings-groups.collapsed') || '', /own/)

    head.dispatch('click')
    await settle()
    assert.notEqual(jira.style.display, 'none', '再点一次应展开')
  } finally {
    env.restore()
  }
})

test('幂等：宿主重排后 observer 再触发一次，不重复插标题', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    const { ctx } = makeCtx(IDS, service)
    module.apply(ctx)
    await settle()
    const before = handle.list.children.length

    // 模拟 React 重渲染把按钮摆回原生顺序（标题节点留在原地）
    for (const cell of handle.cells) { handle.list.removeChild(cell); handle.list.appendChild(cell) }
    for (const observer of env.observers) observer.fire()
    await new Promise((resolve) => setTimeout(resolve, 200))
    await settle()

    assert.equal(handle.list.children.length, before, '标题被重复插入了')
    assert.equal(handle.list.children.filter((node) => node.getAttribute('data-sg-head')).length, 3)
  } finally {
    env.restore()
  }
})

test('账本与 DOM 对不上时不分组（宁可原样，也不乱摆）', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    // 账本少一页
    const { ctx } = makeCtx(['account', 'general'], service)
    module.apply(ctx)
    await settle()
    assert.equal(handle.list.children.filter((node) => node.getAttribute('data-sg-head')).length, 0)
    assert.deepEqual(handle.list.children.map((node) => node.getAttribute('data-id')), IDS)
  } finally {
    env.restore()
  }
})

test('拿不到分类数据时不分组（远端失败只影响分组，不影响设置页本身）', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: false, error: { code: 'E', message: 'boom' } }) }
    const { ctx } = makeCtx(IDS, service)
    module.apply(ctx)
    await settle()
    assert.equal(handle.list.children.filter((node) => node.getAttribute('data-sg-head')).length, 0)
    assert.equal(handle.list.children.length, IDS.length)
  } finally {
    env.restore()
  }
})

test('id 与包名对不上时按词根归类，谁都不认领的落「官方」', async () => {
  const ids = ['account', 'commandcode', 'mystery']
  const handle = makePanel(ids)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const entries = [
      { kind: 'official', bundle: '@deepseek-ai/dsh-client-ui-settings-account', version: '1', source: null, keys: ['account', 'dsh-client-ui-settings-account'] },
      // 设置页 id 是 `commandcode`，包的 rowId 却是 `llm-commandcode`：只能靠词根对上
      { kind: 'thirdparty', bundle: '@mars-sea/dsh-commandcode-provider', version: '0.14.4', source: '@mars-sea/dsh-commandcode-provider@^0.14.4', keys: ['llm-commandcode', '@mars-sea/dsh-commandcode-provider'] },
    ]
    const service = { list: async () => ({ ok: true, value: { entries } }) }
    const { ctx } = makeCtx(ids, service)
    module.apply(ctx)
    await settle()

    const groupOf = (id) => {
      const cell = handle.cells.find((node) => node.getAttribute('data-id') === id)
      const heads = handle.list.children
        .filter((node) => node.getAttribute('data-sg-head'))
        .sort((a, b) => Number(a.style.order) - Number(b.style.order))
      let kind = null
      for (const head of heads) if (Number(cell.style.order) > Number(head.style.order)) kind = head.getAttribute('data-sg-head')
      return kind
    }
    assert.equal(groupOf('account'), 'official')
    assert.equal(groupOf('commandcode'), 'thirdparty', 'llm-commandcode 的词根应认出 commandcode')
    assert.equal(groupOf('mystery'), 'official', '谁都不认领的一律当官方（设置页 id 与包名本来就无关）')
  } finally {
    env.restore()
  }
})

test('entries() 不可用时走 snapshot 兜底，同样能分组', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    const { ctx } = makeCtx(IDS, service, { withEntries: false })
    module.apply(ctx)
    await settle()
    assert.equal(handle.list.children.filter((node) => node.getAttribute('data-sg-head')).length, 3)
  } finally {
    env.restore()
  }
})

test('只注册一个 settings.section；远端 codec 是 strict 且带 create（少 create 会让 $mount 直接失败）', async () => {
  const handle = makePanel(IDS)
  const env = installGlobals(handle)
  try {
    const { module } = await loadClient()
    const service = { list: async () => ({ ok: true, value: { entries: ENTRIES } }) }
    const { ctx, registered, mounted } = makeCtx(IDS, service)
    module.apply(ctx)
    await settle()
    assert.equal(registered.length, 1)
    assert.equal(registered[0].options.name, 'settings.section')
    assert.equal(registered[0].options.id, 'settings-groups')
    assert.equal(registered[0].options.order, 290)
    assert.equal(typeof registered[0].component, 'function')

    assert.equal(mounted.length, 1, '没有提交 Host-for-Client 描述符')
    const contribution = mounted[0]
    assert.equal(contribution.package, 'dsh-plugin-settings-groups')
    const descriptor = contribution.descriptors[0]
    assert.equal(descriptor.id, 'dsh-plugin-settings-groups#settingsGroups/list')
    assert.equal(descriptor.service, 'settingsGroups')
    assert.equal(descriptor.namespace, 'settingsGroups')
    assert.equal(descriptor.method, 'list')
    assert.equal(descriptor.parameters[0].name, 'request')
    for (const codec of [descriptor.parameters[0].codec, descriptor.result]) {
      assert.equal(codec.mode, 'strict')
      // 形状由宿主 typert 逐字固定：typeSymbol + create() → { parse }
      assert.equal(typeof codec.typeSymbol, 'string')
      assert.equal(typeof codec.create, 'function', 'strict codec 没有 create() → $mount 会失败')
      assert.equal(codec.create().parse(5), 5)
    }
  } finally {
    env.restore()
  }
})
