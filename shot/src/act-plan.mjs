/**
 * shot/src/act-plan.mjs —— `shot_act` 的**纯逻辑层**：地址闸门、动作归一、安全闸门。
 *
 * 这里**不碰浏览器、不碰文件、不取时间**，所以单测可以直接 import 对拍
 * （`planActions` / `gateOf` / `resolveTarget` / `normalizeActions` 全部是纯函数）。
 *
 * 三件事：
 *   1. `resolveTarget`：这次要开哪个地址（`sessionId` → DSH GUI，否则 `url` 或 `about:blank`），
 *      **`file://` 一律拒**（防读本地文件）；
 *   2. `normalizeActions`：把调用方给的动作收成内部形状，明显非法的整批拒；
 *   3. `gateOf` / `planActions`：给 DSH 界面发消息的步骤必须显式 `confirm:true`，
 *      否则**只拦那一步**（其余步骤照跑）。
 */

/** 一次调用最多几条动作 / 单条 wait 的上限。 */
export const MAX_ACTIONS = 40
export const MAX_WAIT_MS = 10000

/** 允许的地址协议：只开网页，不读本地文件。 */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'data:', 'about:'])

/** 允许出现的 `about:` 地址（`about:blank` 是"不给 url"时的默认页）。 */
const SAFE_ABOUT = new Set(['about:blank'])

/** 页面上的动作类型（schema 也按这份来；多一个就在这里加）。 */
export const ACTION_TYPES = Object.freeze(['click', 'type', 'press', 'scroll', 'wait', 'expect', 'screenshot', 'theme'])

/** 键名 → 一份可以交给 `Input.dispatchKeyEvent` 的描述。 */
export const KEYS = Object.freeze({
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
})

/** 字符串参数：trim 后为空就当没给。 */
export function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** 把键名归一成 `Input.dispatchKeyEvent` 的参数；不认识的单字符键按它的码点推。 */
export function keyOf(name) {
  const raw = textOf(name)
  if (!raw) return null
  const hit = KEYS[raw]
  if (hit) return hit
  if ([...raw].length === 1) {
    const char = raw
    const upper = char.toUpperCase()
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char }
  }
  return null
}

/**
 * 整批闸门（`file://`、`actions` 为空 / 超 40、地址非法）用这个抛：
 * 结果里 `steps: []`，原因写进 `blocked`（`{ index: 0, type: 'call', reason }`），
 * 与"只拦一步"的 `blocked` 形状一致，调用方不用分两套读。
 */
export function guardError(reason, type = 'call') {
  const error = new Error(reason)
  error.blockedEntry = { index: 0, type, reason }
  return error
}

/** 单个地址的协议检查（`file:` 一律拒，其它不认识的协议也拒）。 */
function checkScheme(value, label) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, reason: `${label} 不是合法地址：${value}` }
  }
  if (parsed.protocol === 'file:') {
    return { ok: false, reason: `${label} 是 file:// —— 本工具拒绝读本地文件（只允许 http / https / data / about:blank）` }
  }
  if (!SAFE_SCHEMES.has(parsed.protocol)) {
    return { ok: false, reason: `${label} 的协议是 ${parsed.protocol}，本工具只允许 http / https / data / about:blank` }
  }
  if (parsed.protocol === 'about:' && !SAFE_ABOUT.has(value)) {
    return { ok: false, reason: `${label} 是 ${value}：本工具只允许 about:blank 这一个 about 地址` }
  }
  return { ok: true, reason: null }
}

/**
 * 解析这次要开哪个地址，并把 `file://` 挡在门外（防读本地文件）。
 *
 * 给了 `sessionId` 就用 DSH GUI 的 origin（**后台**操作自己界面那条路），`url` 被忽略；
 * 否则用 `url`，不给就是 `about:blank`。
 *
 * @returns {{ ok: true, url: string, dshGui: boolean } | { ok: false, reason: string }}
 */
