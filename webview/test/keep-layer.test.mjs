/**
 * 保活层 / 样式表兜底的真测试（不依赖任何远端 CSS）。
 *
 * 三个真机 bug 是这份测试的由来（客户端 `client.js`）：
 *   1. `applyCss('')` / `applyCss(undefined)` 之后 `#dsh-webview-style` **必须存在**，
 *      否则 `#dsh-wv-keep` 会以 `position:static` 的普通块堆在 `<body>` 末尾，把页面撑高；
 *   2. `state.css` 非空时写入的必须是**宿主那份真样式**，不能被 MIN_CSS 顶掉
 *      （热重载后 buildShell 会带着上一次的 css 再走一遍 applyCss）；
 *   3. `placeShell()` 建出来的保活层**定位走内联兜底**，样式表缺席时也必须是
 *      `position:fixed; left:-20000px` —— 这是"一格都不占"的唯一保证。
 *
 * 做法：像浏览器那样加载 `client.js`（捕获 `window.__ModuleLoader__.load` 的注册），
 * 用一个**最小 DOM 桩**接住它要的那几个方法，然后**只走公开通路**驱动它：
 * `service.poll` 交命令 → 客户端执行 → `service.report` 回话。
 * 不 import 内部函数、不读闭包，所以测的是线上真正跑的那条路。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT = join(import.meta.dirname, '..', 'client.js')

/** MIN_CSS 的判据（`client.js` 里那条兜底规则的头尾）。 */
const MIN_CSS_HEAD = '#dsh-wv-keep{position:fixed'
const STYLE_ID = 'dsh-webview-style'
const KEEP_ID = 'dsh-wv-keep'

/**
 * 最小 DOM 桩：只实现 `client.js` 真正会用到的那些成员。
 *
 * **没有 CSS 级联**：这里没有 `getComputedStyle`、也没有样式表求值，
 * 所以"元素上是 `position:fixed`"只能来自内联 style —— 这正是要测的那件事。
 */
function createDom() {
  const registry = []
  const head = createElement('head')
  const body = createElement('body')

  function createElement(tag) {
    const listeners = new Map()
    const attrs = new Map()
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      style: {},
      textContent: '',
      innerHTML: '',
      parentNode: null,
      isConnected: false,
      children: [],
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false } },
      appendChild(child) {
        child.parentNode = node
        child.isConnected = true
        node.children.push(child)
        return child
      },
      remove() {
        node.isConnected = false
        if (node.parentNode !== null) {
          const index = node.parentNode.children.indexOf(node)
          if (index >= 0) node.parentNode.children.splice(index, 1)
          node.parentNode = null
        }
      },
      addEventListener(type, handler) {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(handler)
      },
      removeEventListener(type, handler) {
        const list = listeners.get(type)
        if (!list) return
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      },
      setAttribute(name, value) { attrs.set(String(name), String(value)) },
      getAttribute(name) { return attrs.has(String(name)) ? attrs.get(String(name)) : null },
      // 外壳的 innerHTML 不解析（这里不需要真实子节点）：querySelector 交一个新的空元素
      querySelector() { return createElement('div') },
      querySelectorAll() { return [] },
      closest() { return null },
      contains() { return false },
      click() {},
      focus() {},
      getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
    }
    registry.push(node)
    return node
  }

  const document = {
    head,
    body,
    documentElement: head,
    activeElement: null,
    hidden: false,
    createElement,
    getElementById(id) { return registry.find((node) => node.id === String(id)) ?? null },
    querySelector(selector) { return selector === 'body' ? body : head },
    querySelectorAll() { return [] },
    addEventListener() {},
    removeEventListener() {},
  }
  head.parentNode = document
  head.isConnected = true
  body.parentNode = document
  body.isConnected = true
  return { document, body, head, registry, createElement }
}

/**
 * 加载 `client.js`（与浏览器同一条路：捕获模块注册，再用假 react 跑工厂）。
 * @returns {{ exported: object, dom: object, reports: object[], deliver: (cmd: {cmd: string, args?: object}) => Promise<object> }}
 */
