/**
 * shot/src/cdp.mjs —— CDP（Chrome DevTools Protocol）的最小客户端。
 *
 * 负责：从 `http://127.0.0.1:<port>/json/version` 取 JSON；挑一个真正空闲的端口；
 *       用一个 `WebSocket` 连上调试口，发方法、等结果、透传 `sessionId`、收事件。
 *
 * 边界：
 *   - 只用 Node 内置（`node:net` + 全局 `WebSocket` / `fetch`），零依赖；
 *   - 不启动浏览器、不读文件、不碰 DSH 宿主 —— 这些是 capture.mjs / browser.mjs 的事；
 *   - 只封装"发一条、等一条"，不做协议语义判断（哪个方法是什么意思由调用方决定）。
 *
 * 事件（无 `id` 的消息，如 `Target.attachedToTarget`）通过 `onEvent(handler)` 订阅，
 * capture.mjs 用它等"新页面已经建好、正等着调试器放行"的那一刻。
 */

import net from 'node:net'

/** 单条 CDP 方法的默认超时：太短会在慢机器上误杀，太长会让整条链卡死。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 20000

/** 把任意错误/值变成一句人话（CDP 的错误有时是对象，有时是字符串）。 */
function describe(value) {
  if (value == null) return '未知错误'
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message || String(value)
  if (typeof value === 'object') {
    const text = typeof value.message === 'string' ? value.message : ''
    const code = value.code == null ? '' : String(value.code)
    if (text) return code ? `${text}（code=${code}）` : text
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 取一个 URL 的 JSON。给 `/json/version`、`/json/list` 这类调试口路由用。
 *
 * @param {string} url 完整地址（http/https）
 * @param {number} timeoutMs 单次请求上限；到点就 abort，不会永远挂着
 * @returns {Promise<any>} 解析后的 JSON
 */
export async function getJson(url, timeoutMs = 5000) {
  if (typeof fetch !== 'function') throw new Error('这个 Node 没有全局 fetch（需要 Node 20+），取不了调试口信息')
  if (typeof url !== 'string' || !url) throw new Error('getJson 需要一个 URL')
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), budget)
  try {
    const response = await fetch(url, { signal: controller.signal, cache: 'no-store' })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`${url} 返回 HTTP ${response.status}：${String(text).slice(0, 200) || '（空响应）'}`)
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`${url} 返回的不是 JSON：${String(text).slice(0, 160) || '（空响应）'}`)
    }
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
      throw new Error(`请求 ${url} 超时（${budget}ms）`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 真 bind 一个 0 端口、拿到系统给的号，再关掉。
 *
 * 为什么不用随机数：随机数可能撞上别人已经占的端口，而这里要的是"此刻空闲"。
 * 拿到号到浏览器去 listen 之间仍有极小的竞争窗口，由 waitForCdp 的超时兜住。
 *
 * @returns {Promise<number>} 一个当前空闲的 127.0.0.1 端口
 */
export async function freePort() {
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const value = address && typeof address === 'object' ? Number(address.port) : 0
      server.close(() => {
        if (Number.isInteger(value) && value > 0) resolve(value)
        else reject(new Error('系统没给出空闲端口（server.address() 不是预期的对象）'))
      })
    })
  })
  return port
}

/**
 * 一条 CDP 连接。
 *
 * 用法：
 *   const cdp = await Cdp.connect(version.webSocketDebuggerUrl)
 *   const { targetId } = await cdp.send('Target.createTarget', { url })
 *   await cdp.send('Page.enable', {}, sessionId)   // 第三个参数 = flat 会话 id
 *   cdp.close()
 */
export class Cdp {
  /**
   * @param {WebSocket} socket 已经 open 的 socket
   * @param {{ timeoutMs?: number }} [options]
   */
  constructor(socket, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    this._socket = socket
    this._timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS
    this._nextId = 0
    this._pending = new Map()
    this._listeners = new Set()
    this.closed = false

    socket.addEventListener('message', (event) => this._onMessage(event))
    socket.addEventListener('close', () => {
      if (this.closed) return
      this.closed = true
      this._failAll(new Error('CDP 连接已关闭'))
    })
    socket.addEventListener('error', () => {
      if (this.closed) return
      this.closed = true
      this._failAll(new Error('CDP 连接出错（WebSocket error）'))
    })
  }

