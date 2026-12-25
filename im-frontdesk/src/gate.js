/**
 * Hard gate for IM sessions: the first tool calls of a turn are refused until
 * the model has said one sentence to the user.
 *
 * Why a call-site gate (`tools.guard`) and not more prompt text: a system-prompt
 * section only raises the probability of "acknowledge first". The real channel
 * showed the model reading that section and still issuing tool call after tool
 * call for 60 seconds without one visible word. `tools.guard` makes the rule
 * mechanical — the callback's return value **is** the rejection reason, and the
 * model sees it as a failed tool call.
 *
 * Three properties that must hold:
 *   1. bounded — at most `MAX_DENIALS_PER_TURN` denials per turn, then the gate
 *      opens by itself; getting this wrong would wedge an IM session for good;
 *   2. scoped — only top-level IM sessions (`im:` id, not a subagent); a
 *      subagent that cannot call tools is a broken delegation chain;
 *   3. never throws — a missing service, a missing `tools.guard`, a hostile
 *      `exec` all degrade to "allow", with at most one warn line each.
 *
 * Design note: `设计文档`, section 硬闸门.
 */
import { IM_SESSION_PREFIX, isDelegated } from './detect.js'

/** Denials per turn before the gate opens by itself. */
export const MAX_DENIALS_PER_TURN = 2

/** Model-visible rejection reason: short, and it says what to do instead. */
export const DENY_REASON =
  'IM 渠道：先给用户回一句（1–2 句，说明你理解的任务和准备怎么做），再调用工具。'

/** Hard cap on tracked sessions: a leak guard, not regular eviction. */
const MAX_STATES = 500

/**
 * @param {{ logger?: object }} [options]
 * @returns {{
 *   install: (agent: object) => unknown,
 *   uninstall: (agent: object) => void,
 *   onEvent: (session: object, event: object) => void,
 *   decide: (exec: object, fallbackSessionId?: string) => string | undefined,
 *   forget: (sessionId: string) => void,
 *   stateOf: (sessionId: string) => object | undefined,
 *   disposeAll: () => void,
 *   installedCount: () => number,
 *   size: () => number,
 * }}
 */