function loadClient() {
  const dom = createDom()
  const source = readFileSync(CLIENT, 'utf8')
  let registered = null
  const window = {
    __ModuleLoader__: { load(entry) { registered = entry } },
    addEventListener() {},
    removeEventListener() {},
  }
  const localStorage = {
    store: new Map(),
    getItem(key) { return this.store.has(key) ? this.store.get(key) : null },
    setItem(key, value) { this.store.set(key, String(value)) },
    removeItem(key) { this.store.delete(key) },
  }
  const context = vm.createContext({
    window,
    document: dom.document,
    localStorage,
    navigator: { userAgent: 'Mozilla/5.0 (test)' },
    console,
    URL,
    innerWidth: 1200,
    innerHeight: 800,
    // 0.16.1：客户端只在 Electron 桌面端（有 dshDesktop.browser）才领取命令（WebView2 的 split-workspace
    // 窗口没有它，领了命令只会报"当前页面不是桌面端"并抢走桌面窗口的命令）。这份测试走的是桌面端那条路，
    // 所以给一个最小的 browser 桩。
    dshDesktop: {
      browser: {
        async acquire() { return { lease: 'test-lease', partition: 'test-partition' } },
        async release() {},
      },
    },
    setTimeout,
    clearTimeout,
    // 长轮询是唯一的驱动，兜底定时器在测试里不许自己响（否则轮询会被重复拉起）
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (handle) => clearTimeout(handle),
  })
  vm.runInContext(source, context, { filename: CLIENT })
  assert.ok(registered, 'client.js 必须向 window.__ModuleLoader__ 注册模块')
  assert.equal(registered.id, 'dsh-plugin-webview')

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  }
  const exported = registered.factory((name) => {
    if (name === 'react') return react
    throw new Error('unexpected require: ' + name)
  })

  // ---- 假的 webviewProbe 服务：poll 交命令，report 收结果（与宿主 src/probe.js 同一个形状） ----
  const reports = []
  const queue = []
  const pollWaiters = []
  const deliverWaiters = new Map()
  let seq = 0

  function pushCommand(command) {
    if (pollWaiters.length > 0) { pollWaiters.shift()(command); return }
    queue.push(command)
  }

  const service = {
    poll() {
      if (queue.length > 0) return Promise.resolve(queue.shift())
      return new Promise((resolve) => { pollWaiters.push(resolve) })
    },
    report(payload) {
      reports.push(payload)
      const resolve = deliverWaiters.get(payload?.id)
      if (resolve !== undefined) { deliverWaiters.delete(payload.id); resolve(payload) }
      return Promise.resolve({ recorded: resolve !== undefined, id: payload?.id })
    },
  }

  const ctx = {
    effect(fn) { fn(); return () => {} },
    slots: { inject: (_key, callback) => { callback() }, register: () => () => {} },
    remote: { async $mount() { return () => {} } },
    inject(_names, callback) { callback({ remote: { webviewProbe: service } }) },
    logger: { info() {}, warn() {}, error() {} },
  }
  exported.apply(ctx)

  /** 交一条命令给客户端，等它回话（走的是真实的 poll → runCommand → report）。 */
  function deliver(command) {
    const id = 'cmd-' + (++seq)
    const done = new Promise((resolve) => { deliverWaiters.set(id, resolve) })
    pushCommand({ id, cmd: command.cmd, args: command.args ?? {}, script: command.script ?? null })
    return done
  }

  return { exported, dom, reports, deliver, service }
}

/** 取 `#dsh-webview-style`（不存在就是 null，正是要断言的失败形态）。 */
function styleNode(dom) {
  return dom.registry.find((node) => node.id === STYLE_ID) ?? null
}

