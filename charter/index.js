/**
 * dsh-plugin-charter — host-side entry.
 *
 * **The constitution as a mechanism, not as a document.**
 * A document is only read if someone feels like reading it; a plugin running inside the host always
 * gets its turn. So charter does exactly one thing: when a session starts working, it checks the
 * workspace read-only and puts **every violation** into that session — once per session, no per-run
 * cap by default (`cap: 0`), and **never** for a subagent session.
 * **A clean report is silent by default** (`injectWhenClean: false`, 2026-11-02): a passing check is
 * only recorded in the ledger, never queued into the session.
 *
 * Design: `docs/设计/charter强制规范.md`. Rules of the road:
 *   - **observe only** — charter never deletes a file, never edits configuration, never commits
 *     (AGENTS.md 铁律 3). Violations are reported; fixing them is the human's / the agent's job.
 *   - **never harmful** — every failure is caught and logged; a broken self-check must not be able to
 *     damage the session it is inspecting.
 *   - **bounded** (原则 7): one injection per session (on-disk ledger), an optional `cap` per host
 *     run (`0` = off), one check per session, a hard timeout on `pnpm run check`.
 *
 * Zero dependencies, no build step: source is the artifact (插件规范 第一节).
 */

import { resolveDshHome } from './src/home.js'
import { createLedger } from './src/ledger.js'
import { createRunState, normalizeSettings, runCharterForSession } from './src/run.js'

export const name = 'charter'

/**
 * No hard dependency on any host service. `agents` (needed to hand the message to the session) is a
 * **soft** dependency read at event time via `ctx.get('agents')` — without it the self-check simply
 * reports "could not deliver" instead of the plugin failing to load (插件规范 第五节第 2 条).
 */
export const inject = []

/**
 * What counts as "this session started working".
 *
 * Both types come from the host's real-time event feed and are already used elsewhere in this repo:
 * `turn/start` (a turn begins) and `user/message` (a user message was appended). Two spellings on
 * purpose: if one of them ever changes shape, charter still fires instead of going silently dead.
 * The ledger — not the event type — is what guarantees "once per session".
 */
export const START_EVENTS = new Set(['turn/start', 'user/message'])

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('charter: 已关闭（配置 enabled: false）')
    return
  }

  const dshHome = resolveDshHome()
  const ledger = createLedger({ dshHome })
  const state = createRunState()

  ctx.effect(() => {
    const dispose = ctx.on('session/event', (session, event) => {
      if (!START_EVENTS.has(event?.type)) return
      const sessionId = typeof session?.id === 'string' && session.id ? session.id : session?.header?.id
      if (typeof sessionId !== 'string' || !sessionId) return
      // Fire and forget: the session must never wait for (or be disturbed by) the self-check.
      void Promise.resolve()
        .then(() => runCharterForSession({
          sessionId,
          session,
          agents: service(ctx, 'agents'),
          ledger,
          state,
          settings,
          logger: ctx.logger,
        }))
        .catch((error) => ctx.logger?.warn?.(`charter: 自检异常（已忽略，不影响会话）：${String(error?.message ?? error)}`))
    })
    return () => {
      try {
        dispose?.()
      } catch {
        // Unloading cleanup is best effort.
      }
    }
  }, 'charter: 会话开工自检')

  ctx.logger?.info?.(
    `charter: 已启用（每会话最多注入 1 条、每次开机 ${settings.cap > 0 ? `最多 ${settings.cap} 条` : '不限条数'}；` +
    `合格${settings.injectWhenClean ? '也注入' : '不注入'}；` +
    `check 上限 ${settings.checkTimeoutMs} ms，runCheck=${settings.runCheck}）`,
  )
}

/** Reading a service that was not declared in `inject` must not throw (插件规范 第五节). */
function service(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}
