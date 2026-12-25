/**
 * shot — 宿主半边入口：两条路都从这里注册。
 *   - `shot_session` / `shot_open`：**另起一个隐藏的 headless 浏览器**按会话截图，不碰使用者的窗口；
 *   - `shot_live`：**拍使用者此刻正在看的那个会话**（连 DSH 自己的调试口，拍真渲染器，零干扰）。
 *
 * 分工（别在本文件里自己实现截图）：
 *   `src/browser.mjs`  找浏览器 / 等调试口 / 拼启动参数
 *   `src/capture.mjs`  起进程、切会话、日夜各拍、收尾（`captureSession` 是唯一入口）
 *   `src/live.mjs`     实拍真窗口：读 DSH 自己的调试口 → 核对会话 → 截屏（`captureLive` 是唯一入口）
 *   `src/cdp.mjs`      CDP 连接与端口探测
 *   `lib/args.js`      参数归一、路径、结果归一、摘要、无损 JSON（纯逻辑，单测直接 import）
 *
 * 本文件只做三件事：取宿主服务、调引擎、把结果说成人话。**引擎用动态 import 加载**：
 * 它由另一侧同时开发，静态 import 会让本文件在 `src/` 还没落地时直接加载失败。
 *
 * 契约细节见 `DSH 插件规范` 第六节：返回值必须**无损 JSON**，
 * `output.schema` 里**不许出现联合类型**（可空字段只写 description、不写 type）。
 */
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_HEIGHT,
  DEFAULT_WAIT_MS,
  DEFAULT_WIDTH,
  booleanArg,
  describeLiveFallback,
  describeShots,
  dshHomeOf,
  initiatorSessionId,
  listShots,
  lossless,
  messageOf,
  normalizeFailure,
  normalizeLiveShot,
  normalizeShot,
  normalizeTheme,
  numberArg,
  queueTimeoutSummary,
  resolveGui,
  resolveOutDir,
  shotPrefix,
  stringArg,
  themeToSchemes,
} from './lib/args.js'
import {
  FAILURE_ITEM,
  LIVE_OUTPUT,
  LIVE_PARAMETERS,
  SESSION_OUTPUT,
  SHOT_PARAMETERS,
  STATUS_OUTPUT,
  liveThemeOf,
} from './lib/schemas.js'
import { registerActTool } from './lib/act-tool.js'
import { QUEUE_TIMEOUT_CODE, createPool, createUiLock } from './src/ui-lock.mjs'

export const name = 'shot'

// 声明依赖的宿主服务键；框架等它们就绪后才调用 apply。
export const inject = ['tools']

/**
 * 工具名清单：`tools/catalog.mjs` 优先认它（否则会把参数名 `width` / `height` 也当成工具，
 * 因为 `numberArg(..., { name: 'width' })` 里也有 `name: '...'`）。改工具名时**两处一起改**。
 */
export const TOOL_NAMES = Object.freeze(['shot_session', 'shot_open', 'shot_live', 'shot_act', 'shot_status'])

/**
 * 两个闸（都是**整个插件一份**，测试可注入：`deps.uiLock` / `deps.browserPool`）：
 *   - `uiLock`：**所有 `shot_live` 都进同一把锁**（`theme: 'current'` 也进，只是不执行主题脚本）——
 *     这样"拍"与"切"天然互斥，`current` 不会拍到别人切主题的中间态；
 *   - `browserPool`：headless 截图（`shot_session` / `shot_open`）最多 2 个并发，每进程约 40 MB。
 *     新加的 `shot_act`（后台点页面 / 打字）**也走这个池**：它会起浏览器，但**不动使用者的界面**，
 *     所以**不进 `uiLock`**（那是给 `shot_live` 专用的界面互斥锁）。
 * 排队都**有界**：等满 60 秒就失败（不无限等、不插队）。
 */
const QUEUE_WAIT_MS = 60000
const BROWSER_CONCURRENCY = 2
const uiLock = createUiLock({ limitMs: QUEUE_WAIT_MS })
const browserPool = createPool({ concurrency: BROWSER_CONCURRENCY, limitMs: QUEUE_WAIT_MS })

// ---------------------------------------------------------------------------
// 引擎：动态 import，且允许注入（测试不加载真引擎、不起浏览器、不出网）。
// ---------------------------------------------------------------------------

