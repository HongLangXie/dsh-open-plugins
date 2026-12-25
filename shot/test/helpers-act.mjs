/**
 * `act.test.mjs` 的假件：假 CDP / 假 spawn / 假 cleanup / 假 fs。
 *
 * **import 时零副作用**（不注册 test、不读盘、不起进程、不出网）：
 * `node --test` 会把 `test/` 下所有 `.mjs` 当测试文件执行，所以这里只导出函数与常量，
 * 文件名也不以 `.test.mjs` 结尾。
 *
 * 三条纪律与 `helpers-live.mjs` 一致：
 *  1. 假 CDP **真的维护一份页面状态**（url / title / text / 元素坐标 / readyState），
 *     所以"点了没点、输入了什么、滚到哪"是可断言的，不靠数调用次数猜；
 *  2. 起进程、连 CDP、收尾、写文件全部走注入点，测试里**不会**真的起浏览器；
 *  3. 子进程 pid 给一个不可能存在的号：`drive.mjs` 超时那块会走真 `taskkill`，
 *     拿真 pid 去杀等于在测试里误杀别人的进程（见 `fakeChild` 的注释）。
 */
import { runActions } from '../src/drive.mjs'
import { assertLossless } from './helpers-live.mjs'

export { assertLossless }

/** 一张"够像 PNG"的假图：`screenshot` 步骤只按字节数写盘，不解析像素。 */
export const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])

/**
 * 子进程假句柄。
 *
 * **pid 用一个不可能存在的号**：`drive.mjs` 超时那条路会调真的 `killTree(child)`，
 * Windows 上它执行 `taskkill /PID <pid> /T /F`；给一个真 pid 就等于在测试里随机杀进程。
 */
export function fakeChild(pid = 987654321) {
  return {
    pid,
    kill() {},
    once() {},
    removeListener() {},
  }
}

/** 假页面状态：元素表是 `selector -> 视口坐标 + 标签`。 */
export function makePage(overrides = {}) {
  return {
    url: 'http://127.0.0.1:9/act',
    title: 'act-page',
    text: 'hello world',
    readyState: 'complete',
    // `bodyChildren` 模拟"渲染出了内容"：`waitForReady` 的条件 3 看它。
    bodyChildren: 3,
    elements: {
      '#ok': { x: 10, y: 20, tag: 'button' },
      '#field': { x: 30, y: 40, tag: 'input' },
    },
    ...overrides,
  }
}

/** 把一个 JS 值包成 `Runtime.evaluate` 的 `returnByValue` 应答。 */
function asValue(value) {
  return { result: { value } }
}

function asJson(value) {
  return { result: { value: JSON.stringify(value) } }
}

/**
 * 认 `drive.mjs` 实际发的那几种求值（顺序不能换：rect 那条也含 `document`）。
 * 认不出的一律给空字符串 —— 与真页面"表达式没返回值"同形。
 *
 * 就绪探针（`READY_PROBE`）单独认：它把 href / readyState / body 子节点数
 * 一次性包成 JSON 回来，所以必须排在 `document.readyState` 那条**之前**。
 * `page.blankPolls` 用来复现真机现象：前 N 次探针仍停在 `about:blank`。
 *
 * **到达之前的读数是 `about:blank` 的形状**（地址 about:blank、正文空、标题空、body 无子节点）：
 * 真机上 `Target.createTarget({url})` 之后就是这样，`document.readyState` 还一出生就 `complete`。
 * 所以"动作打在空白页上"在这份假件里是**可断言**的（`expect text:hi` 会真的失败），
 * 不靠数调用次数猜——否则旧实现的静默失败在单测里根本不会红。
 */
function evaluateOf(page, expression, probe) {
  const blankPolls = Number(page.blankPolls) || 0
  // 探针自己会先 count += 1，所以这里用"已经探过几轮"判断页面到没到。
  const arrived = probe.count > blankPolls
  if (expression.includes("const href = String(location.href")) {
    probe.count += 1
    if (probe.count <= blankPolls) {
      // 真机形状：about:blank 一出生 readyState 就是 complete，body 里什么都没有。
      return asJson({ href: 'about:blank', state: 'complete', children: 0 })
    }
    const children = Number.isFinite(page.bodyChildren) ? page.bodyChildren : 3
    return asJson({ href: page.url, state: page.readyState, children })
  }
  if (expression.includes('document.readyState')) return asValue(page.readyState)
  // `theme` 动作走 `wait.mjs` 的 themeScript（三件套一起换）；真机返回 true。
  if (expression.includes('data-ds-theme-source')) return asValue(true)
  if (expression.includes('document.querySelector(sel)')) {
    const match = /const sel = ("(?:[^"\\]|\\.)*");/.exec(expression)
    const selector = match ? JSON.parse(match[1]) : ''
    const hit = Object.prototype.hasOwnProperty.call(page.elements, selector) ? page.elements[selector] : null
    if (!hit) return asJson({ ok: false, reason: `没找到元素：${selector}` })
    return asJson({ ok: true, x: hit.x, y: hit.y, tag: hit.tag ?? 'div', text: '', disabled: false })
  }
  if (expression.includes('document.body')) return asValue(arrived ? page.text : '')
  if (expression.includes('document.title')) return asValue(arrived ? page.title : '')
  if (expression.includes('location.href')) return asValue(arrived ? page.url : 'about:blank')
  return asValue('')
}

/**
 * 假 CDP 客户端：方法名与 `drive.mjs` 实际发的完全对应，多余方法一律回空对象。
 * @returns {{ cdp: object, commands: object[], evaluations: string[] }}
 */
