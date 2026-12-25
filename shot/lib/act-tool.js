/**
 * shot/lib/act-tool.js —— `shot_act` 的**注册与结果归一**。
 *
 * 为什么单独一个文件：`index.js` 已经顶到 600 行上限（仓库硬约束）。
 * 这里只做三件事：取宿主服务（GUI 地址、浏览器路径）→ 调 `src/drive.mjs` 的 `runActions`
 * → 把结果收成 `ACT_OUTPUT` 里那几个字段。
 *
 * 闸门与"不干扰使用者"的实现全在 `src/drive.mjs` / `src/act-plan.mjs`：
 * 本文件**不读**任何调试口、**不传**任何端口、**不起**进程。
 *
 * 人为注入点（`deps`）：`runActions`（引擎）、`findBrowser`、`browserPool`、`env`、`now`。
 */

import {
  ACT_DEFAULTS,
  ACT_OUTPUT,
  ACT_PARAMETERS,
} from './schemas.js'
import {
  booleanArg,
  describeAct,
  initiatorSessionId,
  lossless,
  messageOf,
  normalizeActBlocked,
  normalizeActStep,
  numberArg,
  resolveGui,
  resolveOutDir,
  stringArg,
} from './args.js'

/** 引擎：动态加载 `src/drive.mjs`，且允许注入（单测给 `deps.runActions` 就不会起浏览器）。 */
async function readyEngine(deps) {
  if (typeof deps.runActions === 'function') return { ok: true, runActions: deps.runActions }
  try {
    const drive = await import('../src/drive.mjs')
    if (typeof drive?.runActions !== 'function') throw new Error('src/drive.mjs 没有导出 runActions')
    return { ok: true, runActions: drive.runActions }
  } catch (error) {
    return { ok: false, reason: `后台操作引擎没加载起来：${messageOf(error)}（本工具需要 src/drive.mjs；就位后重载插件即可）` }
  }
}

/** 找浏览器：注入的 `findBrowser` 优先，否则用截图那条路的同一个实现。 */
async function pickBrowserPath(deps, env) {
  try {
    if (typeof deps.findBrowser === 'function') return deps.findBrowser(env)
    const browser = await import('../src/browser.mjs')
    if (typeof browser?.findBrowser !== 'function') throw new Error('src/browser.mjs 没有导出 findBrowser')
    return browser.findBrowser(env)
  } catch (error) {
    return { path: null, reason: `找浏览器时抛错：${messageOf(error)}` }
  }
}

/**
 * 纵深防御：**本层也过一遍安全闸门**（纯逻辑，来自 `src/act-plan.mjs`）。
 *
 * 真引擎（`src/drive.mjs`）自己也会过一遍；两层都过是有意的——
 * 万一引擎被换成别的实现（单测注入 / 以后重构），"给 DSH 会话发消息必须 confirm"这条**不能跟着消失**。
 * 两边结果按 `index` 去重，不会重复记。
 *
 * @returns {Promise<{ ok: true, actions: object[], blocked: object[] } | { ok: false, reason: string }>}
 */
async function gateLocal(actions, { confirm, dshGui }) {
  try {
    const plan = await import('../src/act-plan.mjs')
    if (typeof plan?.planActions !== 'function') return { ok: true, actions, blocked: [] }
    return plan.planActions(actions, { confirm, dshGui })
  } catch {
    // 纯逻辑层加载不了不该拖垮调用：引擎那层还会再过一遍。
    return { ok: true, actions, blocked: [] }
  }
}

/** 按 `index` 去重（两层闸门都会报同一步）。 */
function mergeBlocked(primary, secondary) {
  const seen = new Set()
  const out = []
  for (const item of [...primary, ...secondary]) {
    if (!item || seen.has(item.index)) continue
    seen.add(item.index)
    out.push(item)
  }
  return out
}