/**
 * 真引擎。只取本文件真正用到的两个函数：`findBrowser(env)` 与 `captureSession(...)`。
 * `waitForCdp` / `browserArgs` / `Cdp` / `getJson` / `freePort` 由 capture 内部使用，
 * 本文件不碰它们——少一层耦合。`src/` 还没落地时要**报清楚**，不能甩 500 行栈。
 */
async function loadRealEngine() {
  const [browser, capture] = await Promise.all([import('./src/browser.mjs'), import('./src/capture.mjs')])
  if (typeof browser?.findBrowser !== 'function') throw new Error('src/browser.mjs 没有导出 findBrowser')
  if (typeof capture?.captureSession !== 'function') throw new Error('src/capture.mjs 没有导出 captureSession')
  return { findBrowser: browser.findBrowser, captureSession: capture.captureSession }
}

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

/**
 * 注册三个工具。`deps` 是**测试注入口**（生产上 apply 只传 { config }）：
 *   env        环境变量（默认 process.env）
 *   fs         { readdir, stat }（默认 node:fs/promises）
 *   engine     { findBrowser, captureSession }（默认动态 import 真引擎）
 *   loadEngine () => Promise<engine>
 *   now        () => 毫秒时间戳（默认 Date.now）
 */
export function registerTools(ctx, deps = {}) {
  const env = deps.env ?? process.env
  const fs = { readdir: deps.fs?.readdir ?? readdir, stat: deps.fs?.stat ?? stat }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  async function readyEngine() {
    let loaded
    try {
      loaded = deps.engine ?? (typeof deps.loadEngine === 'function' ? await deps.loadEngine() : await loadRealEngine())
    } catch (error) {
      return {
        ok: false,
        reason: `截图引擎没加载起来：${messageOf(error)}` +
          '（本插件需要 src/browser.mjs 与 src/capture.mjs；两者就位后重载插件即可）',
      }
    }
    if (typeof loaded?.findBrowser !== 'function' || typeof loaded?.captureSession !== 'function') {
      return { ok: false, reason: '截图引擎不可用：需要 findBrowser(env) 与 captureSession(...) 两个函数' }
    }
    return { ok: true, engine: loaded }
  }

  /** 统一的失败返回：失败也要说清拍的是哪个会话、试了哪个地址，方便直接排障。 */
  function failed(summary, startedAt, extra = {}) {
    return lossless({
      ok: false,
      summary,
      tool: extra.tool ?? null,
      theme: extra.theme ?? null,
      sessionId: extra.sessionId ?? null,
      origin: extra.origin ?? null,
      outDir: extra.outDir ?? null,
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      queuedMs: Math.max(0, Math.round(Number(extra.queuedMs) || 0)),
      shots: [],
      failures: extra.failures ?? [],
      file: null,
    })
  }

  /**
   * 走一个闸（`uiLock` / `browserPool`）并把结果收成**工具返回值**：
   *   - 排队超时 → 失败结果（**任务根本没执行**，所以确实"没有动界面"）；
   *   - 任务抛错 → 失败结果里说清原因；
   *   - 正常 → 引擎结果，补上 `queuedMs`（排队本来就等了多久）。
   *
   * @param {{ run: Function }} gate
   * @param {() => Promise<any>} task
   * @param {(reason: string, queuedMs: number) => any} fail
   */
  async function gated(gate, task, fail) {
    let outcome
    try {
      outcome = await gate.run(task)
    } catch (error) {
      const queuedMs = Number.isFinite(error?.queuedMs) ? error.queuedMs : 0
      if (error?.code === QUEUE_TIMEOUT_CODE) {
        return fail(queueTimeoutSummary(Number(error?.blocking) || 0), queuedMs)
      }
      // 任务自身抛的错**不是排队问题**：原样透出，别加"排队"字样误导人。
      return fail(`截图失败：${messageOf(error)}`, queuedMs)
    }
    const value = outcome?.value && typeof outcome.value === 'object' ? outcome.value : null
    const queuedMs = Math.max(0, Math.round(Number(outcome?.queuedMs) || 0))
    if (!value) return fail('引擎没有返回结果（闸里跑完了，但没有结果对象）', queuedMs)
    value.queuedMs = queuedMs
    return value
  }

  /**
   * 实拍引擎（`src/live.mjs` 的 `captureLive` + `describeLive`）：动态加载，且允许注入 ——
   * 单测给 `deps.captureLive` 就不会真连调试口、不出网、不起任何进程。
   */
  async function readyLiveEngine() {
    if (typeof deps.captureLive === 'function') {
      return { ok: true, captureLive: deps.captureLive, describeLive: deps.describeLive ?? null }
    }
    try {
      const live = await import('./src/live.mjs')
      if (typeof live?.captureLive !== 'function') throw new Error('src/live.mjs 没有导出 captureLive')
      return { ok: true, captureLive: live.captureLive, describeLive: live.describeLive ?? null }
    } catch (error) {
      return { ok: false, reason: `实拍引擎没加载起来：${messageOf(error)}（本工具需要 src/live.mjs；就位后重载插件即可）` }
    }
  }

  /** `shot_live` 的统一失败返回：失败也要说清拍的哪种主题、图该去哪个目录看、排了多久队。 */
  function liveFailed(reason, context) {
    return lossless({
      ok: false,
      summary: reason,
      tool: 'shot_live',
      theme: context.theme ?? null,
      sessionId: null,
      port: null,
      targetCount: null,
      outDir: context.outDir ?? null,
      elapsedMs: Math.max(0, Math.round(now() - context.startedAt)),
      queuedMs: Math.max(0, Math.round(Number(context.queuedMs) || 0)),
      shots: [],
      failures: [{ scheme: null, error: reason }],
      file: null,
      themeChanged: false,
      themeRestored: null,
    })
  }

  /**
   * 拍照主体（headless 那条路）：shot_session 与 shot_open 共用，**区别只在默认值**
   * （前者默认日夜各一张，后者默认只拍夜间一张）与说明文案；引擎是同一个 `captureSession`。
   * 入口在下面的 `capture()`：先进**浏览器池**，进来之后才干活。
   */
  async function captureNow(args, defaults, startedAt) {
    const base = { tool: defaults.tool }
    try {
      const sessionId = stringArg(args?.sessionId) ?? initiatorSessionId(ctx)
      if (!sessionId) {
        return failed(
          '拿不到发起这次调用的会话 id（agents.currentInitiator() 没返回 id）。' +
          '请显式传 sessionId —— 例如 ' + `${defaults.tool}({ "sessionId": "<会话 id>" })` + '。',
          startedAt, base,
        )
      }
      const theme = normalizeTheme(args?.theme, defaults.theme)
      const outDir = resolveOutDir(args?.outDir, env, initiatorSessionId(ctx) ?? sessionId)
      const context = { ...base, sessionId, theme, outDir }
      const width = numberArg(args?.width, DEFAULT_WIDTH, { name: 'width', min: 200, max: 5120 })
      const height = numberArg(args?.height, DEFAULT_HEIGHT, { name: 'height', min: 200, max: 5120 })
      const waitMs = numberArg(args?.waitMs, DEFAULT_WAIT_MS, { name: 'waitMs', min: 500, max: 180000 })
      const schemes = themeToSchemes(theme)

      const gui = resolveGui(ctx)
      if (!gui.ok) return failed(`拿不到 DSH GUI 的地址：${gui.reason}`, startedAt, context)

      const engine = await readyEngine()
      if (!engine.ok) return failed(engine.reason, startedAt, { ...context, origin: gui.origin })

      let found
      try {
        found = engine.engine.findBrowser(env)
      } catch (error) {
        return failed(`找浏览器时抛错：${messageOf(error)}`, startedAt, { ...context, origin: gui.origin })
      }
      if (!found || typeof found.path !== 'string' || !found.path.trim()) {
        return failed(
          `没找到可用的 Chromium 内核浏览器（Chrome / Edge / Chromium）：${found?.reason ?? '引擎没有给出原因'}`,
          startedAt, { ...context, origin: gui.origin },
        )
      }
      const browser = { path: found.path.trim(), name: typeof found.name === 'string' ? found.name : null }

      let captured
      try {
        // ★ 只传带令牌的 origin，**不传 cookies**（真机结论）：token URL 只对 `GET /` 生效，
        //   宿主 303 → `./` 时下发 HttpOnly cookie，浏览器自己收下；宿主进程里根本拿不到那份 cookie，
        //   所以这里既不去取、也不因"取不到"而失败——引擎拿空 cookies 照常 createTarget 开页。
        captured = await engine.engine.captureSession({
          browser,
          origin: gui.origin,
          sessionId,
          schemes,
          width,
          height,
          outDir,
          prefix: shotPrefix(sessionId),
          fullPage: booleanArg(args?.fullPage, false),
          waitMs,
        })
      } catch (error) {
        return failed(
          `截图过程出错：${messageOf(error)}（会话 ${sessionId}，浏览器 ${browser.path}）`,
          startedAt, { ...context, origin: gui.origin },
        )
      }

      const shots = Array.isArray(captured?.shots)
        ? captured.shots.map((shot, index) => normalizeShot(shot, { index, schemes }))
        : []
      const failures = Array.isArray(captured?.failures) ? captured.failures.map(normalizeFailure) : []
      if (!shots.length && !failures.length) {
        failures.push({ scheme: null, error: '引擎既没返回图、也没返回失败原因（captureSession 的返回不是约定形状）' })
      }
      const elapsedMs = Math.max(0, now() - startedAt)
      return lossless({
        ok: failures.length === 0 && shots.length > 0,
        summary: describeShots({ theme, shots, failures, elapsedMs }),
        tool: defaults.tool,
        theme,
        sessionId,
        origin: gui.origin,
        outDir,
        elapsedMs: Math.round(elapsedMs),
        queuedMs: 0,
        shots,
        failures,
        file: shots[0]?.file ?? null,
      })
    } catch (error) {
      return failed(`参数不对：${messageOf(error)}`, startedAt, base)
    }
  }

  /** shot_session / shot_open 的入口：先进**浏览器池**（最多 2 个 headless 进程），再干活。 */
  function capture(args, defaults) {
    const startedAt = now()
    return gated(
      deps.browserPool ?? browserPool,
      () => captureNow(args, defaults, startedAt),
      (reason, queuedMs) => failed(reason, startedAt, { tool: defaults.tool, queuedMs }),
    )
  }

  /**
   * 实拍主体（真渲染器那条路）：拿引擎 → 拍 → 收成工具返回值。
   * `queuedMs` 由 `gated()` 事后补上（闸才排了几队），这里先占位 0。
   */
  async function liveNow({ input, theme, sessionId, outDir, startedAt }) {
    const live = await readyLiveEngine()
    if (!live.ok) return liveFailed(live.reason, { startedAt, theme, outDir })

    let captured
    try {
      captured = await live.captureLive({
        dshHome: dshHomeOf(env),
        theme,
        sessionId,
        fullPage: booleanArg(input.fullPage, false),
        waitForIdle: booleanArg(input.waitForIdle, false),
        outDir,
      })
    } catch (error) {
      return liveFailed(`实拍过程抛错：${messageOf(error)}`, { startedAt, theme, outDir })
    }

    const shots = Array.isArray(captured?.shots) ? captured.shots.map(normalizeLiveShot) : []
    const failures = Array.isArray(captured?.failures) ? captured.failures.map(normalizeFailure) : []
    if (!shots.length && !failures.length) {
      failures.push({ scheme: null, error: '引擎既没返回图、也没返回失败原因（captureLive 的返回不是约定形状）' })
    }
    const facts = captured?.summaryFacts && typeof captured.summaryFacts === 'object' ? captured.summaryFacts : {}
    const elapsedMs = Math.max(0, Math.round(
      Number.isFinite(facts.elapsedMs) ? facts.elapsedMs : now() - startedAt,
    ))
    const describe = typeof live.describeLive === 'function' ? live.describeLive : describeLiveFallback
    const summary = String(describe({
      ok: captured?.ok === true,
      shots,
      failures,
      summaryFacts: { ...facts, elapsedMs },
    }) ?? '(没有输出)')

    return lossless({
      ok: shots.length > 0 && failures.length === 0,
      summary,
      tool: 'shot_live',
      theme,
      sessionId: typeof facts.sessionId === 'string' && facts.sessionId ? facts.sessionId : null,
      port: Number.isFinite(facts.port) ? Math.round(facts.port) : null,
      targetCount: Number.isFinite(facts.appTargets) ? Math.round(facts.appTargets) : null,
      outDir,
      elapsedMs,
      queuedMs: 0,
      shots,
      failures,
      file: shots[0]?.file ?? null,
      themeChanged: facts.themeChanged === true,
      themeRestored: facts.themeRestored === true ? true : (facts.themeRestored === false ? false : null),
    })
  }

  /** 排队等得久就补一句实话（`queuedMs` 是闸算的，引擎自己不知道）。 */
  function noteQueue(value) {
    if (value && typeof value === 'object' && Number(value.queuedMs) >= 1000) {
      const seconds = (Number(value.queuedMs) / 1000).toFixed(1)
      value.summary = `${String(value.summary ?? '')}；本次排队等了 ${seconds} 秒`
    }
    return value
  }

  ctx.tools.register({
    name: 'shot_session',
    description:
      '调试用：**另起一个隐藏的 headless 浏览器**（自己的临时 profile）打开 DSH GUI、切到指定会话并截图，' +
      '默认日夜各一张。全程不占用、不覆盖使用者的窗口，不需要他停手；返回图路径，自己看图判断界面。' +
      '不给 sessionId 时拍"发起这次调用的会话"。' +
      '实测一次"日+夜"约 12–14 秒（起浏览器 2–3 秒、等会话列表约 9 秒、每张截图 <1 秒），' +
      `所以等待上限默认给到 ${DEFAULT_WAIT_MS}ms；新 profile 默认是夜间（宿主 ui-theme.preference=dark），` +
      '日间那张是强制切出来的。',
    parameters: SHOT_PARAMETERS,
    output: { schema: SESSION_OUTPUT, render: renderSummary },
    timeoutMs: 240000,
    async execute(args) {
      return capture(args ?? {}, { tool: 'shot_session', theme: 'both' })
    },
  })

  ctx.tools.register({
    name: 'shot_open',
    description:
      '给人看的诊断：用同一个引擎（隐藏的 headless 浏览器）**只拍一张**，默认夜间，' +
      '用来"开个后台窗口看一眼"某个会话现在长什么样。与 shot_session 的区别只在默认值（一张、夜间）与用途。',
    parameters: {
      ...SHOT_PARAMETERS,
      properties: {
        ...SHOT_PARAMETERS.properties,
        theme: { type: 'string', enum: ['dark', 'light'], description: 'dark（默认，夜间）｜light（日间）' },
      },
    },
    output: { schema: SESSION_OUTPUT, render: renderSummary },
    timeoutMs: 240000,
    async execute(args) {
      return capture(args ?? {}, { tool: 'shot_open', theme: 'dark' })
    },
  })

  ctx.tools.register({
    name: 'shot_live',
    description:
      '拍**使用者此刻正在看的那个会话**（真渲染器，零干扰、100% 保真）：读 <DSH_HOME>/webview/cdp-port.txt ' +
      '找到 DSH 自己的调试口，只连 url 以 dsh-app:// 开头的那一个 page target，核对会话后直接截屏。' +
      '**不做任何导航 / 重载 / 切会话**。默认 theme=both：先拍当前主题那一张（一个主题脚本都不发），' +
      '再切另一种拍第二张，拍完把原主题原样还原并在摘要里写明切了几次、还原没有；theme=current 只拍一张、完全不碰界面。' +
      '不传 sessionId 就拍页面当前显示的那个；传了但与当前显示的不一致会直接失败并说明（要换会话请用 shot_session）。' +
      '所有 shot_live 都排同一把**界面互斥队列**（一次只跑一个；theme=current 也排队，只是不改主题），' +
      '最长等 60 秒，超时不会动你的界面；' +
      '拍的时候会话还在生成的话，摘要里会写明「拍的时候会话仍在生成，图里是中间态」（要等就传 waitForIdle:true）。' +
      '前置：DSH 必须带 --remote-debugging-port 启动 —— 拿不到端口时按摘要里的下一步以带调试口的参数重启 DSH 一次。',
    parameters: LIVE_PARAMETERS,
    output: { schema: LIVE_OUTPUT, render: renderSummary },
    timeoutMs: 120000,
    async execute(args) {
      const startedAt = now()
      const input = args && typeof args === 'object' ? args : {}
      const theme = liveThemeOf(input.theme)
      const outDir = resolveOutDir(input.outDir, env, initiatorSessionId(ctx))
      // ★ 不回落"发起这次调用的会话"：shot_live 的口径是**页面当前显示的那个**。
      //   传了 sessionId 只用于核对（不一致就失败），绝不偷偷切过去。
      const context = {
        input,
        theme,
        sessionId: stringArg(input.sessionId),
        outDir,
        startedAt,
      }
      const fail = (reason, queuedMs) => liveFailed(reason, { startedAt, theme, outDir, queuedMs })

      // 所有 shot_live 都进同一把锁；只有非 current 才会改主题。
      // current 也进锁，是为了让"拍"与"切"天然互斥 —— 否则它可能拍到别人切主题的中间态。
      return noteQueue(await gated(deps.uiLock ?? uiLock, () => liveNow(context), fail))
    },
  })

  // shot_act（后台点页面 / 打字）：注册与结果归一见 lib/act-tool.js，实现见 src/drive.mjs。
  // 它走 browserPool（会起浏览器）、**不进 uiLock**（不动使用者的界面）。
  registerActTool(ctx, deps, { gated, noteQueue, pool: deps.browserPool ?? browserPool, render: renderSummary })

  ctx.tools.register({
    name: 'shot_status',
    description:
      '排障（**只读**，不起进程）：找到的浏览器（路径/名字或原因）、GUI 地址与鉴权 URL 能不能生成、' +
      '默认输出目录、<DSH_HOME>/shots/<会话 id>/ 里现有几张图与最新那张的路径/时间。截图拍不出来时先跑它。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: { schema: STATUS_OUTPUT, render: renderSummary },
    async execute() {
      const shotsDir = path.join(dshHomeOf(env), 'shots')
      const inventory = await listShots(shotsDir, fs)

      let browser = { path: null, name: null, reason: null }
      let engineError = null
      const engine = await readyEngine()
      if (!engine.ok) engineError = engine.reason
      else {
        try {
          const found = engine.engine.findBrowser(env)
          browser = found && typeof found.path === 'string' && found.path.trim()
            ? { path: found.path.trim(), name: typeof found.name === 'string' ? found.name : null, reason: null }
            : { path: null, name: null, reason: found?.reason ?? '引擎没有给出原因' }
        } catch (error) {
          engineError = `findBrowser 抛错：${messageOf(error)}`
        }
      }

      const gui = resolveGui(ctx)
      const sessionId = initiatorSessionId(ctx)
      const latest = inventory.latest
      const lines = [
        browser.path
          ? `浏览器：${browser.name ?? '(没给名字)'}（${browser.path}）`
          : `浏览器：没找到${browser.reason ? ` —— ${browser.reason}` : ''}`,
        gui.ok ? `GUI 地址：${gui.base} → 鉴权 URL 可以生成` : `GUI 地址：拿不到 —— ${gui.reason}`,
        `输出目录：${shotsDir}（现有 ${inventory.count} 张图` +
          `${latest ? `，最新 ${latest.file}${latest.time ? ` @ ${latest.time}` : ''}` : ''}）`,
        `发起会话：${sessionId ?? '拿不到（agents.currentInitiator() 没返回 id）'}`,
      ]
      if (engineError) lines.push(`引擎：${engineError}`)

      return lossless({
        ok: Boolean(browser.path) && gui.ok,
        summary: lines.join('\n'),
        browser,
        origin: gui.ok ? gui.origin : null,
        base: gui.ok ? gui.base : null,
        guiProblem: gui.ok ? null : gui.reason,
        shotsDir,
        shotCount: inventory.count,
        latestShot: latest,
        sessionId,
        engineError,
      })
    },
  })
}

function renderSummary(_args, value) {
  return [{ type: 'text', text: String(value?.summary ?? '(没有输出)') }]
}

/**
 * 插件主体。`config` 是 profile 传的配置对象（可能为 undefined）；本插件目前没有可配项
 * （默认值都写在代码里，见插件规范第七节），所以不读它的字段。
 */
export function apply(ctx, config) {
  registerTools(ctx)
}
