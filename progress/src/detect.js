/**
 * 进度自检判定（纯函数）。
 *
 * 回答三个问题：**现在在做什么、是不是在原地打转、下一步该做什么**。
 * 判据只看宿主 `session/event` 的权威事件（`turn/start`、`step/start`、`assistant/message`、
 * `tool/call`、`tool/result`、`turn/end`、`user/message`），不读会话文件、不调模型。
 *
 * 两条纪律：
 * 1. **只提醒，不停止**：判定结果只用来生成一段提醒（由 `index.js` 用 `agent.inject()` 送进下一步），
 *    绝不 `cancel`、绝不 `steer` 唤醒新回合。
 * 2. **读不到就放行**：事件形状不对、字段缺失，一律当没看见，不抛异常。
 *
 * 判据（窗口 = 最近 `windowSize` 次工具结果）：
 *   - `loop`（原地打转）：窗口内不同调用签名 ≤ `loopMaxCalls` **且** 不同结果签名 ≤ `loopMaxResults`；
 *   - `watch`（疑似低效）：连续相同调用签名 ≥ `watchRun`，或不同调用 ≤ `watchMaxCalls` 且不同结果 ≤ `watchMaxResults`；
 *   - 其余 `ok`。
 *
 * 调用签名 = 工具名 + 参数（数字归一成 `#`、空白折叠、对象键排序）；
 * 结果签名 = 结果文本（数字归一、空白折叠、截断 300 字）。
 * 数字归一让「同一段脚本只改了 tickNN.txt」这种重复也能被认出来。
 */

export const LEVEL_OK = 'ok'
export const LEVEL_WATCH = 'watch'
export const LEVEL_LOOP = 'loop'

export const DEFAULTS = Object.freeze({
  enabled: true,
  windowSize: 10,
  loopMaxCalls: 3,
  loopMaxResults: 3,
  watchRun: 5,
  watchMaxCalls: 4,
  watchMaxResults: 4,
  cooldownSteps: 10,
  maxRemindersPerTurn: 3,
})

/** 把配置夹进合法范围；非法值回落默认。 */
export function normalizeConfig(config = {}) {
  const num = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(Math.max(Math.floor(n), min), max)
  }
  return {
    enabled: config?.enabled !== false,
    windowSize: num(config?.windowSize, DEFAULTS.windowSize, 4, 30),
    loopMaxCalls: num(config?.loopMaxCalls, DEFAULTS.loopMaxCalls, 1, 10),
    loopMaxResults: num(config?.loopMaxResults, DEFAULTS.loopMaxResults, 1, 10),
    watchRun: num(config?.watchRun, DEFAULTS.watchRun, 2, 30),
    watchMaxCalls: num(config?.watchMaxCalls, DEFAULTS.watchMaxCalls, 1, 10),
    watchMaxResults: num(config?.watchMaxResults, DEFAULTS.watchMaxResults, 1, 10),
    cooldownSteps: num(config?.cooldownSteps, DEFAULTS.cooldownSteps, 1, 100),
    maxRemindersPerTurn: num(config?.maxRemindersPerTurn, DEFAULTS.maxRemindersPerTurn, 0, 20),
  }
}

/** 每个会话的状态机初值。 */
export function emptySession(sessionId) {
  return {
    sessionId: String(sessionId ?? 'unknown'),
    turn: null,
    step: 0,
    startedAt: null,
    silentSteps: 0,
    observations: [],
    pendingCalls: new Map(),
    level: LEVEL_OK,
    reminders: 0,
    lastReminderStep: null,
    lastReminderLevel: null,
    totals: { calls: 0, steps: 0 },
  }
}

/** 文本归一：小写、数字 → `#`、空白折叠。 */
export function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 参数归一：字符串走 `normalizeText`，数组逐项，对象按键排序（**数值原样保留**，否则 `timeoutMs: 15000` 会被当成字符串 `"1"`）。 */
export function normalizeArgs(value) {
  if (typeof value === 'string') return normalizeText(value)
  if (typeof value === 'number') return value
  if (Array.isArray(value)) return value.map(normalizeArgs)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = normalizeArgs(value[key])
    return out
  }
  return value
}

/** 调用签名：工具名 + 归一后的参数。 */
export function callSignature(name, args) {
  let parsed = args
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args)
    } catch {
      parsed = args
    }
  }
  let body
  try {
    body = JSON.stringify(normalizeArgs(parsed))
  } catch {
    body = String(parsed)
  }
  return `${String(name ?? '?')}|${normalizeText(body)}`.slice(0, 600)
}

