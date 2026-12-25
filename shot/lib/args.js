/**
 * shot 的**纯逻辑层**：参数归一、默认值、路径推导、结果归一、摘要措辞、无损 JSON。
 *
 * 为什么单独一个文件：`index.js` 只留"取宿主服务 → 调引擎 → 说人话"的编排，
 * 这些都**不碰宿主、不起进程**，单测可以直接 import，不用造假 ctx，也不怕 `src/` 还没落地。
 *
 * 注意：`lib/` 不是引擎目录（引擎在 `src/`，由另一半实现）。这里**不许** import `src/` 的任何东西。
 */
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_WIDTH = 1440
export const DEFAULT_HEIGHT = 1000
export const DEFAULT_WAIT_MS = 20000

/** 引擎接受的方案名；`both` 是"日夜各一"的简写（先日间后夜间，与摘要顺序一致）。 */
const THEME_SCHEMES = { both: ['light', 'dark'], light: ['light'], dark: ['dark'] }

const SHOT_FILE = /\.(png|jpe?g|webp)$/i

/** theme → 引擎的 `schemes`。未知值按 both 处理（参数 schema 的 enum 已经挡过一层）。 */
export function themeToSchemes(theme) {
  return [...(THEME_SCHEMES[theme] ?? THEME_SCHEMES.both)]
}

/** 把 theme 归一成枚举里的值；不认得的（含 undefined）走 fallback。 */
export function normalizeTheme(theme, fallback = 'both') {
  return theme === 'both' || theme === 'light' || theme === 'dark' ? theme : fallback
}

/**
 * 数字参数：没给就用默认值；给了但不是有限数字、或越界，**抛中文错**。
 * 调用方把异常转成 `{ok:false, summary}`，所以这里要写清"哪个参数、收到什么"。
 */
export function numberArg(value, fallback, { name: label, min, max }) {
  if (value === undefined || value === null) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) throw new Error(`${label} 要是数字，收到的是 ${JSON.stringify(value)}`)
  const rounded = Math.round(number)
  if (rounded < min || rounded > max) throw new Error(`${label} 要在 ${min}~${max} 之间，收到的是 ${number}`)
  return rounded
}

/** 布尔参数：只认 true/false 与它们的字符串形态，其余用默认值（不猜 "yes" 这类真值）。 */
export function booleanArg(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/** 字符串参数：trim 后为空就当没给；超长截断。 */
export function stringArg(value, { max = 4096 } = {}) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  return text.length > max ? text.slice(0, max) : text
}

/** `<DSH_HOME>`：宿主在插件进程里不一定注入它，所以缺了就按 DSH 的默认位置推。 */
export function dshHomeOf(env = process.env) {
  return stringArg(env?.DSH_HOME) ?? path.join(os.homedir(), '.dsh')
}

/** 图片目录：显式 outDir 优先；否则按**发起会话**分目录 `<DSH_HOME>/shots/<会话 id>/`，让原图能随会话一起删。 */
export function resolveOutDir(outDir, env = process.env, sessionId = null) {
  const explicit = stringArg(outDir)
  if (explicit) return explicit
  const base = path.join(dshHomeOf(env), 'shots')
  const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9_-]/g, '')
  return safe ? path.join(base, safe) : base
}

/** 文件名前缀：会话 id 只留安全字符，避免路径分隔符混进来。 */
export function shotPrefix(sessionId) {
  const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9_-]/g, '')
  return safe ? `shot-${safe.slice(0, 16)}` : 'shot'
}

/**
 * 从引擎给的 `state` 里**尽量**读出"几轮对话"。
 * 引擎读的状态里这个字段叫 `turns`（`[data-chat-turn]` 的个数），契约文档里没写，
 * 所以多认几个近义字段；都读不到就返回 null，摘要里不提轮数——**不编一个数字出来**。
 */
export function countRounds(state) {
  if (!state || typeof state !== 'object') return null
  for (const key of ['turns', 'rounds', 'roundCount', 'turnCount', 'messageCount', 'messageTotal']) {
    const value = state[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value)
  }
  for (const key of ['messages', 'items']) {
    if (Array.isArray(state[key])) return state[key].length
  }
  return null
}

