/**
 * `tools/check-client-bundles.mjs` 的 stub 层。
 *
 * 这里只放"假的宿主环境"：宿主静态模块表、服务表、React / primitives / DOM /
 * 浏览器全局的 stub，以及最小 ctx stub。闸门的判定逻辑（收集 bundle、拼接编译、
 * 求值、profile 校验）留在主文件里。
 *
 * 拆出来的原因：主文件超过仓库「单个代码文件不超过 600 行」的约定
 * （`AGENTS.md` 动手时第 6 条）。这里只是搬家，stub 的语义一个字节都没改。
 */

/**
 * 宿主渲染器**真实**的静态模块表（11 个）。
 *
 * 依据：宿主 `@deepseek-ai/dsh-client-modules` 的 `staticModules` 种子表。
 * 表里没有的名字，`require()` 会直接报
 * `require("…") missed the module table`，整批 web boot 失败。
 *
 * 注意：**没有 `cordis`**。宿主只提供 `@deepseek-ai/cordis`，写成
 * `require('cordis')` 在真机上必炸（2026-11-21 审计反例 4）。
 */
export const HOST_PROVIDED = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

/**
 * 宿主客户端**真有的服务名**（`inject` 只许声明这些）。
 *
 * 前 19 个是从 `app.asar` 里 `@deepseek-ai/dsh-client-*` 的 `provide()` 抽出来的；
 * 中间一组是仓库插件实际 inject 的内核服务；最后一组是常见宿主服务，避免把
 * 合法插件误判成"服务不存在"。不在表里的名字（例如 `no-such-service`）会让
 * cordis fiber 停在 `PENDING (waiting for service: …)`，web boot 报 entry did not activate。
 */
export const HOST_SERVICES = new Set([
  'actionCards', 'chatFileMentions', 'connection', 'contextMenus', 'documentPreviews',
  'feedbackUi', 'fileActions', 'fileDrag', 'layout', 'locale', 'modules',
  'pluginChanges', 'pluginNavigation', 'resources', 'sidebarRight', 'sidebarRightTabs',
  'theme', 'uiRenderer', 'userQuestionPanels',
  'slots', 'remote', 'sessions', 'uiSession', 'uiConversation', 'uiWorkspace', 'workspaces', 'betterSidebar',
  'pluginManager', 'tools', 'settings', 'loader', 'logger',
  'configForms', 'modelDirectories', 'commandUi',
  'conversation', 'shell', 'commands', 'i18n', 'storage', 'http', 'fs',
  'notify', 'dialog', 'clipboard', 'keymap', 'timer', 'telemetry', 'updater',
  'webview', 'dock', 'sidebar', 'editor', 'terminal', 'files', 'search',
  'git', 'tasks', 'debug', 'extensions', 'host', 'app', 'config', 'user',
  'auth', 'network',
])

