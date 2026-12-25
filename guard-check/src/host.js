/**
 * Adapter over the host services this plugin needs. Everything is a soft dependency:
 * the plugin must still load (and its tool must still answer) when one of them is absent,
 * so every function here returns a plain result object instead of throwing at load time.
 *
 * Talks to three host services by their cordis names:
 *   pluginManager        — listBundles / listVersions / updateBundle / removeBundle / installBundle
 *   sessionController    — create / prompt / wait / rename
 *   workspaceController  — follow / archiveSession
 */

/** Soft-dependency read: never throws, never relies on `ctx.foo` property access. */
export function service(ctx, key) {
  if (typeof ctx?.get !== 'function') return null
  try {
    return ctx.get(key) ?? null
  } catch {
    return null
  }
}

/** Bundles the host knows about, keyed by package name. */
export async function listBundles(pm) {
  if (!pm || typeof pm.listBundles !== 'function') return null
  const rows = await pm.listBundles()
  const map = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.name) map.set(row.name, row)
  }
  return map
}

function rowOf(map, name) {
  return map instanceof Map ? map.get(name) ?? null : null
}

/**
 * The newest version the host is willing to install: it must still be a bundle and must
 * accept the running DSH version. The host does that check itself, so we reuse it instead
 * of comparing npm tags on our own (a "latest" that refuses to load is not an update).
 *
 * @returns {Promise<{status: 'ok'|'refused'|'unavailable', version?: string,
 *   registry?: string, reason?: string, versions?: Array<object>}>}
 */
export async function latestCompatible(pm, name) {
  if (!pm || typeof pm.listVersions !== 'function') return { status: 'unavailable', reason: '宿主没有 pluginManager.listVersions' }
  let listing
  try {
    listing = await pm.listVersions(name, undefined, AbortSignal.timeout?.(30_000))
  } catch (error) {
    return { status: 'refused', reason: String(error?.message ?? error) }
  }
  if (!listing || listing.status !== 'listed') {
    return { status: 'refused', reason: listing?.reason ?? listing?.problem ?? '宿主拒绝列出可升级版本' }
  }
  const versions = Array.isArray(listing.versions) ? listing.versions : []
  // listVersions returns newest first and already filtered to > installed.
  const usable = versions.find((v) => v?.bundle !== false && !v?.incompatible)
  if (!usable) {
    return { status: 'refused', reason: '没有既可用又兼容当前 DSH 的新版本', versions }
  }
  return { status: 'ok', version: usable.version, registry: listing.registry, versions }
}

/** Ask the host to replace an installed registry bundle with `version`. */
export async function applyUpdate(pm, name, version, { requestId } = {}) {
  if (!pm || typeof pm.updateBundle !== 'function') return { ok: false, error: '宿主没有 pluginManager.updateBundle' }
  try {
    // `requestId` is what lets the host report progress and accept a cancellation; without
    // it a slow install is a silent black box.
    const answer = await pm.updateBundle(name, version, requestId ? { requestId } : undefined)
    const result = answer?.result ?? null
    const ok = Boolean(result) && result.changed !== false && result.application !== 'failed' && result.application !== 'cancelled'
    return {
      ok,
      from: answer?.from ?? null,
      to: answer?.to ?? version,
      step: answer?.step ?? null,
      application: result?.application ?? null,
      error: ok ? null : (result?.error?.message ?? result?.error?.code ?? '宿主未报告成功'),
      restore: answer?.restore ?? null,
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * Put an older version back after a failed post-install check.
 * The host refuses `installBundle` for a name already in the profile, so this removes the
 * package first and reinstalls the exact previous version. The bundle is disabled while
 * that happens, restored to its original `enabled` flag afterwards.
 */
export async function rollback(pm, name, fromVersion, enabled = true) {
  if (!pm || typeof pm.removeBundle !== 'function' || typeof pm.installBundle !== 'function') {
    return { ok: false, error: '宿主没有 removeBundle / installBundle，无法自动回滚' }
  }
  try {
    await pm.removeBundle(name)
    const result = await pm.installBundle(`${name}@${fromVersion}`, { saveExact: true, enabled })
    const ok = result?.application !== 'failed' && result?.application !== 'cancelled' && result?.changed !== false
    return { ok, error: ok ? null : (result?.error?.message ?? '重装旧版未成功') }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * Block until a session is idle. Prefers the host's `wait` (event based, reports why it
 * stopped) and falls back to polling `list` on hosts that do not expose it.
 * @returns {Promise<{idle: boolean, reason: string}>}
 */
export async function waitSessionIdle(controller, sessionId, timeoutMs = 600_000, { pollMs = 5000 } = {}) {
  if (!controller || !sessionId) return { idle: false, reason: 'no-session' }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 600_000
  if (typeof controller.wait === 'function') {
    try {
      // The host methods take the cancellation signal as their last positional argument and
      // call `signal.throwIfAborted()` inside; omitting it throws "reading 'throwIfAborted'".
      // The signal must outlive the wait, so it carries the wait's own budget.
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs + 30_000) : undefined
      const answer = await controller.wait({ sessionId, timeoutMs }, signal)
      const reason = answer?.reason ?? 'timeout'
      return { idle: reason === 'idle' || reason === 'input-required', reason }
    } catch (error) {
      // A broken `wait` must not abandon the session: fall back to polling below.
      if (typeof controller.list !== 'function') {
        return { idle: false, reason: `wait 失败且没有 list 可退回：${String(error?.message ?? error)}` }
      }
    }
  }
  if (typeof controller.list !== 'function') return { idle: false, reason: 'no-list' }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const listed = await controller.list({}, AbortSignal.timeout?.(15_000))
      const rows = Array.isArray(listed) ? listed : (listed?.items ?? [])
      const row = rows.find((r) => r?.sessionId === sessionId)
      if (row && row.running === false) return { idle: true, reason: 'idle' }
    } catch {
      // a failed listing is not fatal: keep waiting until the deadline
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  return { idle: false, reason: 'timeout' }
}
