/**
 * 输入栏开关的宿主端路由。
 *
 *   GET  /api/web-toggle?sessionId=…  → { ok, sessionId, on }
 *   POST /api/web-toggle              → { ok, sessionId, on }（body: { sessionId, on: boolean }）
 *
 * **为什么用 `connection.fetch` 而不是 typert 远程服务**：这里只有一个布尔值，
 * 走 typert 要在宿主与客户端各写一份描述符与 codec，对一个开关是纯开销；
 * `connection` 是**软依赖**——没有它的宿主（CLI 等）里本插件照样按账本装限制，
 * 只是没有界面开关（见 delegate 的同类实现）。
 */

import { applyRestriction } from './restrict.js'

/** 路由路径：宿主侧**必须带前导 `/`**（写成 `api/...` 会匹配不到，界面点了没反应）。 */
export const TOGGLE_ROUTE = '/api/web-toggle'

/** 客户端 fetch 用的相对路径（与 client.js 里的一致）。 */
export const TOGGLE_CLIENT_ROUTE = 'api/web-toggle'

/**
 * 注册路由。
 *
 * @param {object} ctx 宿主插件上下文。
 * @param {{ store: object, installed: Map<string, () => void>, agents: object | undefined, log?: (message: string) => void }} deps
 * @returns {(() => void) | undefined} 撤销函数；注册失败返回 undefined。
 */
export function registerToggleRoutes(ctx, deps) {
  const { store, installed, agents, log, onRegistered } = deps
  const fetchService = connectionOf(ctx)?.fetch
  if (!fetchService || typeof fetchService.register !== 'function') {
    log?.('宿主没有 connection.fetch，界面开关不可用（限制仍按账本生效）')
    onRegistered?.(false)
    return undefined
  }
  try {
    const dispose = fetchService.register({
      path: TOGGLE_ROUTE,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => handle(request, { store, installed, agents, log }),
    })
    log?.(`路由已注册 ${TOGGLE_ROUTE}（GET/POST）`)
    onRegistered?.(true)
    return () => {
      onRegistered?.(false)
      if (typeof dispose === 'function') dispose()
    }
  } catch (error) {
    log?.(`注册开关路由失败（界面开关不可用）：${describe(error)}`)
    onRegistered?.(false)
    return undefined
  }
}

async function handle(request, { store, installed, agents, log }) {
  const method = String(request?.method ?? 'GET').toUpperCase()
  try {
    if (method === 'GET') {
      const url = new URL(request.url)
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (!isSessionId(sessionId)) return json(400, { ok: false, error: 'invalid sessionId' })
      return json(200, { ok: true, sessionId, on: store.enabled(sessionId) })
    }

    if (method === 'POST') {
      const body = await readJson(request)
      if (!body || typeof body !== 'object') return json(400, { ok: false, error: 'body must be a JSON object' })
      const { sessionId } = body
      if (!isSessionId(sessionId)) return json(400, { ok: false, error: 'invalid sessionId' })
      if (typeof body.on !== 'boolean') return json(400, { ok: false, error: '`on` must be a boolean' })

      store.set(sessionId, body.on)
      // 立刻生效：活着就对齐那一个 agent（不重启、不重载）。
      const agent = agents?.get?.(sessionId)
      if (agent !== undefined) {
        const result = applyRestriction(agent, body.on, { installed, log })
        log?.(`会话 ${sessionId} → 联网${body.on ? '开' : '关'}（${result}）`)
      } else {
        log?.(`会话 ${sessionId} → 联网${body.on ? '开' : '关'}（暂无活 agent，下次创建时生效）`)
      }
      return json(200, { ok: true, sessionId, on: store.enabled(sessionId) })
    }

    return json(405, { ok: false, error: `method not allowed: ${method}` })
  } catch (error) {
    return json(500, { ok: false, error: describe(error) })
  }
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function isSessionId(value) {
  return typeof value === 'string' && value !== '' && value.length <= 200
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}

/**
 * 取 `connection`：优先读声明式注入的 `ctx.connection`，拿不到再退回 `ctx.get`。
 * （delegate 真机踩过：声明了 inject 却只用 ctx.get，热重载时可能拿到 undefined，路由静默不注册。）
 */
function connectionOf(ctx) {
  try {
    const declared = ctx?.connection
    if (declared !== undefined && declared !== null) return declared
  } catch {
    // 未声明属性会抛，落到下面的软取。
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    return undefined
  }
}