/** 最小可用的 React stub：只要不抛错即可，不追求渲染语义。 */
export function makeReactStub() {
  const noop = () => null
  class Component {
    constructor(props) { this.props = props || {}; this.state = {} }
    setState() {}
    forceUpdate() {}
    render() { return null }
  }
  class PureComponent extends Component {}
  return {
    createElement: noop,
    cloneElement: (element) => element,
    isValidElement: () => false,
    createContext: () => ({ Provider: 'Provider', Consumer: 'Consumer' }),
    createRef: () => ({ current: null }),
    forwardRef: (render) => render,
    memo: (component) => component,
    Fragment: 'Fragment',
    StrictMode: 'StrictMode',
    Suspense: 'Suspense',
    Component,
    PureComponent,
    Children: { map: () => [], toArray: () => [], count: () => 0, only: (child) => child },
    useState: (initial) => [initial, () => {}],
    useReducer: (reducer, initial) => [initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useInsertionEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (callback) => callback,
    useRef: () => ({ current: null }),
    useContext: () => null,
    useId: () => 'id',
    useTransition: () => [false, (callback) => callback()],
    useDeferredValue: (value) => value,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    startTransition: (callback) => callback(),
  }
}

export function makeReactDomStub() {
  return {
    createPortal: () => null,
    createRoot: () => ({ render: () => {}, unmount: () => {} }),
    flushSync: (callback) => callback(),
  }
}

/**
 * 一个"什么属性都能取、取到的东西都能调用"的假对象。
 *
 * 用来兜住宿主服务与静态模块：`ctx.remote.$mount(...)`、`ctx.get('sessions').list`、
 * `zod.object(...)` 这类写法都拿到可调用的空实现，而不是 undefined。
 * `then` 故意返回 undefined，避免被 `await` 当成 thenable。
 */
export function makeCallableStub(label = 'stub') {
  const cache = new Map()
  const target = function stub() { return makeCallableStub(`${label}()`) }
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'then') return undefined
      if (prop === Symbol.toPrimitive) return () => ''
      if (prop === Symbol.toStringTag) return 'Stub'
      if (prop === Symbol.iterator) return function* () {}
      if (prop === 'toJSON') return () => ({})
      if (prop === 'length') return 0
      if (prop === 'map' || prop === 'filter' || prop === 'slice' || prop === 'flatMap') return () => []
      if (prop === 'forEach' || prop === 'some' || prop === 'every' || prop === 'find') {
        return () => (prop === 'every' ? true : prop === 'some' ? false : undefined)
      }
      if (prop === 'includes') return () => false
      if (prop === 'toString') return () => ''
      if (prop in obj) return obj[prop]
      if (!cache.has(prop)) cache.set(prop, makeCallableStub(String(prop)))
      return cache.get(prop)
    },
    set(obj, prop, value) { obj[prop] = value; return true },
    apply() { return makeCallableStub(`${label}()`) },
    construct() { return makeCallableStub(`new ${label}`) },
  })
}

/**
 * `@deepseek-ai/dsh-client-ui-primitives` 的 Proxy stub。
 *
 * 这个包导出的是**组件**，插件常见写法是
 *   const { Button } = require('@deepseek-ai/dsh-client-ui-primitives')
 *   Button.displayName = '…'
 * 如果返回 `{}`，解构出来是 undefined，`Button.displayName = …` 会抛
 * `Cannot set properties of undefined` —— 那是闸门的假阳性，不是插件的问题。
 * 所以任意属性都返回一个**可调用、可写属性**的假组件。
 */
export function makePrimitivesStub() {
  const cache = new Map()
  const target = function Stub() {}
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'then') return undefined
      if (prop === Symbol.toStringTag) return 'PrimitivesStub'
      if (prop in obj) return obj[prop]
      if (!cache.has(prop)) {
        const component = function StubComponent() {}
        component.displayName = String(prop)
        cache.set(prop, component)
      }
      return cache.get(prop)
    },
    set(obj, prop, value) { obj[prop] = value; return true },
  })
}

/** 一个够用的 DOM 元素 stub：宁可给空实现，也不要给 undefined。 */
export function makeElementStub(tag = 'div') {
  const element = {
    tagName: String(tag).toUpperCase(),
    nodeName: String(tag).toUpperCase(),
    nodeType: 1,
    style: { setProperty: () => {}, removeProperty: () => {}, getPropertyValue: () => '', cssText: '' },
    dataset: {},
    classList: { add: () => {}, remove: () => {}, toggle: () => false, contains: () => false, replace: () => {} },
    attributes: {},
    children: [],
    childNodes: [],
    parentNode: null,
    textContent: '',
    innerHTML: '',
    innerText: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    offsetWidth: 0,
    offsetHeight: 0,
    clientWidth: 0,
    clientHeight: 0,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
    setAttribute(name, value) { this.attributes[name] = value },
    getAttribute(name) { return this.attributes[name] ?? null },
    removeAttribute(name) { delete this.attributes[name] },
    hasAttribute(name) { return name in this.attributes },
    appendChild(child) { this.children.push(child); if (child) child.parentNode = this; return child },
    append(...nodes) { for (const node of nodes) this.appendChild(node) },
    prepend(...nodes) { for (const node of nodes) this.appendChild(node) },
    insertBefore(child) { this.children.push(child); if (child) child.parentNode = this; return child },
    removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); return child },
    replaceChild(child) { this.children.push(child); return child },
    remove() { if (this.parentNode) this.parentNode.removeChild(this) },
    replaceWith() {},
    before() {},
    after() {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
    querySelector: () => makeElementStub(),
    querySelectorAll: () => [],
    closest: () => makeElementStub(),
    matches: () => false,
    contains: () => false,
    cloneNode: () => makeElementStub(tag),
    focus: () => {},
    blur: () => {},
    click: () => {},
    scrollIntoView: () => {},
    getContext: () => null,
    animate: () => ({ cancel: () => {}, finished: Promise.resolve() }),
  }
  return element
}

