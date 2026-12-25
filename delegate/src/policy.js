/**
 * 决策：这个会话的**档次**允许到什么程度，以及在调用点上怎么处置。
 *
 * 档次（`off` / `speed` / `rush`）决定两件事：**判据的松紧**与**并行度的下限**。
 * 判据本身是**机械的**，不问模型"你觉得这活大吗"——那正是它不会做的事：
 *   - 规模：工作区文件数（≥ 该档的 `bigFileCount`）；
 *   - 时长：本轮已运行时长（≥ `longRunMs`）；
 *   - 次数：本轮工具调用次数（≥ `longCalls`）。
 * 三者任一命中就是"该拆"（needSplit）。判定结果与依据都会说给模型听，但**具体数字只进拒绝理由**
 * （tool result，不进 prompt 前缀）；system prompt 里那一段是静态文案，逐字节稳定，保前缀缓存。
 *
 * 行为：
 *   - `off`：什么都不做（不计数、不判定、不拒绝、不探规模）——等于插件不存在；
 *   - 该拆且**一次没派** → 禁 `edit`/`write`；读类超过预算、或长活到点，**硬拒一次**；
 *   - 已派 1 个但少于该档的 `minSubagents` → 读类**硬拒一次**，要求补齐并发度；
 *   - 派够下限 → 读放开；改文件仍按上面的写锁判；
 *   - 每类拒绝都有硬上限，绝不把会话锁死：读类与并行度共用 `maxDenials`（默认 3），
 *     写锁用**独立的** `maxWriteDenials`（默认 8）——写锁不占读的额度，到顶就放行；
 *   - 拿不到 `turn/start` 的会话（IM / 远程工作区）走懒建：距上次调用超过 `lazyTurnGapMs`
 *     就当作新的一轮，计数清零、时长重算（否则拒绝额度只增不减、解释段还会报假时长）。
 */
import {
  DEFAULT_LEVEL,
  DELEGATE_TOOLS,
  OBSERVE_TOOLS,
  READ_TOOLS,
  WRITE_TOOLS,
  noticeTextFor,
  settingsForLevel,
} from './settings.js'

/** 状态表上限：正常只有个位数会话，这里只是防泄漏，不是常规淘汰。 */
const MAX_STATES = 500

/**
 * @param {{
 *   settings: object,
 *   probe: (cwd?: string) => { files: number, truncated: boolean, known: boolean },
 *   logger?: object,
 *   now?: () => number,
 *   modes?: { level?: (sessionId?: string) => string },
 * }} options
 */