/** 结果签名：结果里的文本块（数字归一、截断 300 字）。 */
export function resultSignature(content) {
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
      .join(' ')
  }
  return normalizeText(text).slice(0, 300)
}

/** 参数预览（给提醒和界面看的人话，截断 100 字）。 */
function previewArgs(args) {
  let parsed = args
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args)
    } catch {
      parsed = args
    }
  }
  let body
  try {
    body = JSON.stringify(normalizeArgs(parsed))
  } catch {
    body = String(parsed)
  }
  return normalizeText(body).slice(0, 100)
}

/**
 * 评估最近一个窗口。
 * @param {Array<{callSig:string,resultSig:string}>} observations
 * @param {object} [config]
 */
export function evaluateWindow(observations, config = DEFAULTS) {
  const cfg = normalizeConfig(config)
  const list = Array.isArray(observations) ? observations : []
  const win = list.slice(-cfg.windowSize)
  // 连续相同调用的长度：窗口还没满也能先判 watch（连续 5 次同一调用已足够说明低效），
  // 不必等满 10 次；`loop` 仍只由满窗口决定（要同时看调用种类与结果种类）。
  let run = 0
  if (win.length > 0) {
    run = 1
    for (let i = win.length - 1; i > 0; i--) {
      if (win[i].callSig === win[i - 1].callSig) run += 1
      else break
    }
  }
  if (win.length < cfg.windowSize) {
    const level = run >= cfg.watchRun ? LEVEL_WATCH : LEVEL_OK
    return { level, distinctCalls: win.length, distinctResults: win.length, run, window: win.length }
  }
  const distinctCalls = new Set(win.map((item) => item.callSig)).size
  const distinctResults = new Set(win.map((item) => item.resultSig)).size
  let level = LEVEL_OK
  if (distinctCalls <= cfg.loopMaxCalls && distinctResults <= cfg.loopMaxResults) level = LEVEL_LOOP
  else if (run >= cfg.watchRun || (distinctCalls <= cfg.watchMaxCalls && distinctResults <= cfg.watchMaxResults)) level = LEVEL_WATCH
  return { level, distinctCalls, distinctResults, run, window: win.length }
}

/** 下一步建议（给模型和界面共用同一句）。 */
export function hintFor(level) {
  if (level === LEVEL_LOOP) return '已判定原地打转：停止重复同一调用，用一句话说明卡点与下一步的新做法；必要时直接问用户。'
  if (level === LEVEL_WATCH) return '先说明现在在做什么、卡在哪；下一步换一种做法（换工具 / 换参数 / 缩小范围 / 问用户），不要重复同一调用。'
  return '继续当前做法；每完成一个阶段用一句话说明进展。'
}

/** 等级的中文标签。 */
export function levelLabel(level) {
  if (level === LEVEL_LOOP) return '原地打转'
  if (level === LEVEL_WATCH) return '疑似低效'
  return '正常'
}

/** 构造提醒正文（`<system-reminder>` 形态，模型一眼能认出不是用户消息）。 */
export function buildReminder(state, level, config = DEFAULTS) {
  const cfg = normalizeConfig(config)
  const evalResult = evaluateWindow(state.observations, cfg)
  const last = state.observations[state.observations.length - 1] ?? null
  const lines = [
    '<system-reminder>',
    `进度自检（不是用户消息）：当前回合 ${state.turn ?? '?'} 第 ${state.step} 步，已连续 ${state.silentSteps} 步没有给用户一句说明。`,
    `最近 ${evalResult.window} 次工具结果里只有 ${evalResult.distinctCalls} 种调用、${evalResult.distinctResults} 种结果 → 判定：${levelLabel(level)}。`,
  ]
  if (last) {
    lines.push(`重复最多的调用：${last.name} ${last.argsPreview || ''}`.trim())
    lines.push(`结果一直是：${last.resultSig.slice(0, 120) || '（空）'}`)
  }
  lines.push(hintFor(level))
  lines.push('</system-reminder>')
  return lines.join('\n')
}

/** 把状态说成界面/工具用的视图（字段全是普通 JSON）。 */
export function describeState(state, config = DEFAULTS, now = Date.now()) {
  const cfg = normalizeConfig(config)
  const evalResult = evaluateWindow(state.observations, cfg)
  const last = state.observations[state.observations.length - 1] ?? null
  return {
    sessionId: state.sessionId,
    level: state.level,
    levelLabel: levelLabel(state.level),
    turn: state.turn,
    step: state.step,
    silentSteps: state.silentSteps,
    reminders: state.reminders,
    distinctCalls: evalResult.distinctCalls,
    distinctResults: evalResult.distinctResults,
    run: evalResult.run,
    window: evalResult.window,
    lastCall: last ? { name: last.name, argsPreview: last.argsPreview } : null,
    lastResultPreview: last ? last.resultSig.slice(0, 120) : null,
    hint: hintFor(state.level),
    updatedAt: new Date(now).toISOString(),
  }
}