/**
 * 无损 JSON 化：`undefined` / 函数 / 符号 / `NaN` / 循环引用一律变成可用值。
 * 宿主校验"无损 JSON"，对象里留一个 `undefined` 就会让**整次工具调用失败**
 * （`value is not lossless JSON`，插件规范第六节）。所有工具返回值都过这一道。
 */
export function lossless(value) {
  return sanitize(value, new WeakSet(), 0)
}

function sanitize(value, seen, depth) {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return String(value)
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  if (typeof value !== 'object' || depth > 12) return null
  if (seen.has(value)) return null // 循环引用：宁可丢一层，也不让整次调用炸掉
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => sanitize(item, seen, depth + 1))
  const out = {}
  for (const [key, inner] of Object.entries(value)) out[key] = sanitize(inner, seen, depth + 1)
  return out
}

/** 错误对象 → 一行人话（摘要里要能直接看）。 */
export function messageOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

function schemeLabel(theme) {
  if (theme === 'dark') return '夜间'
  if (theme === 'light') return '日间'
  return '日夜各一'
}

/**
 * 一张图拍的是哪种主题。引擎的 `captureOne` 结果里**没有** `scheme` 字段
 * （它逐张拍，由 `captureSession` 在外层知道当前是哪一种），所以按两条线索推：
 * 1. 文件名里带 `-light-` / `-dark-`（`captureSession` 起的名字就是 `<prefix>-<scheme>-<时间戳>.png`）；
 * 2. 否则按请求顺序回落到第 index 种方案。
 * 两个都拿不到就是 null —— 摘要里写"未知方案"，不猜。
 */
export function shotScheme(shot, index = 0, schemes = []) {
  if (typeof shot?.scheme === 'string' && shot.scheme.trim()) return shot.scheme.trim()
  const match = /-(light|dark)(?=[-.]|$)/i.exec(typeof shot?.file === 'string' ? shot.file : '')
  if (match) return match[1].toLowerCase()
  const fallback = Array.isArray(schemes) ? schemes[index] : undefined
  return typeof fallback === 'string' ? fallback : null
}

/**
 * 引擎的一张结果 → 固定形状（多一个字段就多一处可能出现的 undefined）。
 * `reason` 是引擎自己的话："图出来了但这张不算就绪"（`ready:false` 时非空），
 * 与 `error`（整次失败）分开——不能把"没等稳"说成"失败"。
 */
export function normalizeShot(shot, { index = 0, schemes = [] } = {}) {
  return {
    scheme: shotScheme(shot, index, schemes),
    file: typeof shot?.file === 'string' ? shot.file : null,
    bytes: Number.isFinite(shot?.bytes) ? Math.round(shot.bytes) : null,
    width: Number.isFinite(shot?.width) ? Math.round(shot.width) : null,
    height: Number.isFinite(shot?.height) ? Math.round(shot.height) : null,
    ready: shot?.ready === true,
    elapsedMs: Number.isFinite(shot?.elapsedMs) ? Math.round(shot.elapsedMs) : null,
    rounds: countRounds(shot?.state),
    reason: typeof shot?.reason === 'string' && shot.reason.trim() ? shot.reason.trim() : null,
    state: shot?.state ?? null,
  }
}

/**
 * `shot_live` 的一张结果 → 固定形状（与 `index.js` 的 `LIVE_SHOT_ITEM` 一一对应）。
 * 实拍没有"就绪"这回事：真渲染器拍到什么就是什么，所以这里**没有** `ready`。
 */
export function normalizeLiveShot(shot) {
  return {
    scheme: typeof shot?.scheme === 'string' && shot.scheme ? shot.scheme : null,
    file: typeof shot?.file === 'string' ? shot.file : null,
    bytes: Number.isFinite(shot?.bytes) ? Math.round(shot.bytes) : null,
    width: Number.isFinite(shot?.width) ? Math.round(shot.width) : null,
    height: Number.isFinite(shot?.height) ? Math.round(shot.height) : null,
    sessionId: typeof shot?.sessionId === 'string' && shot.sessionId ? shot.sessionId : null,
    themeChanged: shot?.themeChanged === true,
  }
}