/** 浏览器全局的 stub 集合；`makeSandboxGlobals` 把它们铺到 sandbox 上。 */
export function makeBrowserStubs() {
  const storage = () => ({
    getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
    key: () => null, length: 0,
  })
  const observer = class {
    constructor(callback) { this.callback = callback }
    observe() {} unobserve() {} disconnect() {} takeRecords() { return [] }
  }
  const document = {
    documentElement: Object.assign(makeElementStub('html'), { lang: 'zh-CN' }),
    body: makeElementStub('body'),
    head: makeElementStub('head'),
    title: '',
    cookie: '',
    hidden: false,
    visibilityState: 'visible',
    activeElement: makeElementStub('body'),
    fonts: { ready: Promise.resolve(), addEventListener: () => {}, removeEventListener: () => {} },
    createElement: (tag) => makeElementStub(tag),
    createElementNS: (_namespace, tag) => makeElementStub(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parentNode: null }),
    createDocumentFragment: () => makeElementStub('fragment'),
    createEvent: (type) => ({ type, preventDefault() {}, stopPropagation() {} }),
    getElementById: () => makeElementStub(),
    getElementsByClassName: () => [],
    getElementsByTagName: () => [],
    querySelector: () => makeElementStub(),
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    execCommand: () => false,
    hasFocus: () => true,
  }
  const navigator = {
    language: 'zh-CN', languages: ['zh-CN'], userAgent: 'node', platform: 'Win32',
    maxTouchPoints: 0, onLine: true,
    clipboard: { writeText: async () => {}, readText: async () => '' },
    mediaDevices: { getUserMedia: async () => ({}) },
    permissions: { query: async () => ({ state: 'granted' }) },
  }
  const location = {
    href: 'dsh-app://app/', origin: 'dsh-app://app', protocol: 'dsh-app:',
    host: 'app', hostname: 'app', port: '', pathname: '/', search: '', hash: '',
    assign: () => {}, replace: () => {}, reload: () => {}, toString: () => 'dsh-app://app/',
  }
  const history = {
    length: 1, state: null, pushState: () => {}, replaceState: () => {},
    back: () => {}, forward: () => {}, go: () => {},
  }
  const screen = {
    width: 1920, height: 1080, availWidth: 1920, availHeight: 1080,
    colorDepth: 24, pixelDepth: 24, orientation: { type: 'landscape-primary', angle: 0 },
  }
  const getComputedStyle = () => new Proxy({ getPropertyValue: () => '' }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
      return ''
    },
  })
  const fetch = async () => ({
    ok: true, status: 200, statusText: 'OK', url: '',
    headers: { get: () => null, has: () => false, forEach: () => {} },
    json: async () => ({}), text: async () => '', arrayBuffer: async () => new ArrayBuffer(0),
    blob: async () => new Blob(), clone() { return this },
  })
  const WebSocket = class {
    constructor(url) {
      this.url = url; this.readyState = 0
      this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null
    }
    send() {} close() {} addEventListener() {} removeEventListener() {}
  }
  const setTimeoutSafe = (callback, ms, ...args) => {
    const timer = setTimeout(callback, ms, ...args)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return timer
  }
  const setIntervalSafe = (callback, ms, ...args) => {
    const timer = setInterval(callback, ms, ...args)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return timer
  }
  const requestAnimationFrame = (callback) => setTimeoutSafe(() => callback(Date.now()), 0)
  const requestIdleCallback = (callback) => setTimeoutSafe(() => callback({ didTimeout: false, timeRemaining: () => 0 }), 0)
  return {
    document, navigator, location, history, screen, getComputedStyle, fetch, WebSocket,
    observer, storage, setTimeoutSafe, setIntervalSafe, requestAnimationFrame, requestIdleCallback,
    matchMedia: (query) => ({
      matches: false, media: String(query), onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => true,
    }),
  }
}

