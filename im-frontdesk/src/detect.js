/**
 * Session classification: "is this an IM session?" and "is this a delegated
 * subagent?".
 *
 * Both functions only read the assembly context. Both are total functions:
 * a missing, partial or hostile context (getters that throw, non-objects,
 * numbers, strings) must answer `false`, never throw — they run inside the
 * synchronous system-prompt assembly path of every request.
 */

/** Session ids of IM channels start with this prefix. */
export const IM_SESSION_PREFIX = 'im:'

/**
 * Read the session id out of the assembly context.
 *
 * Primary path is `agent.session.header.id`; some versions only carry `id`
 * directly on the session, so both are tried. Returning '' for anything
 * unexpected keeps the caller's decision "not an IM session".
 *
 * @param {unknown} context
 * @returns {string}
 */
export function readSessionId(context) {
  const session = context?.agent?.session ?? context?.session
  if (!session || typeof session !== 'object') return ''
  const header = session.header
  if (header && typeof header === 'object' && typeof header.id === 'string') return header.id
  return typeof session.id === 'string' ? session.id : ''
}

/**
 * True when this request belongs to an `im:` session.
 *
 * @param {unknown} context
 * @returns {boolean}
 */
export function isImSession(context) {
  try {
    return readSessionId(context).startsWith(IM_SESSION_PREFIX)
  } catch {
    return false
  }
}

/**
 * True when this agent is a subagent spawned by delegation.
 *
 * Two signals are checked because the header fields evolve between versions
 * and one of them going away would silently disable the check:
 *   - `header.origin === 'subagent'`
 *   - `header.delegationDepth > 0`
 *
 * A context without a usable header is treated as "not delegated": giving a
 * top-level agent one extra section is harmless, while wrongly guessing
 * "subagent" would make the front-desk rules vanish for a real IM session.
 *
 * Accepts either the assembly context (`{ agent }`) or a bare agent, so the
 * function is usable from both call sites.
 *
 * @param {unknown} context
 * @returns {boolean}
 */
export function isDelegated(context) {
  try {
    if (!context || typeof context !== 'object') return false
    const agent = 'agent' in context && context.agent && typeof context.agent === 'object'
      ? context.agent
      : context
    const header = agent.session?.header ?? agent.header
    if (!header || typeof header !== 'object') return false
    if (header.origin === 'subagent') return true
    const depth = header.delegationDepth
    return typeof depth === 'number' && Number.isFinite(depth) && depth > 0
  } catch {
    return false
  }
}