/**
 * `shot_live` 的摘要兜底：只有"注入了 `captureLive`、却没注入 `describeLive`"时才会走到
 * （真引擎自带措辞，见 `src/live.mjs` 的 `describeLive`）。宁可少说，也不编。
 */
export function describeLiveFallback(value) {
  const facts = value?.summaryFacts ?? {}
  const shots = Array.isArray(value?.shots) ? value.shots : []
  const failures = Array.isArray(value?.failures) ? value.failures : []
  const parts = [shots.length
    ? `拍到 ${shots.length} 张：${shots.map((shot) => shot.file ?? '(没给路径)').join('、')}`
    : '没有拍到图']
  if (facts.reason) parts.push(String(facts.reason))
  if (facts.nextStep) parts.push(String(facts.nextStep))
  if (failures.length) {
    parts.push(`失败 ${failures.length} 张：${failures
      .map((failure) => `${failure.scheme ?? '未知方案'}（${failure.error ?? '没有原因'}）`)
      .join('；')}`)
  }
  return parts.join('；')
}

/** 引擎的一条失败 → 固定形状。 */
export function normalizeFailure(failure) {
  const text = typeof failure?.error === 'string' ? failure.error.trim() : ''
  return {
    scheme: typeof failure?.scheme === 'string' ? failure.scheme : null,
    error: text || (failure?.error ? String(failure.error) : '引擎没有给出原因'),
  }
}

/**
 * 摘要：**一眼看出结果**——拍到几张、文件在哪、日夜哪种、几轮对话、用了多久；
 * 有失败就逐张点名说原因，不糊成一句"可能失败"。图出来了但没等稳的也要单独说一句，
 * 否则看着像拍成了。
 */
export function describeShots({ theme, shots, failures, elapsedMs }) {
  const parts = []
  const seconds = (Math.max(0, Number(elapsedMs) || 0) / 1000).toFixed(1)
  if (shots.length) {
    const files = shots.map((shot) => shot.file ?? '(引擎没给路径)').join('、')
    const rounds = shots.map((shot) => shot.rounds).filter((value) => Number.isFinite(value))
    const roundText = rounds.length ? `，含 ${Math.max(...rounds)} 轮对话` : ''
    parts.push(`拍好 ${shots.length} 张：${files}（${schemeLabel(theme)}${roundText}，用时 ${seconds} 秒）`)
    const unready = shots.filter((shot) => shot.ready !== true)
    if (unready.length) {
      const detail = unready
        .map((shot) => `${shot.scheme ?? '未知方案'}${shot.reason ? `：${shot.reason}` : ''}`)
        .join('；')
      parts.push(`其中 ${unready.length} 张没等到就绪（图已落盘，可能不完整）：${detail}`)
    }
  } else {
    parts.push(`一张都没拍成（${schemeLabel(theme)}，用时 ${seconds} 秒）`)
  }
  if (failures.length) {
    const detail = failures
      .map((failure) => `${failure.scheme ?? '未知方案'}（${failure.error ?? '没有原因'}）`)
      .join('；')
    parts.push(`失败 ${failures.length} 张：${detail}`)
  }
  return parts.join('；')
}

/**
 * `shot_act` 的一步 → **固定五字段** `{ index, type, ok, ms, detail }`。
 * 多一个字段就是形状漂移（测试按这五个钉死），所以这里只抄这五个。
 */
export function normalizeActStep(step, offset = 0) {
  const index = Number.isFinite(step?.index) ? Math.round(step.index) : offset + 1
  return {
    index,
    type: typeof step?.type === 'string' && step.type ? step.type : 'unknown',
    ok: step?.ok === true,
    ms: Number.isFinite(step?.ms) ? Math.max(0, Math.round(step.ms)) : 0,
    detail: typeof step?.detail === 'string' ? step.detail : (step?.detail == null ? '' : String(step.detail)),
  }
}