/** `slots` 服务：inject/register 可调用，entries 返回空数组。 */
export function makeSlotsStub() {
  return {
    inject: () => () => {},
    register: () => () => {},
    entries: () => [],
    snapshot: () => ({}),
    get: () => null,
    has: () => false,
    on: () => () => {},
  }
}

/** `locale` 服务：register/bind/subscribe 都要能调。 */
export function makeLocaleStub() {
  return {
    register: () => () => {},
    bind: () => (key) => key,
    t: (key) => key,
    subscribe: () => () => {},
    getSnapshot: () => ({}),
    language: 'zh-CN',
    languages: ['zh-CN'],
  }
}

export function makeServiceStub(name) {
  if (name === 'slots') return makeSlotsStub()
  if (name === 'locale') return makeLocaleStub()
  return makeCallableStub(name)
}

/**
 * 最小 ctx stub。
 *
 * 关键点：**没在 inject 里声明的服务，读属性就抛**——这正是 cordis 的行为，
 * 也是审计反例 5（`apply()` 里直接读 `ctx.slots` 但 inject 没写 slots）在真机上
 * 报 `cannot get property "slots" without inject` 的原因。
 * 核心方法（effect/on/emit/get/set/provide/inject/logger/theme/loader/tools/settings/connection）
 * 一直可用；slots/locale/layout/remote 等按 inject 放行。
 */
export function makeCtxStub(injectNames) {
  const declaredBases = new Set(injectNames.map((name) => String(name).split('.')[0]))
  const services = new Map()
  const service = (name) => {
    if (!services.has(name)) services.set(name, makeServiceStub(name))
    return services.get(name)
  }
  const core = {
    effect(fn) {
      if (typeof fn !== 'function') return () => {}
      const result = fn()
      if (result && typeof result.then === 'function') result.catch(() => {})
      return typeof result === 'function' ? result : () => {}
    },
    on: () => () => {},
    emit: () => {},
    get: (name) => service(String(name)),
    set: () => {},
    provide: () => {},
    inject: () => () => {},
    logger: makeCallableStub('logger'),
    theme: makeCallableStub('theme'),
    loader: makeCallableStub('loader'),
    tools: makeCallableStub('tools'),
    settings: makeCallableStub('settings'),
    connection: makeCallableStub('connection'),
    plugin: (def) => {
      if (def && typeof def.apply === 'function') {
        const raw = typeof def.inject === 'function' ? def.inject() : def.inject
        def.apply(makeCtxStub(Array.isArray(raw) ? raw : []))
      }
      return () => {}
    },
  }
  const proxy = new Proxy(core, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol') return undefined
      if (declaredBases.has(prop)) return service(prop)
      throw new Error(`cannot get property "${prop}" without inject`)
    },
    has(target, prop) {
      return prop in target || (typeof prop === 'string' && declaredBases.has(prop))
    },
  })
  return proxy
}

/**
 * 造一个"浏览器窗口"：把 DOM / 浏览器全局 / `__ModuleLoader__` 铺到同一个对象上，
 * 再让 `window` / `self` / `globalThis` / `top` / `parent` / `frames` 都指向它自己。
 *
 * @param {{ require: Function, load: Function }} hooks 主文件提供的模块解析与注册钩子
 * @returns {object} 可直接交给 `vm.runInNewContext` 的 sandbox
 */