/** `shot_act` 的统一失败返回：失败也要说清开了哪个地址、收尾有没有警示。 */
function failed(reason, context = {}) {
  const now = typeof context.now === 'function' ? context.now : () => Date.now()
  return lossless({
    ok: false,
    summary: reason,
    tool: 'shot_act',
    url: null,
    title: null,
    origin: context.origin ?? null,
    sessionId: context.sessionId ?? null,
    outDir: context.outDir ?? null,
    elapsedMs: Math.max(0, Math.round(now() - (context.startedAt ?? now()))),
    queuedMs: Math.max(0, Math.round(Number(context.queuedMs) || 0)),
    steps: [],
    blocked: Array.isArray(context.blocked) ? context.blocked : [],
    files: [],
    stepUrls: [],
    stopReason: reason,
    cleanupWarning: null,
  })
}

/**
 * 执行一次 `shot_act`（**已经进了 browserPool 之后**才调用）。
 *
 * @param {{ args: object, ctx: object, deps: object, env: object, now: Function, startedAt: number }} input
 * @returns {Promise<object>} `ACT_OUTPUT` 形状
 */
export async function actNow({ args, ctx, deps, env, now, startedAt }) {
  const input = args && typeof args === 'object' ? args : {}
  const sessionId = stringArg(input.sessionId)
  const outDir = resolveOutDir(input.outDir, env, initiatorSessionId(ctx) ?? sessionId)
  const context = { sessionId, outDir, startedAt, now }

  // 给了 sessionId → 用 DSH GUI 的 origin（后台操作自己的界面）；否则用 url / about:blank。
  let origin = null
  if (sessionId) {
    const gui = resolveGui(ctx)
    if (!gui.ok) return failed(`给了 sessionId 但拿不到 DSH GUI 的地址：${gui.reason}`, { ...context })
    origin = gui.origin
  }
  context.origin = origin

  let width
  let height
  let timeoutMs
  let confirmFlag
  try {
    width = numberArg(input.width, ACT_DEFAULTS.width, { name: 'width', min: 200, max: 5120 })
    height = numberArg(input.height, ACT_DEFAULTS.height, { name: 'height', min: 200, max: 5120 })
    timeoutMs = numberArg(input.timeoutMs, ACT_DEFAULTS.timeoutMs, { name: 'timeoutMs', min: 1000, max: 300000 })
    confirmFlag = booleanArg(input.confirm, false)
  } catch (error) {
    return failed(`参数不对：${messageOf(error)}`, context)
  }

  const engine = await readyEngine(deps)
  if (!engine.ok) return failed(engine.reason, context)

  // 本层先过一遍闸门（纵深防御）：给 DSH 界面发消息的步骤没 confirm 就不放行。
  const gate = await gateLocal(input.actions, { confirm: confirmFlag, dshGui: Boolean(sessionId) })
  if (!gate.ok) return failed(String(gate.reason), context)
  if (gate.blocked.length > 0) {
    // 有步被挡下时**仍然照常执行其余步骤**（引擎会跳过被挡的那几步），这里只先把 blocked 记下来。
    context.blocked = gate.blocked.map(normalizeActBlocked)
  }

  // 浏览器：找不到就如实说，不猜路径。
  const found = await pickBrowserPath(deps, env)
  if (!found || typeof found.path !== 'string' || !found.path.trim()) {
    return failed(`没找到可用的 Chromium 内核浏览器：${found?.reason ?? '引擎没有给出原因'}`, context)
  }
  const browser = { path: found.path.trim(), name: typeof found.name === 'string' ? found.name : null }

  let result
  try {
    result = await engine.runActions({
      browser,
      url: input.url,
      origin,
      sessionId,
      actions: input.actions,
      width,
      height,
      outDir,
      timeoutMs,
      confirm: confirmFlag,
      env,
      now,
    })
  } catch (error) {
    return failed(`后台操作抛错：${messageOf(error)}`, context)
  }

  const steps = Array.isArray(result?.steps) ? result.steps.map((step, offset) => normalizeActStep(step, offset)) : []
  // 两层闸门的结果按 index 并起来（引擎那层可能多认出本层没认的）。
  const blocked = mergeBlocked(
    context.blocked ?? [],
    Array.isArray(result?.blocked) ? result.blocked.map(normalizeActBlocked) : [],
  )
  const files = Array.isArray(result?.files) ? result.files.filter((file) => typeof file === 'string') : []
  const stepUrls = Array.isArray(result?.stepUrls)
    ? result.stepUrls.map((value) => (typeof value === 'string' ? value : null))
    : []
  return lossless({
    ok: result?.ok === true && blocked.length === 0,
    summary: String(result?.summary ?? describeAct({ steps, blocked, files, url: result?.url })),
    tool: 'shot_act',
    url: typeof result?.url === 'string' ? result.url : null,
    title: typeof result?.title === 'string' ? result.title : null,
    origin,
    sessionId,
    outDir,
    elapsedMs: Number.isFinite(result?.elapsedMs) ? Math.round(result.elapsedMs) : Math.max(0, Math.round(now() - startedAt)),
    queuedMs: 0,
    steps,
    blocked,
    files,
    stepUrls,
    stopReason: typeof result?.stopReason === 'string' && result.stopReason ? result.stopReason : null,
    cleanupWarning: typeof result?.cleanupWarning === 'string' && result.cleanupWarning ? result.cleanupWarning : null,
  })
}