export function createPolicy({ settings, probe, logger, now = Date.now, modes } = {}) {
  /** @type {Map<string, object>} */
  const states = new Map()
  const clock = typeof now === 'function' ? now : Date.now

  /**
   * 这个会话现在是什么档次。
   *
   * **没有开关存储时按"关闭"处理**（这是生产默认）；测试/嵌入用法可以显式传 `modes`。
   * 返回未知值一律当 `off`——默认关是安全方向。
   */
  function levelOf(sessionId) {
    if (modes === undefined) return DEFAULT_LEVEL
    try {
      const value = typeof modes.level === 'function' ? modes.level(sessionId) : undefined
      return value === 'speed' || value === 'rush' ? value : 'off'
    } catch {
      return 'off'
    }
  }

  /** 一轮的状态；懒建与 beginTurn 共用（避免两处字段漂移）。 */
  const freshState = (cwd) => ({
    turn: -1,
    cwd,
    files: 0,
    truncated: false,
    big: false,
    strict: settings.mode === 'always',
    reads: 0,
    calls: 0,
    dispatched: 0,
    denials: 0,
    startedAt: clock(),
    long: false,
    longDenialShown: false,
    batchDenials: 0,
    // 读预算只拒一次：独立标志，避免"超预算就次次拒"把 maxDenials 吃光。
    budgetDenialShown: false,
    // 写锁的独立计数：不占用读的 denials 额度。
    writeDenials: 0,
    // 懒建：没收到 turn/start 的会话；lastCallAt 用于"空闲即开新轮"。
    lazy: false,
    lastCallAt: 0,
  })

  /**
   * 一轮开头清零：`beginTurn`（收到 turn/start）与懒建的"空闲即开新轮"共用，
   * 免得两处字段漂移。只清"每轮"字段，不动 cwd / files / big / turn。
   */
  function resetTurn(state) {
    state.reads = 0
    state.calls = 0
    state.dispatched = 0
    state.denials = 0
    state.long = false
    state.longDenialShown = false
    state.batchDenials = 0
    state.budgetDenialShown = false
    state.writeDenials = 0
    state.startedAt = clock()
    state.strict = settings.mode === 'always'
  }

  function stateOf(sessionId, cwdHint) {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    let state = states.get(sessionId)
    if (state !== undefined) return state
    if (states.size >= MAX_STATES) {
      const oldest = states.keys().next().value
      if (oldest !== undefined) states.delete(oldest)
    }
    state = freshState(undefined)
    states.set(sessionId, state)
    // 懒建（没等到 turn/start）：记下来源与这次调用的时刻，"空闲即开新轮"靠它判。
    state.lazy = true
    state.lastCallAt = clock()
    // 懒建时顺手探一次规模：`turn/start` 没触发（IM / 远程工作区等）也要管。
    if (typeof cwdHint === 'string' && cwdHint.trim()) applyScale(state, cwdHint, levelOf(sessionId))
    return state
  }

  /** 数一次工作区规模并落进 state（探测失败按小活处理）。 */
  function applyScale(state, cwd, level) {
    try {
      const levelSettings = settingsForLevel(settings, level)
      const scale = probe(cwd)
      state.cwd = cwd
      state.files = scale.files
      state.truncated = scale.truncated
      state.big = scale.known && scale.files >= (levelSettings?.bigFileCount ?? Number.POSITIVE_INFINITY)
    } catch (error) {
      logger?.warn?.(`delegate: 规模探针失败（按小活处理）：${describe(error)}`)
      state.big = false
    }
  }

  /**
   * 每轮开头重算规模、清零计数。由 `turn/start` 驱动（不阻塞任何步骤）。
   */
  function beginTurn({ sessionId, cwd, turn } = {}) {
    try {
      const level = levelOf(sessionId)
      // 关闭档连规模都不探（省一次目录遍历），顺手丢掉它的状态。
      if (level === 'off') {
        if (typeof sessionId === 'string') states.delete(sessionId)
        return
      }
      const state = stateOf(sessionId, cwd)
      if (state === undefined) return
      if (Number.isFinite(turn)) state.turn = turn
      if (typeof cwd === 'string' && cwd.trim()) state.cwd = cwd
      resetTurn(state)
      if (state.cwd) applyScale(state, state.cwd, level)
      if (state.big || state.strict) logJudgement(state, 0, level)
    } catch (error) {
      logger?.warn?.(`delegate: 规模判定失败（本轮按小活处理）：${describe(error)}`)
    }
  }

  function logJudgement(state, elapsed, level) {
    const levelSettings = settingsForLevel(settings, level)
    logger?.info?.(
      `delegate: 会话判定为"该拆"（档次 ${levelSettings?.label ?? level}；${state.files} 个文件 / 阈值 ${levelSettings?.bigFileCount}；` +
      `${state.truncated ? '，探测已截断' : ''}；已跑 ${formatDuration(elapsed)}；` +
      `${state.calls} 次工具调用；已派 ${state.dispatched} 个，目标 ≥${levelSettings?.minSubagents}）`,
    )
  }

  /**
   * 调用点决策：返回字符串 = 拒绝这次调用（模型可见的理由）；返回 undefined = 放行。
   * @param {string | undefined} sessionId
   * @param {object} exec
   * @param {{ cwd?: string }} [hint] 懒建状态时用来探规模
   */
  function decide(sessionId, exec, hint = {}) {
    try {
      const name = toolNameOf(exec)
      if (!name) return undefined

      // **档次（默认关闭）**：关着的会话里本插件等于不存在——不计数、不判定、不拒绝。
      const level = levelOf(sessionId)
      const active = settingsForLevel(settings, level)
      if (active === undefined) return undefined

      const state = stateOf(sessionId, hint?.cwd)
      if (state === undefined) return undefined

      // 懒建会话（拿不到 turn/start）：距上次调用超过阈值就当作新的一轮。
      // 否则 denials/long/startedAt 只增不减 → 拒够次数后终身放行、解释段还会报假时长。
      if (state.lazy) {
        const idle = Math.max(0, clock() - state.lastCallAt)
        if (settings.lazyTurnGapMs > 0 && idle >= settings.lazyTurnGapMs) {
          resetTurn(state)
          state.lazy = true
        }
      }
      state.lastCallAt = clock()

      // 记账：每次调用都算一次（含被拒的），它反映"这活已经做到多深"。
      state.calls += 1
      const elapsed = Math.max(0, clock() - state.startedAt)
      if (!state.long && isLong(active, state.calls, elapsed)) {
        state.long = true
        logJudgement(state, elapsed, level)
      }

      // 派活类：计数即放行（**永远别拦"派人"本身**）。
      //
      // 这是委派死锁的逃生舱：`subagent` / `subagent_fork` 必须先于下面所有拒绝分支
      // 放行。删掉/挪到拒绝逻辑之后，主智能体在大活里既不能改文件也不能派人，
      // 整个会话只能空转（2026-10-30 真机事故的形态，见 设计文档 第十一节）。
      if (DELEGATE_TOOLS.includes(name)) {
        // 一次 workflow 编排等于批量派活，按该档的并行度下限计入（恒 ≥1）。
        state.dispatched += name === 'workflow' ? active.minSubagents : 1
        return undefined
      }

      // 只读观察类：看子智能体状态永远放行，且**不计入** dispatched
      // （"看一眼"不等于"派了活"，不能拿它凑并行度下限）。
      if (OBSERVE_TOOLS.includes(name)) return undefined

      const needSplit = state.big || state.long || state.strict

      // 写：该拆且（大工程 / always / 长活也禁写）→ 拒，但只拒 `maxWriteDenials` 次。
      // 写锁有独立计数：既不占用读的 maxDenials，也不会把 edit/write 永久锁死。
      if (needSplit && WRITE_TOOLS.includes(name) && (state.big || state.strict || settings.writeLockOnLong)) {
        if (state.writeDenials < settings.maxWriteDenials) {
          state.writeDenials += 1
          return writeReason(state, active, name, elapsed)
        }
        return undefined
      }

      if (READ_TOOLS.includes(name)) {
        // ① 长活到点、一次没派：只拒一次，带时长与调用次数。
        if (state.long && state.dispatched === 0 && !state.longDenialShown && mayDeny(state)) {
          state.longDenialShown = true
          state.denials += 1
          return longReason(state, active, name, elapsed)
        }
        // ② 大工程、一次没派：超过读预算**只拒一次**（否则每次都拒，把 maxDenials 吃光，
        //    后面的 ① 与 ③ 就永远没机会说话了）。只有放行的读才计入 reads。
        if (state.big && state.dispatched === 0) {
          if (state.reads >= active.readBudget && !state.budgetDenialShown && mayDeny(state)) {
            state.budgetDenialShown = true
            state.denials += 1
            return readReason(state, active, name, elapsed)
          }
          state.reads += 1
          return undefined
        }
        // ③ 已经在派，但不够多（少于该档下限）：拒一次，要求补齐并发度。
        if (needSplit && state.dispatched > 0 && state.dispatched < active.minSubagents) {
          if (state.batchDenials < active.minBatchDenials && mayDeny(state)) {
            state.batchDenials += 1
            state.denials += 1
            return batchReason(state, active, name)
          }
        }
        if (state.dispatched === 0) state.reads += 1
        return undefined
      }

      return undefined
    } catch {
      // 决策失败绝不能让工具调用崩：放行。
      return undefined
    }
  }

  const mayDeny = (state) => state.denials < settings.maxDenials

  function isLong(levelSettings, calls, elapsed) {
    if (levelSettings.longRunMs > 0 && elapsed >= levelSettings.longRunMs) return true
    if (levelSettings.longCalls > 0 && calls >= levelSettings.longCalls) return true
    return false
  }

  /**
   * 解释段正文：**同一会话、同一档内必须逐字节稳定**（它在 system prompt 里，变了就打断前缀缓存）。
   *
   * 所以这里只返回该档配置里的静态文案：不读 state、不看会话大小、不做任何 replace。
   * 唯一的变量是**档次**：关着返回空串（宿主过滤掉这一段），加速/加急各有一份静态文案。
   * 档次只在人切档时才变，所以缓存最多在"切档那一次"失效一次。
   */
  function noticeText(sessionId) {
    return noticeTextFor(settings, levelOf(sessionId))
  }

  function forget(sessionId) {
    if (typeof sessionId === 'string') states.delete(sessionId)
  }

  return { beginTurn, decide, noticeText, forget, stateOf, levelOf, size: () => states.size }

  // ───────── 拒绝理由（模型可见，带具体数字） ─────────

  function bandHint(active) {
    const [low, high] = active.band ?? [active.minSubagents, active.minSubagents]
    return `${low}–${high} 片`
  }

  function writeReason(state, active, name, elapsed) {
    return (
      `这一轮判为"该拆"（本会话档次：${active.label}）：工作区 **${state.files} 个文件**、本轮已跑 **${formatDuration(elapsed)}**` +
      `（${state.calls} 次工具调用），你没有可用的 \`${name}\`。\n` +
      `改文件请派子智能体：在**同一条**消息里并发 **≥${active.minSubagents}** 个 \`subagent\`（这一档一般 ${bandHint(active)}，` +
      '按任务实际情况拆，别为凑数硬拆），每个负责一批文件（例如按目录分），派完你继续做定位、复核与收尾。\n' +
      '如果你确实只需要改一个文件，至少也把"改"和"复核/测试"拆成两片发出去——但不要自己动手。'
    )
  }

  function longReason(state, active, name, elapsed) {
    return (
      `停一下：本轮已经跑了 **${formatDuration(elapsed)}**、**${state.calls}** 次工具调用，一次子智能体都没派。\n` +
      `工作区只有 **${state.files}** 个文件（这一档阈值 ${active.bigFileCount}），但**活的长短本身就是拆分的依据**——` +
      `剩下要读的、要查的，现在就该拆成 ${bandHint(active)}：在**同一条**消息里并发 ` +
      `\`subagent\`（至少 ${active.minSubagents} 个），各读一片、只回报结论。\n` +
      `\`${name}\` 这次被拒了。派过之后这一条不再出现；并行度不够会另外提醒。`
    )
  }

  function readReason(state, active, name, elapsed) {
    // 只有放行的读计入 reads，所以这里直接用当前值（不再减去那次被拒的）。
    const readSoFar = state.reads
    return (
      `停一下：本轮你已经自己连读了 **${readSoFar} 个**文件，` +
      `而这个工作区有 **${state.files} 个文件**（这一档阈值 ${active.bigFileCount}），并且你还没派过人。\n` +
      `已跑 ${formatDuration(elapsed)}。\`${name}\` 这次被拒了。别一个一个读——把剩下的拆成 ${bandHint(active)}，` +
      `在**同一条**消息里并发 ≥${active.minSubagents} 个 \`subagent\`，` +
      '让它们各读一片、只回报结论（结论要比原文短得多）。\n' +
      '派过之后读预算自动放开，你可以继续核对细节。'
    )
  }

  function batchReason(state, active, name) {
    const gap = Math.max(0, active.minSubagents - state.dispatched)
    return (
      `你已经派了 **${state.dispatched}** 个。这一档（${active.label}）这一轮的目标是 **≥${active.minSubagents}** 个并发` +
      `（一般 ${bandHint(active)}；在**同一条**消息里一起发出去，不是一个个派）。\n` +
      `剩余的部分还能拆几片？再派 **${gap}** 个；你自己只做定位、复核与收尾。\n` +
      `\`${name}\` 这次被拒；补齐之后读与写都会放开。`
    )
  }
}

/** 工具名：`exec.name` 是宿主在 `ToolNotFoundError(exec.name)` 里用的那个字段；其余是保守兜底。 */
export function toolNameOf(exec) {
  const candidate = exec?.name ?? exec?.toolName ?? exec?.tool?.name ?? exec?.definition?.name
  return typeof candidate === 'string' && candidate ? candidate : undefined
}

/** 毫秒 → 中文可读（`2 分 13 秒` / `48 秒`）。 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms) || 0) / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = Math.floor(total % 60)
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