/** `shot_act` 被闸门挡下的一步 → `{ index, type, reason }`（`index` 是 action 的下标，0 起）。 */
export function normalizeActBlocked(item) {
  return {
    index: Number.isFinite(item?.index) ? Math.round(item.index) : 0,
    type: typeof item?.type === 'string' && item.type ? item.type : 'unknown',
    reason: typeof item?.reason === 'string' && item.reason.trim()
      ? item.reason.trim()
      : (item?.reason == null ? '被安全闸门挡下（没有给出原因）' : String(item.reason)),
  }
}

/** `shot_act` 的摘要兜底（引擎没给 summary 时才走到）。 */
export function describeAct({ steps = [], blocked = [], files = [], url = null } = {}) {
  const done = steps.filter((step) => step.ok === true).length
  const parts = [`${done}/${steps.length} 步成功`]
  if (url) parts.push(`页面：${url}`)
  const failed = steps.filter((step) => step.ok !== true)
  if (failed.length) {
    parts.push(`失败 ${failed.length} 步：${failed.map((step) => `第 ${step.index} 步 ${step.type}（${step.detail || '没有原因'}）`).join('；')}`)
  }
  if (blocked.length) parts.push(`被闸门挡下 ${blocked.length} 步：${blocked.map((item) => `${item.type}（${item.reason}）`).join('；')}`)
  if (files.length) parts.push(`截图 ${files.length} 张：${files.join('、')}`)
  return parts.join('；')
}

/**
 * 排队等超时的措辞（三个截图工具共用；测试按这句钉）。
 * "没有动你的界面"是**承诺**：超时的任务根本没开始执行。
 */
export function queueTimeoutSummary(pending = 0) {
  return `前面还有 ${pending} 个截图任务在排队，本次等超时了（没有动你的界面）`
}

/**
 * 取 GUI 地址：`base` 是 `webServer.getOrigin()`，`origin` 是带本进程令牌的
 * GUI 地址（headless 浏览器直接能用）。
 *
 * 两条来源，按宿主版本自动选：
 *   1. 旧宿主：`connection.authenticatedUrl(base)` 直接返回带 `?token=` 的地址；
 *   2. 新宿主（0.2.0 起）：`connection` 不再有 `authenticatedUrl`，带令牌的入口由
 *      `host-authentication-token` 插件在 `webserver/entry-url` 事件里贡献。
 *      这里主动发一次该事件收集入口，取 `open: true`（或 label 为 `dsh web`）的那条。
 *
 * 每一步都可能缺失或抛错，所以逐个点名，**别用一句"拿不到地址"盖过去**。
 *
 * ⚠ **这里不碰 cookie，也不许因为拿不到 cookie 就失败**（2026-11-25 真机结论）：
 * 带 token 的 URL 只对 `GET /` 那一次有效——宿主回 303 → `./` 并下发 HttpOnly cookie，
 * 浏览器跟完这个 303 就把 cookie 收进自己的 context，之后 `/api` 与 websocket 全都带得上。
 * 宿主进程里取不到那份 cookie，所以绝不传 `cookies`、也不做"取不到就放弃"的判断。
 */