/**
 * 注册 `shot_act`。`deps.browserPool` 可注入（测试用它断言"走了池、并发上限 2"）；
 * **不进 `uiLock`** —— 它不起使用者窗口、不动他的界面。
 *
 * @param {{ tools: { register: Function } }} ctx
 * @param {{ runActions?: Function, findBrowser?: Function, browserPool?: { run: Function },
 *   env?: object, now?: Function }} deps
 * @param {{ gated: Function, noteQueue: (value: any) => any, pool: object, render: Function }} helpers
 *   来自 `index.js` 的编排工具（`gated` 会补 `queuedMs`、把排队超时说清楚）
 */
export function registerActTool(ctx, deps, helpers) {
  const env = deps.env ?? process.env
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  ctx.tools.register({
    name: 'shot_act',
    description:
      '在**自己起的 headless 浏览器**里点页面、打字、滚动 —— 真正在后台干活，**完全不干扰你的窗口**'
      + '（自己的临时 profile + --headless=new + windowsHide，不读 DSH 的调试口，也绝不在你正在看的界面上动手）。'
      + '一次调用顺序执行 1–40 个动作：click（真实鼠标事件，坐标取元素中心）/ type（真实输入，**默认不按 Enter**，'
      + 'submit:true 才发）/ press（Enter、Tab、Escape、ArrowDown…）/ scroll（真实滚轮）/ wait（≤10 秒）/'
      + 'expect（断言选择器 / 正文文本 / 地址，失败只标该步并继续）/ screenshot（存 PNG，路径进结果）/'
      + 'theme（切日夜两档令牌，`scheme: "light"|"dark"`——验「这套控件日夜都看得见」时，同一画面连拍两张只差这一步）。'
      + '不给 url 就在 about:blank 上跑；给了 sessionId 就在**后台**操作 DSH 自己的界面（仍是你没在用的那个 headless 实例）。'
      + '**安全闸门**：拒绝 file://；给 DSH 界面发消息的步骤（type 带 submit:true、或 press Enter）必须显式 confirm:true，'
      + '否则那一步被挡下并进 blocked，其余步骤照跑。无论成败都会杀进程、删临时 profile，收尾不干净时写 cleanupWarning。',
    parameters: ACT_PARAMETERS,
    output: { schema: ACT_OUTPUT, render: helpers.render },
    timeoutMs: 300000,
    async execute(args) {
      const startedAt = now()
      const run = () => actNow({ args: args ?? {}, ctx, deps, env, now, startedAt })
      const fail = (reason, queuedMs) => failed(reason, { startedAt, queuedMs, now })
      return helpers.noteQueue(await helpers.gated(deps.browserPool ?? helpers.pool, run, fail))
    },
  })
}