export function createGate({ logger } = {}) {
  /** @type {Map<string, object>} per-session turn state */
  const states = new Map()
  /** @type {Map<object, { fiber?: object, sessionId: string }>} */
  const installed = new Map()
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      logger?.warn?.(`im-frontdesk: ${message}`)
    } catch {
      // A failing logger must not break the gate.
    }
  }

  // ───────── turn state ─────────

  function freshState(sessionId) {
    return {
      sessionId,
      /** `event.data.turn` when the host provides it, else a local counter. */
      turnKey: null,
      /** Local counter behind `turnKey` for hosts that omit `turn`. */
      seq: 0,
      /** Denials already spent in this turn (the hard cap is enforced in decide). */
      denied: 0,
      /** True once an `assistant/message` carrying text happened this turn. */
      spoken: false,
      /** True once a `turn/start` marked this turn (see the `user/message` case). */
      startedByTurnStart: false,
    }
  }

  function stateOf(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    const existing = states.get(sessionId)
    if (existing !== undefined) return existing
    if (states.size >= MAX_STATES) {
      const oldest = states.keys().next().value
      if (oldest !== undefined) states.delete(oldest)
    }
    const state = freshState(sessionId)
    states.set(sessionId, state)
    return state
  }

  function beginTurn(state, { turn, byTurnStart }) {
    state.seq += 1
    state.turnKey = Number.isFinite(turn) ? turn : state.seq
    state.denied = 0
    state.spoken = false
    state.startedByTurnStart = byTurnStart === true
  }

  // ───────── session/event ─────────

  /**
   * Feed one `session/event`. Only three types matter; everything else, every
   * non-IM session and every malformed payload is ignored. Never throws — a
   * throwing listener would fail the turn it was called from.
   *
   * @param {object} session the session the event belongs to
   * @param {object} event `{ type, seq, time, data }`
   */
  function onEvent(session, event) {
    try {
      const type = event?.type
      if (type !== 'turn/start' && type !== 'user/message' && type !== 'assistant/message') return
      const sessionId = imSessionId(session)
      if (!sessionId) return
      const state = stateOf(sessionId)
      if (state === undefined) return

      if (type === 'turn/start') {
        beginTurn(state, { turn: event?.data?.turn, byTurnStart: true })
        return
      }

      if (type === 'user/message') {
        // A cold-resumed IM session may append the user message without a
        // `turn/start`; without this reset the counters of the previous turn
        // would stick. A user message that belongs to a turn already started by
        // `turn/start` must not clear the denial count.
        if (!state.startedByTurnStart) beginTurn(state, { byTurnStart: false })
        return
      }

      if (hasSpokenText(event?.data?.message)) state.spoken = true
    } catch {
      // Observation must never fail the turn.
    }
  }

  // ───────── call-site decision ─────────

  /**
   * Return a string = reject this call (the model sees it); `undefined` = allow.
   *
   * @param {object} exec the tool exec object handed to `tools.guard`
   * @param {string} [fallbackSessionId] the session the guard was installed for,
   *   used only when `exec` carries no agent (the guard is already scoped, so
   *   the fallback is an IM session by construction)
   * @returns {string | undefined}
   */
  function decide(exec, fallbackSessionId) {
    try {
      const context = contextOf(exec)
      const sessionId = imSessionId(context?.session) || imIdOf(fallbackSessionId)
      if (!sessionId) return undefined
      // Subagents must never be blocked: a delegation chain that cannot call
      // tools is worse than a chatty front desk.
      if (context !== undefined && isDelegated(context)) return undefined

      const state = stateOf(sessionId)
      if (state === undefined) return undefined
      if (state.spoken) return undefined
      if (state.denied >= MAX_DENIALS_PER_TURN) return undefined

      state.denied += 1
      return DENY_REASON
    } catch {
      // Deciding must never fail a tool call: allow it.
      return undefined
    }
  }

  // ───────── install / uninstall ─────────

  /**
   * Install the gate in this agent's own scope. Returns the injected Fiber, so
   * the caller on the serial `agent/created` event can (and must) await it.
   *
   * @param {object} agent
   * @returns {unknown} the Fiber, or undefined when nothing was installed
   */
  function install(agent) {
    try {
      if (!agent || typeof agent !== 'object') return undefined
      const existing = installed.get(agent)
      if (existing !== undefined) return existing.fiber

      // IM only, and top-level only: `im:` id + not a subagent.
      const sessionId = imSessionId(agent.session)
      if (!sessionId) return undefined
      if (isDelegated(agent)) return undefined

      const agentCtx = agent.ctx
      if (!agentCtx || typeof agentCtx.inject !== 'function') {
        warnOnce('no-agent-ctx', `拿不到 agent 作用域上下文（${sessionId}），本次不装硬闸门`)
        return undefined
      }

      let fiber
      try {
        fiber = agentCtx.inject(['tools'], (scoped) => {
          const tools = scoped?.tools
          if (!tools || typeof tools.guard !== 'function') {
            warnOnce('no-guard', '宿主没有提供 tools.guard()，本次不装硬闸门（放行，不影响会话）')
            return undefined
          }
          try {
            tools.guard((exec) => decide(exec, sessionId))
          } catch (error) {
            warnOnce('guard-failed', `注册硬闸门失败（放行）：${describe(error)}`)
          }
          return undefined
        })
      } catch (error) {
        warnOnce('inject-failed', `作用域注入失败（本次不装硬闸门）：${describe(error)}`)
        return undefined
      }

      installed.set(agent, { fiber, sessionId })
      return fiber
    } catch {
      // Installing must never fail agent creation.
      return undefined
    }
  }

  function uninstall(agent) {
    const entry = installed.get(agent)
    if (entry === undefined) return
    installed.delete(agent)
    forget(entry.sessionId)

    let result
    try {
      result = entry.fiber?.dispose?.()
    } catch (error) {
      warnOnce('dispose-failed', `释放硬闸门失败：${describe(error)}`)
      return
    }
    // A promise-returning dispose is not awaited on purpose: `agent/disposed`
    // is not serial, and a rejection would be an unhandled rejection.
    if (result && typeof result.then === 'function') {
      result.then(undefined, (error) => warnOnce('dispose-failed', `释放硬闸门失败：${describe(error)}`))
    }
  }

  function forget(sessionId) {
    if (typeof sessionId === 'string') states.delete(sessionId)
  }

  function disposeAll() {
    for (const agent of [...installed.keys()]) uninstall(agent)
    states.clear()
  }

  return {
    install,
    uninstall,
    onEvent,
    decide,
    forget,
    stateOf,
    disposeAll,
    installedCount: () => installed.size,
    size: () => states.size,
  }
}

/** The `im:` session id out of a session object, or '' when it is not IM. */
function imSessionId(session) {
  if (!session || typeof session !== 'object') return ''
  const header = session.header
  const candidates = [session.id, header && typeof header === 'object' ? header.id : undefined]
  for (const id of candidates) {
    if (imIdOf(id)) return id
  }
  return ''
}

/** Normalize an id candidate to a non-empty `im:` string, else ''. */
function imIdOf(id) {
  return typeof id === 'string' && id.startsWith(IM_SESSION_PREFIX) ? id : ''
}

/**
 * Turn a `tools.guard` exec into an agent-or-session context.
 * `exec.agent` is the documented shape; a bare `exec.session` is accepted too.
 */
function contextOf(exec) {
  if (!exec || typeof exec !== 'object') return undefined
  const agent = exec.agent
  if (agent && typeof agent === 'object') return agent
  const session = exec.session
  if (session && typeof session === 'object') return { session }
  return undefined
}

/**
 * True when this assistant message carries visible text: `content` is a string,
 * or holds a part `{ type: 'text', text: '...' }` with non-blank text.
 * Tool-call-only messages must not count as "the model spoke".
 */
function hasSpokenText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim() !== ''
  if (!Array.isArray(content)) return false
  for (const part of content) {
    if (!part || typeof part !== 'object' || part.type !== 'text') continue
    if (typeof part.text === 'string' && part.text.trim() !== '') return true
  }
  return false
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
