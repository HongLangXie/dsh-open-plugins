/**
 * 判定：**纯函数**。喂事件序列就能测，不用起真宿主。
 *
 * 判据的权威来源是宿主的**实时事件目录**（用 Inspect 逐条核对过，不是猜的）：
 *   `session/event` 的 `event = { type, seq, time, data }`，其中
 *     `turn/start { turn }`、`turn/end { turn, reason }`，
 *     `reason.kind ∈ completed | aborted | blocked | error | max-tokens | interrupted | forked`
 *   `agent/status` 的 `payload = { agent: { id }, status: 'idle' | 'running' }`
 *
 * 设计说明：`设计文档` 第三节。**改判据先改那份文档。**
 */

/** 状态回 idle 时仍开着回合 → "跑一半静默停住"就是这个形状。 */
export const TURN_OPEN_WHILE_IDLE = 'turn-open-while-idle'
/** 回合以失败/中断收尾。 */
export const TURN_ENDED_ERROR = 'turn-ended-error'
/** `agent/error`：连回合位置都没有的失败。 */
export const AGENT_ERROR = 'agent-error'
/** `api-session/error`：agent 在回合之外挂掉。 */
export const API_ERROR = 'api-error'
/** 状态 running 但长时间没有任何事件（"怀疑"而非"断言"）。 */
export const STALLED_RUNNING = 'stalled-running'

/** 每个会话的状态机初值。 */
export function emptySession(sessionId) {
  return {
    sessionId,
    status: 'unknown',
    /** 当前开着的回合号（最后一个 turn/start 没有配对 turn/end 时非 null）。 */
    openTurn: null,
    openSince: null,
    /** 最近一次任何事件的时间（心跳）。 */
    lastEventAt: null,
    lastEventType: null,
    /** 已经报过的"开着回合"的轮号，避免同一轮反复记。 */
    reportedOpenTurn: null,
  }
}

/** 时间戳的容错读取：拿不到就用 now。 */
function timeOf(event, now) {
  const time = event?.time
  return typeof time === 'number' && Number.isFinite(time) ? time : now
}

/**
 * 吃一个 `session/event`。
 * @param {object} state 会话状态（会被替换，不改原对象）
 * @param {object} event `{ type, seq, time, data }`
 * @param {number} now
 * @returns {{ state: object, incidents: object[] }}
 */
export function applySessionEvent(state, event, now) {
  const next = { ...state, lastEventAt: timeOf(event, now), lastEventType: event?.type ?? 'unknown' }
  const incidents = []
  const type = event?.type

  if (type === 'turn/start') {
    const turn = event?.data?.turn
    next.openTurn = typeof turn === 'number' ? turn : null
    next.openSince = next.lastEventAt
    // 新一轮开始 → 上一轮"报过"的记录复位
    next.reportedOpenTurn = next.openTurn === state.reportedOpenTurn ? state.reportedOpenTurn : null
    return { state: next, incidents }
  }

  if (type === 'turn/end') {
    const turn = event?.data?.turn
    const reason = event?.data?.reason ?? {}
    const kind = reason?.kind ?? 'unknown'
    const wasOpen = state.openTurn !== null && (turn === undefined || turn === state.openTurn)
    next.openTurn = null
    next.openSince = null
    next.reportedOpenTurn = null

    // 「人主动打断」不是事故——不能记。否则看护会把用户按停止误报成"agent 挂了"，
    // 使用者很快就会不再信任它（设计文档第三节的排除项）。
    const userAbort = kind === 'aborted' && reason?.reason?.kind === 'user'
    if (!wasOpen || userAbort) return { state: next, incidents }

    if (kind === 'completed' || kind === 'forked' || kind === 'max-tokens') return { state: next, incidents }

    incidents.push({
      kind: TURN_ENDED_ERROR,
      severity: kind === 'error' || kind === 'interrupted' ? 'high' : 'medium',
      sessionId: state.sessionId,
      turn: typeof turn === 'number' ? turn : state.openTurn,
      detail: describeTurnEnd(kind, reason),
    })
    return { state: next, incidents }
  }

  return { state: next, incidents }
}

