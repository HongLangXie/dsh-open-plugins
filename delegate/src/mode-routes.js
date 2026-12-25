/**
 * 会话头部那个开关的宿主端路由。
 *
 * 一条路由两个方法（同路径注册两次会撞车，所以按 `request.method` 分派）：
 *
 *   GET  /api/delegate.mode?sessionId=…   → { ok, sessionId, on, file }
 *   POST /api/delegate.mode               → { ok, sessionId, on }（body: { sessionId, on: boolean }）
 *
 * **为什么用 connection.fetch 而不是 typert 远程服务**：这个开关只有一个布尔值，
 * 走 typert 要在两边各写一份描述符与 codec（插件规范 客户端半边一节），对一个开关是纯开销；
 * 而 `connection` 是**软依赖**——没有它的宿主（CLI 等）里本插件必须照常做闸门与提示词，
 * 只是没有界面开关。所以这里用 `ctx.get('connection')` 探测，拿不到就安静跳过。
 */
import { LEVELS } from './settings.js'
import { isValidSessionId, normalizeLevel } from './session-mode.js'

/**
 * 路由路径（**宿主侧必须带前导 `/`**）。
 *
 * 这是踩过的坑：`ctx.connection.fetch.register()` 收的是**精确路径**，写成
 * `api/delegate.mode`（没有前导斜杠）时请求匹配不到路由，界面上点了毫无反应，
 * 只在页面 console 里留一个 404。本项目跑通的同类实现（restart-button）注册的是
 * `/api/restart-button.status`；服务端注册 `/api/…`、客户端 fetch `api/…`（相对 `<base href="./">`）。
 */
export const MODE_PATH = '/api/delegate.mode'

/** 客户端 fetch 用的相对路径（与 `client.js` 的 ROUTE 一致）。 */
export const MODE_CLIENT_PATH = 'api/delegate.mode'

/**
 * @param {object} ctx cordis 插件上下文
 * @param {object} modes `createSessionModes()` 的返回值
 * @param {{ logger?: object, log?: (message: string) => void }} [options] `log` 是插件自有文件日志（可缺）
 * @returns {(() => void) | undefined} 撤销注册（插件卸载时调用）；注册失败返回 undefined
 */
export function registerModeRoutes(ctx, modes, { logger, log: fileLog } = {}) {
  const log = logger ?? safeLogger(ctx)
  const note = (message) => {
    safeInfo(log, message)
    try {
      fileLog?.(message)
    } catch {
      // 文件日志失败不影响路由。
    }
  }
  const fetchService = connectionOf(ctx)?.fetch
  if (!fetchService || typeof fetchService.register !== 'function') {
    note('宿主没有 connection.fetch，界面开关不可用（提示词与闸门仍按开关文件生效）')
    return undefined
  }

  /** @type {Array<() => void>} */
  const disposers = []
  try {
    const dispose = fetchService.register({
      path: MODE_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => handleRequest(request, modes, log, note),
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    // 落一行证据：日志里能看到"路由真的挂上了"，而不是只能靠"点了有没有反应"去猜。
    note(`路由已注册 ${MODE_PATH}（GET/POST）`)
  } catch (error) {
    note(`注册开关路由失败（界面开关不可用）：${describe(error)}`)
    return undefined
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        // 宿主的路由 disposer 是 `() => Promise<void>`：同步 try 挡不住它的 reject，
        // 所以异步结果也要 catch（卸载阶段的失败无处安放，也不该影响宿主）。
        const result = dispose()
        if (result && typeof result.then === 'function') result.catch(() => {})
      } catch {
        // 同上。
      }
    }
  }
}

async function handleRequest(request, modes, log, note = () => {}) {
  const method = String(request?.method ?? 'GET').toUpperCase()
  try {
    if (method === 'GET') {
      const url = new URL(request.url)
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (!isValidSessionId(sessionId)) return json(400, { ok: false, error: 'invalid sessionId' })
      return json(200, { ok: true, sessionId, level: modes.level(sessionId), file: modes.file })
    }

    if (method === 'POST') {
      const body = await readJson(request)
      if (!body || typeof body !== 'object') return json(400, { ok: false, error: 'body must be a JSON object' })
      const { sessionId } = body
      if (!isValidSessionId(sessionId)) return json(400, { ok: false, error: 'invalid sessionId' })
      // 三档：`level` 为准；兼容 0.3.0 早期的 `on: boolean`（true = 加速）。
      if (body.level !== undefined && !LEVELS.includes(String(body.level))) {
        return json(400, { ok: false, error: `unknown level: ${String(body.level)}` })
      }
      const level = body.level !== undefined
        ? normalizeLevel(body.level)
        : (typeof body.on === 'boolean' ? (body.on ? 'speed' : 'off') : undefined)
      if (level === undefined) return json(400, { ok: false, error: '`level` must be one of off|speed|rush' })
      modes.setLevel(sessionId, level)
      note(`会话 ${sessionId} → ${level}`)
      return json(200, { ok: true, sessionId, level })
    }

    return json(405, { ok: false, error: `method not allowed: ${method}` })
  } catch (error) {
    return json(500, { ok: false, error: describe(error) })
  }
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

function safeWarn(log, message) {
  try {
    log?.warn?.(`delegate: ${message}`)
  } catch {
    // 日志失败不影响插件。
  }
}

function safeInfo(log, message) {
  try {
    log?.info?.(`delegate: ${message}`)
  } catch {
    // 同上。
  }
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}

/**
 * 取 `connection` 服务：**优先用声明式注入的 `ctx.connection` 属性**。
 *
 * 这是 2026-11-17 踩到的真坑：插件已声明 `inject: ['connection']`，但代码里用
 * `ctx.get('connection')` 去取——那一刻可能拿到 undefined（同一插件热重载两次，
 * 一次 60 秒都拿不到、一次立刻拿到），于是路由静默不注册、按钮点了没反应。
 * Cordis 的声明式注入就是把服务挂在 `ctx.<key>` 上，直接读属性才是"声明了就要用"。
 *
 * 兼容：没有声明 inject 的调用方（测试/嵌入）仍可用 `ctx.get` 兜底。
 */
function connectionOf(ctx) {
  try {
    const declared = ctx?.connection
    if (declared !== undefined && declared !== null) return declared
  } catch {
    // 访问未声明属性会抛：落到下面的软取。
  }
  try {
    if (typeof ctx?.get !== 'function') return undefined
    return ctx.get('connection')
  } catch {
    return undefined
  }
}

function safeLogger(ctx) {
  try {
    return ctx?.logger
  } catch {
    return undefined
  }
}
