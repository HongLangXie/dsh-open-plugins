/**
 * The per-package action ledger: what guard-check did to each third-party package last
 * time, so the next run can back off instead of hammering a broken package.
 *
 * Kept separate from `state.json` (scheduler state) and from the check ledger
 * (`<DSH_HOME>/plugin-guard/ledger.json`, observation baselines): one file, one meaning.
 *
 * Shape:
 *   { version, packages: { [name]: {
 *       lastAction, lastResult, lastAttemptAt, lastError, from, to, reviewedAt, replacedAt
 *   } } }
 */
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises'
import path from 'node:path'

export const ACTIONS_VERSION = 1

export function actionsFile(dshHome) {
  return path.join(dshHome, 'guard-check', 'actions.json')
}

export function emptyActions() {
  return { version: ACTIONS_VERSION, packages: {} }
}

export async function readActions(dshHome) {
  try {
    const raw = await readFile(actionsFile(dshHome), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const shapeOk =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      parsed.packages && typeof parsed.packages === 'object' && !Array.isArray(parsed.packages)
    if (!shapeOk) return emptyActions()
    return { version: ACTIONS_VERSION, packages: parsed.packages }
  } catch {
    return emptyActions()
  }
}

export async function writeActions(dshHome, actions) {
  const file = actionsFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  // pid alone is not unique: two runs in one process (manual run + timer) would collide.
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    await writeFile(tmp, `${JSON.stringify(actions, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Record one attempt. Never mutates the input.
 * @param {{packages: object}} actions current ledger
 * @param {{name: string, action: string, result: 'ok'|'failed'|'rejected', now: Date,
 *          error?: string, from?: string, to?: string}} entry
 */
export function recordAction(actions, { name, action, result, now = new Date(), error = null, from = null, to = null }) {
  if (!name) return actions
  const previous = actions?.packages?.[name] ?? {}
  return {
    version: ACTIONS_VERSION,
    packages: {
      ...(actions?.packages ?? {}),
      [name]: {
        ...previous,
        lastAction: action,
        lastResult: result,
        lastAttemptAt: now.toISOString(),
        lastError: error ? String(error).slice(0, 500) : null,
        // `''` is not "unknown": keep the last version we actually knew about.
        from: from || previous.from || null,
        to: to || previous.to || null,
        ...(action === 'replace' && result === 'ok' ? { replacedAt: now.toISOString() } : {}),
      },
    },
  }
}

/** `true` when this package was replaced recently enough that we should not try again. */
export function replacedWithin(entry, now, days) {
  const at = Date.parse(String(entry?.replacedAt ?? ''))
  const current = now instanceof Date ? now.getTime() : Date.parse(String(now))
  if (!Number.isFinite(at) || !Number.isFinite(current)) return false
  return (current - at) / 86_400_000 < days
}

/** Compact one-line history for the report; `null` when the package was never touched. */
export function describeAction(entry) {
  if (!entry || !entry.lastAction) return null
  const when = entry.lastAttemptAt ? entry.lastAttemptAt.slice(0, 16).replace('T', ' ') : '?'
  const move = entry.from && entry.to ? ` ${entry.from} → ${entry.to}` : ''
  return `${entry.lastAction} ${entry.lastResult}${move}（${when}）${entry.lastError ? `：${entry.lastError}` : ''}`
}
