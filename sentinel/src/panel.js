/**
 * Settings page, host half: expose the incident ledger to the client half as a remote service.
 *
 * The mechanism is the same one `residue` / `git-backup` use (both verified on a real machine):
 *   host:    ctx.typert.register({ package, face: 'host', invocations, model })
 *            ctx.reflect.provide('sentinel', service)
 *   client:  ctx.remote.$mount(REMOTE), then ctx.inject(['remote.sentinel'])
 *
 * The descriptors declared here and `REMOTE` in `client.js` must match one-to-one
 * (id / service / namespace / method / parameter names). Change one side, change the other.
 *
 * This page is **read-only except for `clear`** (design doc section 7): no retry, no steering,
 * no session writes. Everything crossing the boundary is plain JSON where the empty value is
 * `null` — never `undefined`, which would be dropped in the round trip and rejected as
 * "not lossless JSON" (plugin spec section 6).
 */
import { KEEP, createJournal, journalFile, unfinishedFrom } from './journal.js'
import { clearLedger } from './tools.js'

/** Remote namespace: the `NS` in `client.js` must be the same string. */
export const PANEL_NAMESPACE = 'sentinel'

/** Package name: prefix of every descriptor id. */
export const PANEL_PACKAGE = 'dsh-plugin-sentinel'

/** How many incidents one page shows when the client does not ask for a specific size. */
export const DEFAULT_LIMIT = 20

/** Hard ceiling for one page. It equals the ledger ring limit, so "show more" cannot exceed it. */
export const MAX_ITEMS = KEEP

/**
 * Bind a hand-written panel service to the Typert Remote gateway.
 *
 * DSH 0.2.x resolves a Remote receiver as a Cordis Service and then requires it to
 * carry a `typertRemote` binding whose `service` is that very object and whose
 * `serviceKey` / `namespace` name the Remote namespace
 * (`@deepseek-ai/dsh-api-gateway` `lib/index.js`, `validateBinding()` at :1698 and
 * `readBinding()` at :1707, called before the method runs at :1194). Generated
 * services get the binding from `TypertRemoteService`; a plain object handed to
 * `ctx.reflect.provide()` gets nothing, so every call fails with
 * `gateway/binding-invalid` **before** the method runs: the page renders, the
 * button does nothing, and the host never touches the ledger.
 *
 * This is the hand-written equivalent of `bindTypertRemote()`; it stays a plain
 * frozen object because the plugin takes no host package dependency.
 *
 * @param {object} service the object passed to `ctx.reflect.provide()`
 * @param {string} [namespace] Remote namespace; defaults to this plugin's one
 * @returns {object} the same object, now carrying the binding
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/**
 * Host-side invocation descriptors, one-to-one with `REMOTE.descriptors` in `client.js`.
 * @returns {readonly object[]}
 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })

  return Object.freeze([
    descriptor('status', ['request']),
    descriptor('clear', ['request']),
  ])
}

/** Page size asked for by the client, clamped to `[1, MAX_ITEMS]`; junk falls back to default. */
export function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const size = Number(value)
  if (!Number.isFinite(size) || size < 1) return fallback
  return Math.min(Math.floor(size), MAX_ITEMS)
}

/** `journalFile()` throws on a missing DSH_HOME; the page must still render in that case. */
function safeJournalFile(dshHome) {
  try {
    return journalFile(dshHome)
  } catch {
    return null
  }
}

/** Numbers and strings only, with `null` for "not known" — keeps the payload lossless JSON. */
export function statsView(stats) {
  let raw = {}
  try {
    raw = (typeof stats === 'function' ? stats() : stats) ?? {}
  } catch {
    raw = {}
  }
  const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
  return {
    watching: count(raw.watching),
    recorded: count(raw.recorded),
    total: count(raw.total),
    lastEventAt: typeof raw.lastEventAt === 'string' ? raw.lastEventAt : null,
    stallMs: count(raw.stallMs),
  }
}

/** One ledger row reduced to what the page shows; every field is present, `null` when unknown. */
function incidentView(incident) {
  const turn = Number(incident?.turn)
  return {
    at: typeof incident?.at === 'string' ? incident.at : null,
    kind: typeof incident?.kind === 'string' ? incident.kind : 'unknown',
    severity: incident?.severity === 'high' ? 'high' : 'medium',
    sessionId: incident?.sessionId === undefined || incident?.sessionId === null ? null : String(incident.sessionId),
    turn: Number.isFinite(turn) ? turn : null,
    detail: typeof incident?.detail === 'string' ? incident.detail : '',
  }
}

/**
 * Build the panel service. Every method returns an **envelope**: `{ ok: true, value }` or
 * `{ ok: false, error: { code, message } }`. The client `unwrap()` only knows that shape, so an
 * exception must never cross the boundary — it would surface there as "unknown error".
 *
 * @param {object} deps
 * @param {string} [deps.dshHome]
 * @param {object} [deps.journal] the live ledger used by the tools (injectable for tests)
 * @param {() => object} [deps.stats] process-local counters from `index.js`
 */
export function createPanelService({ dshHome, journal, stats } = {}) {
  const ledger = journal ?? createJournal({ dshHome })

  const guard = (code, run) => async (...args) => {
    try {
      return await run(...args)
    } catch (error) {
      return { ok: false, error: { code: `${code}-failed`, message: String(error?.message ?? error) } }
    }
  }

  /** Read-only: the newest `limit` incidents plus how much is left behind them. */
  const status = guard('status', async (request) => {
    const limit = clampLimit(request?.limit)
    // One read of the whole ledger (at most KEEP rows): it gives both the page and the exact
    // truncation count without a second round trip.
    const all = await ledger.list({ limit: MAX_ITEMS })
    const rows = Array.isArray(all) ? all : []
    const items = rows.slice(0, limit).map(incidentView)
    return {
      ok: true,
      value: {
        items,
        shown: items.length,
        total: rows.length,
        truncated: rows.length - items.length,
        limit,
        maxItems: MAX_ITEMS,
        unfinished: unfinishedFrom(rows).length,
        keep: KEEP,
        journalFile: safeJournalFile(dshHome),
        stats: statsView(stats),
        generatedAt: new Date().toISOString(),
      },
    }
  })

  /**
   * The one write action. It calls `clearLedger()` — **the same backend logic the
   * `sentinel_clear` tool runs**, not a second implementation — so the `confirm` gate behaves
   * identically on both paths.
   */
  const clear = guard('clear', async (request) => {
    const result = await clearLedger({ journal: ledger, stats }, request)
    return {
      ok: true,
      value: {
        cleared: result?.details?.cleared === true,
        message: String(result?.summary ?? ''),
      },
    }
  })

  return { status, clear }
}

/**
 * Register the page: declare the interface first, then provide the implementation.
 *
 * `typert` is optional (`ctx.inject(['typert'], ...)`, not in the plugin-level `inject`):
 * it only exists in profiles with a Web UI, while watching itself does not depend on a page
 * (plugin spec section 5).
 */
export function registerPanel(ctx, { dshHome, journal, stats } = {}) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'sentinel: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindPanelService()).
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ dshHome, journal, stats })))
    ctx.logger?.info?.('sentinel: 设置页服务已挂载（remote.sentinel）')
  })
}