export function resolveGui(ctx) {
  const get = (key) => (typeof ctx?.get === 'function' ? ctx.get(key) : undefined)
  const failure = (reason) => ({ ok: false, base: null, origin: null, reason })

  let connection
  let webServer
  try {
    connection = get('connection')
    webServer = get('webServer')
  } catch (error) {
    return failure(`取宿主服务失败：${messageOf(error)}`)
  }
  if (!connection) return failure('宿主没有 connection 服务（拿不到带本进程令牌的 GUI 地址）')
  if (!webServer) {
    if (typeof connection.authenticatedUrl !== 'function') {
      return failure('connection 服务没有 authenticatedUrl 方法，且宿主没有 webServer 服务（拿不到 GUI 的协议+主机+端口）')
    }
    return failure('宿主没有 webServer 服务（拿不到 GUI 的协议+主机+端口）')
  }
  if (typeof webServer.getOrigin !== 'function') {
    return failure('webServer 服务没有 getOrigin 方法（宿主版本不匹配？）')
  }

  let base
  try {
    base = webServer.getOrigin()
  } catch (error) {
    return failure(`webServer.getOrigin() 抛错（监听起来了吗？）：${messageOf(error)}`)
  }
  if (typeof base !== 'string' || !base.trim()) return failure('webServer.getOrigin() 没有返回地址（监听起来了吗？）')
  base = base.trim()

  if (typeof connection.authenticatedUrl === 'function') {
    let origin
    try {
      origin = connection.authenticatedUrl(base)
    } catch (error) {
      return failure(`connection.authenticatedUrl() 抛错：${messageOf(error)}`)
    }
    if (typeof origin !== 'string' || !origin.trim()) return failure('connection.authenticatedUrl() 没有返回地址')
    return { ok: true, base, origin: origin.trim(), reason: null }
  }

  const origin = entryUrlOf(ctx, webServer, base)
  if (origin) return { ok: true, base, origin, reason: null }
  return failure('connection 服务没有 authenticatedUrl 方法，且 webserver/entry-url 没有给出带令牌的地址（宿主版本不匹配？）')
}

/**
 * 新宿主的带令牌入口：主动发一次 `webserver/entry-url`，让
 * `host-authentication-token` 把 `auth.authenticatedUrl(base)` 推进 `entries`。
 * 只认 `open: true` 或 label 为 `dsh web` 的那条，避免误拿别的入口。
 */
function entryUrlOf(ctx, webServer, base) {
  if (typeof ctx?.emit !== 'function') return null
  const entries = []
  try {
    ctx.emit(webServer, 'webserver/entry-url', base, entries)
  } catch {
    return null
  }
  if (!Array.isArray(entries)) return null
  const usable = entries.filter((item) => item && typeof item.url === 'string' && item.url.trim())
  const chosen = usable.find((item) => item.open === true) ?? usable.find((item) => item.label === 'dsh web')
  return chosen ? chosen.url.trim() : null
}

/** 发起这次工具调用的会话 id（`agents.currentInitiator()`）；拿不到返回 null。 */
export function initiatorSessionId(ctx) {
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    const id = agents?.currentInitiator?.()?.id
    return typeof id === 'string' && id.trim() ? id.trim() : null
  } catch {
    return null
  }
}

/** 列某个目录下现有的截图（只读；目录不存在不是错误）。 */
export async function listShots(dir, fs) {
  const rows = []
  const statInto = async (file) => {
    let mtimeMs = 0
    try {
      const info = await fs.stat(file)
      if (Number.isFinite(info?.mtimeMs)) mtimeMs = info.mtimeMs
      else if (info?.mtime instanceof Date && Number.isFinite(info.mtime.getTime())) mtimeMs = info.mtime.getTime()
    } catch {
      mtimeMs = 0
    }
    rows.push({ file, mtimeMs })
  }
  const walk = async (current, depth) => {
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of Array.isArray(entries) ? entries : []) {
      const fileName = typeof entry === 'string' ? entry : entry?.name
      if (typeof fileName !== 'string') continue
      const full = path.join(current, fileName)
      if (entry && typeof entry.isDirectory === 'function' && entry.isDirectory()) {
        // 默认输出已按会话分目录：`<DSH_HOME>/shots/<会话 id>/`，所以往下走一层。
        if (depth < 2) await walk(full, depth + 1)
        continue
      }
      if (!SHOT_FILE.test(fileName)) continue
      await statInto(full)
    }
  }
  await walk(dir, 0)
  if (!rows.length) return { count: 0, latest: null }
  rows.sort((left, right) => right.mtimeMs - left.mtimeMs || String(right.file).localeCompare(String(left.file)))
  const newest = rows[0]
  return {
    count: rows.length,
    latest: {
      file: newest.file,
      mtimeMs: newest.mtimeMs,
      time: newest.mtimeMs > 0 ? new Date(newest.mtimeMs).toISOString() : null,
    },
  }
}