export function makeSandboxGlobals({ require, load }) {
  const browser = makeBrowserStubs()
  const sandbox = {
    require,
    console,
    setTimeout: browser.setTimeoutSafe,
    clearTimeout,
    setInterval: browser.setIntervalSafe,
    clearInterval,
    queueMicrotask,
    Promise,
    Date,
    Math,
    JSON,
    document: browser.document,
    localStorage: browser.storage(),
    sessionStorage: browser.storage(),
    navigator: browser.navigator,
    location: browser.location,
    history: browser.history,
    screen: browser.screen,
    devicePixelRatio: 1,
    innerWidth: 1280,
    innerHeight: 800,
    outerWidth: 1280,
    outerHeight: 800,
    matchMedia: browser.matchMedia,
    getComputedStyle: browser.getComputedStyle,
    MutationObserver: browser.observer,
    IntersectionObserver: browser.observer,
    ResizeObserver: browser.observer,
    WebSocket: browser.WebSocket,
    requestAnimationFrame: browser.requestAnimationFrame,
    cancelAnimationFrame: clearTimeout,
    requestIdleCallback: browser.requestIdleCallback,
    cancelIdleCallback: clearTimeout,
    fetch: browser.fetch,
    AbortController: class {
      constructor() {
        this.signal = {
          aborted: false, reason: undefined, onabort: null,
          addEventListener: () => {}, removeEventListener: () => {},
          throwIfAborted: () => {},
        }
      }
      abort() { this.signal.aborted = true }
    },
    AbortSignal: {
      abort: () => ({ aborted: true, addEventListener: () => {}, throwIfAborted: () => {} }),
      timeout: () => ({ aborted: false, addEventListener: () => {}, throwIfAborted: () => {} }),
    },
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    Event: class { constructor(type) { this.type = type } preventDefault() {} stopPropagation() {} },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    MouseEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    PointerEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    DragEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    ClipboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    FocusEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    InputEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    UIEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    TextEncoder,
    TextDecoder,
    URL: class extends URL {
      static createObjectURL() { return 'blob:stub' }
      static revokeObjectURL() {}
    },
    URLSearchParams,
    Blob: class { constructor(parts, options) { this.size = 0; this.type = options?.type || '' } },
    File: class { constructor(parts, name, options) { this.name = name; this.size = 0; this.type = options?.type || '' } },
    FormData: class {
      append() {} set() {} get() { return null } getAll() { return [] }
      has() { return false } delete() {} entries() { return [][Symbol.iterator]() }
    },
    FileReader: class { readAsText() {} readAsDataURL() {} readAsArrayBuffer() {} addEventListener() {} },
    Image: class { constructor() { this.src = ''; this.onload = null; this.onerror = null } addEventListener() {} },
    Audio: class { constructor() { this.src = ''; this.play = () => Promise.resolve(); this.pause = () => {} } },
    XMLHttpRequest: class { open() {} send() {} setRequestHeader() {} addEventListener() {} },
    DOMParser: class { parseFromString() { return browser.document } },
    CSS: { escape: (value) => String(value), supports: () => true },
    getSelection: () => ({ removeAllRanges() {}, addRange() {}, toString: () => '' }),
    scrollTo: () => {},
    scrollBy: () => {},
    open: () => null,
    close: () => {},
    alert: () => {},
    confirm: () => false,
    prompt: () => null,
    crypto: globalThis.crypto,
    performance: globalThis.performance,
    structuredClone: globalThis.structuredClone,
    atob: (value) => Buffer.from(String(value), 'base64').toString('binary'),
    btoa: (value) => Buffer.from(String(value), 'binary').toString('base64'),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  sandbox.top = sandbox
  sandbox.parent = sandbox
  sandbox.frames = sandbox
  sandbox.__ModuleLoader__ = { load }
  sandbox.require = require
  browser.document.defaultView = sandbox
  return sandbox
}