test('两条多页的样式表缺席路径（applyCss("") / applyCss(undefined)）都留下 <style> 且含 position: fixed', async () => {
  for (const args of [{ css: '' }, {}]) {
    const { dom, deliver } = loadClient()
    // `library` 是宿主下发样式表的唯一命令；css 为空 / 缺字段就是"远端那份没到"
    const reply = await deliver({ cmd: 'library', args: { sites: [], favorites: [], history: [], sitesVersion: 0, ...args } })
    assert.equal(reply.ok, true, `library 命令必须成功回话（args=${JSON.stringify(args)}）`)

    const style = styleNode(dom)
    assert.ok(style !== null, `样式表缺席时 #${STYLE_ID} 必须存在（否则保活层按 static 排版，页面会被撑高）`)
    assert.equal(typeof style.textContent, 'string')
    assert.ok(style.textContent.length > 0, `#${STYLE_ID} 不许是空的`)
    assert.ok(
      style.textContent.includes('position:fixed') || style.textContent.includes('position: fixed'),
      `#${STYLE_ID} 的内容必须含 position: fixed；实际是：${style.textContent.slice(0, 120)}`,
    )
    assert.ok(style.textContent.startsWith(MIN_CSS_HEAD), `空 css 时写入的应是 MIN_CSS；实际是：${style.textContent.slice(0, 120)}`)
    assert.ok(dom.head.children.includes(style), '样式表必须真的挂进文档（挂不上等于没有）')
  }
})

test('state.css 非空时写入的是宿主那份真样式，且空 css 不会再把它顶成 MIN_CSS', async () => {
  const { dom, deliver } = loadClient()
  const realCss = '#dsh-wv-keep{position:fixed;left:-20000px}#dsh-wv .addr{color:#123456}/* sentinel */'
  await deliver({ cmd: 'library', args: { sites: [], favorites: [], history: [], sitesVersion: 0, css: realCss } })

  let style = styleNode(dom)
  assert.ok(style !== null, '收到真样式后 #dsh-webview-style 必须存在')
  assert.equal(style.textContent, realCss, '写进去的必须是宿主下发的真样式（逐字），不是兜底')

  // 热重载路径：buildShell 会带着上一次的 state.css 再走一遍 applyCss；空 css 不许把真样式覆盖成 MIN_CSS
  await deliver({ cmd: 'library', args: { sites: [], favorites: [], history: [], sitesVersion: 0, css: '' } })
  style = styleNode(dom)
  assert.ok(style !== null)
  assert.equal(style.textContent, realCss, '空 css 时不许拿 MIN_CSS 覆盖已收到的真样式')
  assert.ok(style.textContent.includes('/* sentinel */'), '真样式被兜底顶掉了：内容里已经没有宿主那份的痕迹')
})

test('placeShell() 产出的保活层靠内联定位：#dsh-wv-keep 在 body 里，position:fixed 且 left:-20000px', async () => {
  const { dom, deliver } = loadClient()
  // `hide` 会先 placeShell() 建壳挂进 body，再收起（收起只挪位置，不卸载）
  const reply = await deliver({ cmd: 'hide' })
  assert.equal(reply.ok, true)

  const keep = dom.registry.find((node) => node.id === KEEP_ID) ?? null
  assert.ok(keep !== null, `保活层 #${KEEP_ID} 必须被创建`)
  assert.equal(keep.parentNode?.tagName, 'BODY', '保活层必须挂在 body 上（不进 React 树）')
  assert.ok(dom.body.children.includes(keep), '保活层必须真的挂进 body')

  // 这个假 DOM 不做任何 CSS 级联：能读到 fixed / -20000px 就说明它们来自内联兜底，
  // 与远端样式表在不在无关（正是 0.15.4 修的那条）。
  assert.equal(keep.style.position, 'fixed', '保活层必须是 position:fixed（static 会堆进 body 流把页面撑高）')
  assert.equal(keep.style.left, '-20000px', '未激活时保活层必须整体挪出视口（一格都不占）')
  assert.equal(keep.style.top, '0px')
  assert.equal(keep.style.zIndex, '100')
  assert.equal(keep.style.overflow, 'hidden')
  assert.ok(keep.children.length > 0, '保活层里必须有外壳（#dsh-wv）')
})