export function makeCdp(page) {
  const commands = []
  const evaluations = []
  const probe = { count: 0 }
  const cdp = {
    closed: false,
    async send(method, params = {}, sessionId) {
      commands.push({ method, params, sessionId })
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: [{ type: 'browser', id: 4242 }] }
      if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-1' }
      if (method === 'Target.createTarget') return { targetId: 'TARGET-1' }
      if (method === 'Target.attachToTarget') return { sessionId: 'PAGE-SESSION' }
      if (method === 'Page.captureScreenshot') return { data: FAKE_PNG.toString('base64') }
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression ?? '')
        evaluations.push(expression)
        return evaluateOf(page, expression, probe)
      }
      return {}
    },
    async trySend(method, params = {}, sessionId) {
      try {
        await cdp.send(method, params, sessionId)
        return { ok: true, error: null }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    },
    close() {
      cdp.closed = true
    },
  }
  return { cdp, commands, evaluations }
}

/**
 * 假 `findBrowser(env)`：**不读注册表、不探路径、不碰盘**，只记下被问过几次、
 * 拿到的是哪个 env，返回一个固定结论。
 *
 * `drive.mjs` 的注入点是 `findBrowser`（`browser` / `browserPath` 都没给时才会走到它），
 * 所以"没装浏览器"这条路只能靠它验：`makeHarness` 默认给 `browserPath` 不会经过它。
 *
 * @param {{ path?: string | null, reason?: string, throws?: Error }} [options]
 * @returns {((env: object) => Promise<{ path: string | null, reason: string }>) & { calls: object[] }}
 */
export function fakeFindBrowser({ path = 'C:\\fake\\chrome.exe', reason = '', throws } = {}) {
  const calls = []
  const find = async (env) => {
    calls.push({ env })
    if (throws) throw throws
    if (path) return { path, reason: '' }
    return { path: null, reason: reason || '没找到可用的浏览器：请装 Edge 或 Chrome' }
  }
  find.calls = calls
  return find
}

/** 从命令流里挑某一类（`click` 的三段、`insertText`、`wheel`、按键…）。 */
export function pick(commands, method) {
  return commands.filter((entry) => entry.method === method)
}

/**
 * 假 CDP：**永远不应答**（每个 `send` 都挂住，只有被 reject 才落地）。
 *
 * 真件 `Cdp.send` 自己带 `requestTimeoutMs`，所以"卡住"在真机上表现为
 * `CDP <method> 超时（Nms）` 被 reject —— 这里用同样的形状：到点 reject，
 * 既不会让测试永久挂住，也复现了"浏览器卡死、CDP 没人应答"这一路。
 *
 * @param {{ stallMs?: number }} [options] 多久之后 reject（默认 1200ms）
 */
export function stallCdp({ stallMs = 1200 } = {}) {
  const calls = []
  return {
    calls,
    async send(method) {
      calls.push(method)
      await new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`CDP ${method} 超时（${stallMs}ms）`)), stallMs)
      })
    },
    async trySend(method) {
      try {
        await this.send(method)
        return { ok: true, error: null }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    },
    close() {},
  }
}

/**
 * 与 `makeHarness` 同样的假件，但**不给 `browserPath`**：于是 `runActions` 一定会走
 * `findBrowser` 那条路（验"找不到浏览器"/"findBrowser 选中后照常起进程"必须用它）。
 *
 * 其余注入点与 `makeHarness` 一致；`options` 覆盖默认，所以用例只写自己关心的那几项。
 */
export function makeBareRun(page = makePage()) {
  const { cdp } = makeCdp(page)
  const log = { spawns: [], cleanups: 0, wsUrls: [] }
  async function run(options = {}) {
    return runActions({
      actions: [{ type: 'wait', ms: 1 }],
      freePort: async () => 53111,
      waitForCdp: async (port) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }),
      spawn: (command) => {
        log.spawns.push(command)
        return fakeChild()
      },
      cdpFactory: async (wsUrl) => {
        log.wsUrls.push(wsUrl)
        return cdp
      },
      cleanup: async () => {
        log.cleanups += 1
        return { cleanupWarning: null }
      },
      fs: {
        mkdtempSync: () => 'D:\\fake\\profile',
        mkdirSync() {},
        writeFileSync() {},
      },
      ...options,
    })
  }
  return { run, log, cdp }
}

/**
 * 装好一整套假件并给出一个 `run(options)`：`options` 里的字段**覆盖**默认，
 * 所以每个用例只写自己关心的那几项（actions / sessionId / confirm / 注入的假件）。
 */
export function makeHarness(page = makePage()) {
  const { cdp, commands, evaluations } = makeCdp(page)
  const log = { spawns: [], cleanups: [], wsUrls: [], ports: [], writes: [], dirs: [] }

  async function run(options = {}) {
    const result = await runActions({
      browserPath: 'C:\\fake\\chrome.exe',
      actions: [{ type: 'wait', ms: 1 }],
      width: 800,
      height: 600,
      outDir: 'D:\\fake\\out',
      freePort: async () => {
        log.ports.push(53111)
        return 53111
      },
      waitForCdp: async (port) => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }),
      spawn: (command, args, spawnOptions) => {
        log.spawns.push({ command, args, spawnOptions })
        return fakeChild()
      },
      cdpFactory: async (wsUrl) => {
        log.wsUrls.push(wsUrl)
        return cdp
      },
      cleanup: async (input) => {
        log.cleanups.push(input)
        return { cleanupWarning: null }
      },
      fs: {
        mkdtempSync: (prefix) => {
          log.dirs.push(prefix)
          return 'D:\\fake\\profile'
        },
        mkdirSync: (dir) => log.dirs.push(dir),
        writeFileSync: (file, buffer) => log.writes.push({ file, bytes: Buffer.from(buffer).length }),
      },
      ...options,
    })
    return result
  }

  return { run, log, cdp, commands, evaluations }
}