/**
 * 吃一个 `session/event`。
 *
 * @param {object} state 会话状态（不修改原对象）
 * @param {object} event `{ type, seq, time, data }`
 * @param {number} now
 * @param {object} [config]
 * @returns {{ state: object, reminder: { level: string, text: string } | null }}
 */
export function applySessionEvent(state, event, now = Date.now(), config = DEFAULTS) {
  const cfg = normalizeConfig(config)
  const base = state && typeof state === 'object' ? state : emptySession('unknown')
  const type = event?.type
  const data = event?.data ?? {}

  if (type === 'turn/start') {
    return {
      state: {
        ...base,
        turn: typeof data.turn === 'number' ? data.turn : base.turn,
        step: 0,
        startedAt: now,
        silentSteps: 0,
        observations: [],
        pendingCalls: new Map(),
        level: LEVEL_OK,
        reminders: 0,
        lastReminderStep: null,
        lastReminderLevel: null,
      },
      reminder: null,
    }
  }

  if (type === 'turn/end') {
    return {
      state: {
        ...base,
        turn: null,
        step: 0,
        startedAt: null,
        silentSteps: 0,
        observations: [],
        pendingCalls: new Map(),
        level: LEVEL_OK,
        reminders: 0,
        lastReminderStep: null,
        lastReminderLevel: null,
      },
      reminder: null,
    }
  }

  if (type === 'user/message') {
    return { state: { ...base, silentSteps: 0 }, reminder: null }
  }

  if (type === 'step/start') {
    const step = typeof data.step === 'number' ? data.step : base.step + 1
    return { state: { ...base, step, totals: { ...base.totals, steps: base.totals.steps + 1 } }, reminder: null }
  }

  if (type === 'assistant/message') {
    const content = Array.isArray(data.message?.content) ? data.message.content : []
    const hasText = content.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim())
    const hasCall = content.some((block) => block?.type === 'tool-call')
    let silentSteps = base.silentSteps
    if (hasText) silentSteps = 0
    else if (hasCall) silentSteps += 1
    return { state: { ...base, silentSteps }, reminder: null }
  }

  if (type === 'tool/call') {
    const callId = String(data.callId ?? '')
    const pendingCalls = new Map(base.pendingCalls)
    pendingCalls.set(callId, {
      step: typeof data.step === 'number' ? data.step : base.step,
      callSig: callSignature(data.name, data.arguments),
      name: String(data.name ?? '?'),
      argsPreview: previewArgs(data.arguments),
    })
    return {
      state: {
        ...base,
        pendingCalls,
        totals: { ...base.totals, calls: base.totals.calls + 1 },
      },
      reminder: null,
    }
  }

  if (type === 'tool/result') {
    const callId = String(data.message?.toolCallId ?? data.toolCallId ?? '')
    const pending = base.pendingCalls.get(callId)
    const pendingCalls = new Map(base.pendingCalls)
    pendingCalls.delete(callId)
    const observation = {
      step: pending?.step ?? base.step,
      callSig: pending?.callSig ?? '?',
      name: pending?.name ?? '?',
      argsPreview: pending?.argsPreview ?? '',
      resultSig: resultSignature(data.message?.content),
    }
    const observations = [...base.observations, observation].slice(-cfg.windowSize * 2)
    const evalResult = evaluateWindow(observations, cfg)
    const level = evalResult.level
    let reminders = base.reminders
    let lastReminderStep = base.lastReminderStep
    let lastReminderLevel = base.lastReminderLevel
    let reminder = null

    const due =
      level !== LEVEL_OK &&
      reminders < cfg.maxRemindersPerTurn &&
      (lastReminderLevel !== level ||
        (lastReminderStep !== null && base.step - lastReminderStep >= cfg.cooldownSteps))

    if (due) {
      reminders += 1
      lastReminderStep = base.step
      lastReminderLevel = level
      const nextState = { ...base, observations, pendingCalls, level, reminders, lastReminderStep, lastReminderLevel }
      reminder = { level, text: buildReminder(nextState, level, cfg) }
      return { state: nextState, reminder }
    }

    return {
      state: { ...base, observations, pendingCalls, level, reminders, lastReminderStep, lastReminderLevel },
      reminder,
    }
  }

  return { state: base, reminder: null }
}