  /**
   * 连一个 CDP 的 WebSocket 地址。
   *
   * 握手有独立的超时：端口通但不给 WebSocket 的时候（浏览器正在起、或连错口），
   * 这里必须失败，而不是让调用方永远等下去。
   *
   * @param {string} wsUrl 例如 `ws://127.0.0.1:12345/devtools/browser/<id>`
   * @param {{ timeoutMs?: number, requestTimeoutMs?: number }} [options]
   * @returns {Promise<Cdp>}
   */
  static async connect(wsUrl, { timeoutMs = 15000, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    if (typeof WebSocket !== 'function') {
      throw new Error('这个 Node 没有全局 WebSocket（需要 Node 22+），CDP 这条路走不了')
    }
    if (typeof wsUrl !== 'string' || !wsUrl) throw new Error('Cdp.connect 需要一个 WebSocket 地址')
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000
    const socket = new WebSocket(wsUrl)

    await new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const finish = (error) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (error) {
          try {
            socket.close()
          } catch {
            /* 关不掉也继续报错 */
          }
          reject(error)
          return
        }
        resolve()
      }
      timer = setTimeout(() => finish(new Error(`连 CDP 超时（${budget}ms）：${wsUrl}`)), budget)
      socket.addEventListener('open', () => finish(null), { once: true })
      socket.addEventListener('error', (event) => finish(new Error(`连 CDP 失败：${describe(event?.message)}（${wsUrl}）`)), { once: true })
      socket.addEventListener('close', () => finish(new Error('CDP 还没连上就被关掉了（浏览器可能已经退出）')), { once: true })
    })

    // 握手之后要重新挂 message/close 处理；上面那批 once 监听已经消耗掉。
    return new Cdp(socket, { timeoutMs: requestTimeoutMs })
  }

  /**
   * 订阅 CDP 事件（带 `id` 的应答不会走到这里）。
   * @param {(message: any) => void} handler
   * @returns {() => void} 取消订阅
   */
  onEvent(handler) {
    if (typeof handler !== 'function') return () => {}
    this._listeners.add(handler)
    return () => this._listeners.delete(handler)
  }

  /**
   * 发一条 CDP 方法并等它的结果。
   *
   * @param {string} method 例如 `Page.captureScreenshot`
   * @param {object} [params]
   * @param {string} [sessionId] flat 会话 id；不给就是浏览器级
   * @returns {Promise<any>} `message.result`（没有 result 时给空对象，不会是 undefined）
   */
  send(method, params = {}, sessionId) {
    if (typeof method !== 'string' || !method) {
      return Promise.reject(new Error('Cdp.send 需要一个方法名'))
    }
    if (this.closed) return Promise.reject(new Error(`CDP 已关闭，发不出 ${method}`))
    const id = (this._nextId += 1)
    const payload = { id, method, params: params && typeof params === 'object' ? params : {} }
    if (typeof sessionId === 'string' && sessionId) payload.sessionId = sessionId

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${this._timeoutMs}ms）`))
      }, this._timeoutMs)
      this._pending.set(id, { resolve, reject, timer, method })
      try {
        this._socket.send(JSON.stringify(payload))
      } catch (error) {
        clearTimeout(timer)
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 发送失败：${describe(error)}`))
      }
    })
  }

  /**
   * 发一条方法，但不关心结果（例如收尾时的 `Target.closeTarget`）。
   * 失败只返回错误，不抛。
   * @returns {Promise<{ ok: boolean, error: string | null }>}
   */
  async trySend(method, params = {}, sessionId) {
    try {
      await this.send(method, params, sessionId)
      return { ok: true, error: null }
    } catch (error) {
      return { ok: false, error: describe(error) }
    }
  }

  /** 关连接：先把所有等着的调用打回，再关 socket。重复调用安全。 */
  close() {
    if (this.closed) return
    this.closed = true
    this._failAll(new Error('CDP 连接已关闭'))
    try {
      this._socket.close()
    } catch {
      /* 已经断了就算了 */
    }
  }

  _failAll(error) {
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this._pending.clear()
  }

  _onMessage(event) {
    let message
    try {
      message = JSON.parse(String(event && event.data))
    } catch {
      return // 坏消息不致命：协议里也可能来非 JSON 的调试串
    }
    if (!message || typeof message !== 'object') return

    if (typeof message.id === 'number' && this._pending.has(message.id)) {
      const entry = this._pending.get(message.id)
      this._pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) {
        entry.reject(new Error(`CDP ${entry.method} 报错：${describe(message.error)}`))
      } else {
        entry.resolve(message.result && typeof message.result === 'object' ? message.result : {})
      }
      return
    }

    if (typeof message.method !== 'string') return
    for (const listener of this._listeners) {
      try {
        listener(message)
      } catch {
        /* 订阅者自己的异常不该拖垮整条连接 */
      }
    }
  }
}

/** 小工具：给调用方与单测用的等待。 */
export { delay }