export function resolveTarget({ url, origin, sessionId } = {}) {
  const sid = textOf(sessionId)
  if (sid) {
    const gui = textOf(origin)
    if (!gui) {
      return { ok: false, reason: '给了 sessionId 但拿不到 DSH GUI 的地址（origin 为空）：请让宿主补上 connection.authenticatedUrl()' }
    }
    const verdict = checkScheme(gui, 'DSH GUI 地址')
    if (!verdict.ok) return verdict
    return { ok: true, url: gui, dshGui: true }
  }
  const raw = textOf(url) ?? 'about:blank'
  const verdict = checkScheme(raw, 'url')
  if (!verdict.ok) return verdict
  return { ok: true, url: raw, dshGui: false }
}

/**
 * 把调用方给的 actions 归一成内部形状，并**在起浏览器之前**把明显非法的整批拒掉。
 *
 * @returns {{ ok: true, actions: object[] } | { ok: false, reason: string }}
 */
export function normalizeActions(actions) {
  if (!Array.isArray(actions)) return { ok: false, reason: 'actions 必须是数组（1–40 个动作）' }
  if (actions.length === 0) return { ok: false, reason: 'actions 不能为空（至少 1 个动作）' }
  if (actions.length > MAX_ACTIONS) return { ok: false, reason: `actions 最多 ${MAX_ACTIONS} 个，收到 ${actions.length} 个` }
  const out = []
  for (let index = 0; index < actions.length; index += 1) {
    const raw = actions[index]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: `第 ${index + 1} 个动作不是对象` }
    }
    const type = textOf(raw.type)
    if (!type) return { ok: false, reason: `第 ${index + 1} 个动作没有 type` }
    if (!ACTION_TYPES.includes(type)) {
      return { ok: false, reason: `第 ${index + 1} 个动作的 type=${type} 不认识（可用：${ACTION_TYPES.join(' / ')}）` }
    }
    out.push({ ...raw, type })
  }
  return { ok: true, actions: out }
}

/**
 * 安全闸门：**给 DSH GUI 发消息**这件事必须显式确认。
 *
 * 只在页面是 DSH 自己的界面（`dshGui:true`，即调用方给了 `sessionId`）时生效：
 * `type` 带 `submit:true`、或 `press` 的键是 Enter，都要 `confirm:true`，否则**只拦那一步**。
 * 原因很实在：默认不按 Enter 就发不出消息；但真有人传了 submit，那条消息会发进**你的会话**。
 *
 * @returns {{ index: number, type: string, reason: string } | null} `index` 是动作的下标（0 起）
 */
export function gateOf(action, index, { confirm = false, dshGui = false } = {}) {
  if (!dshGui || confirm === true) return null
  if (action?.type === 'type' && action.submit === true) {
    return { index, type: 'type', reason: '会给 DSH 会话发消息，需显式 confirm:true' }
  }
  if (action?.type === 'press' && keyOf(action.key)?.keyCode === 13) {
    return { index, type: 'press', reason: '会给 DSH 会话发消息，需显式 confirm:true' }
  }
  return null
}

/**
 * 纯函数：把一串动作变成"执行计划"——归一 + 标出哪些步会被闸门挡下。
 * **不碰浏览器、不碰文件**，单测可以直接对拍。
 *
 * @param {object[]} actions
 * @param {{ confirm?: boolean, dshGui?: boolean }} [options] `dshGui` = 调用方给了 sessionId
 * @returns {{ ok: true, actions: object[], blocked: object[] } | { ok: false, reason: string }}
 */
export function planActions(actions, options = {}) {
  const normalized = normalizeActions(actions)
  if (!normalized.ok) return normalized
  const blocked = []
  normalized.actions.forEach((action, offset) => {
    const gate = gateOf(action, offset, options)
    if (gate) blocked.push(gate)
  })
  return { ok: true, actions: normalized.actions, blocked }
}

/** 这一步会不会改变页面状态（只用于说明"我动过什么"；不用于拦截）。 */
export function mutating(type) {
  return type === 'click' || type === 'type' || type === 'press' || type === 'scroll'
}