/** 把 `turn/end` 的 reason 说成人话（**只读已知字段**，形状不对也不抛）。 */
export function describeTurnEnd(kind, reason) {
  if (kind === 'error') {
    const failure = reason?.error
    return `回合以 error 收尾${failure?.code ? `（${failure.code}${failure.status ? ' ' + failure.status : ''}）` : ''}${failure?.message ? '：' + truncate(failure.message) : ''}`
  }
  if (kind === 'aborted') {
    const by = reason?.reason?.kind ?? 'unknown'
    return `回合被中止（原因：${by}）`
  }
  if (kind === 'blocked') return '回合被阻塞（blocked）'
  if (kind === 'interrupted') return '回合被中断（interrupted）——通常意味着进程/回合没能正常收尾'
  return `回合以 ${kind} 收尾`
}

function truncate(text, max = 300) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/**
 * 吃一个 `agent/status`。**这里是"静默停住"的主判据**：
 * 状态回到 idle，但还有一个回合开着（有 `turn/start` 没有 `turn/end`）。
 */
export function applyAgentStatus(state, status, now) {
  const next = { ...state, status: status === 'running' ? 'running' : 'idle' }
  const incidents = []
  if (next.status !== 'idle') return { state: next, incidents }
  if (next.openTurn === null) return { state: next, incidents }
  if (state.reportedOpenTurn === next.openTurn) return { state: next, incidents }

  next.reportedOpenTurn = next.openTurn
  incidents.push({
    kind: TURN_OPEN_WHILE_IDLE,
    severity: 'high',
    sessionId: state.sessionId,
    turn: next.openTurn,
    detail: `状态回到 idle，但回合 ${next.openTurn} 没有 turn/end（最近一个事件：${state.lastEventType ?? '未知'}）`,
  })
  return { state: next, incidents }
}

/** 吃一个 `agent/error` 或 `api-session/error`。 */
export function applyFailure(state, kind, payload) {
  const next = { ...state }
  const incidents = []
  if (kind === AGENT_ERROR) {
    const error = payload?.error
    const message = error?.message ?? error?.code ?? String(error ?? '（没有细节）')
    incidents.push({
      kind: AGENT_ERROR,
      severity: 'high',
      sessionId: state.sessionId,
      turn: typeof payload?.turn === 'number' ? payload.turn : next.openTurn,
      detail: `agent/error（turn ${payload?.turn ?? '?'} step ${payload?.step ?? '?'}）：${truncate(message)}`,
    })
    return { state: next, incidents }
  }
  if (kind === API_ERROR) {
    incidents.push({
      kind: API_ERROR,
      severity: 'high',
      sessionId: state.sessionId,
      turn: next.openTurn,
      detail: `api-session/error：${truncate(payload)}`,
    })
  }
  return { state: next, incidents }
}

/**
 * 心跳体检：状态 `running` 但太久没动静 → 怀疑卡住。
 * 只在**没有别的判定能解释**时才报（它是"怀疑"，不是"断言"）。
 */
export function checkStall(state, now, { stallMs }) {
  const incidents = []
  if (state.status !== 'running') return { incidents }
  if (state.lastEventAt === null) return { incidents }
  const idleFor = now - state.lastEventAt
  if (idleFor < stallMs) return { incidents }
  incidents.push({
    kind: STALLED_RUNNING,
    severity: 'medium',
    sessionId: state.sessionId,
    turn: state.openTurn,
    detail: `状态是 running，但已经 ${Math.round(idleFor / 1000)} 秒没有任何事件（最近一个：${state.lastEventType ?? '未知'}）——可能只是在跑长工具，所以只说"怀疑"`,
  })
  // 报过之后把心跳往后推，避免每次体检都刷一条
  return { incidents, state: { ...state, lastEventAt: now } }
}
