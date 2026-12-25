/**
 * The "already injected" ledger: `<DSH_HOME>/charter/seen.json`.
 *
 * Why it has to live on disk: the promise is **one injection per session**, and it must survive a
 * host restart ("重启不重复"). An in-process `Set` alone would inject again after every restart.
 *
 * Three rules (same discipline as the sentinel journal):
 *   1. one entry per session id — the entry IS the claim;
 *   2. at most `KEEP` entries, oldest dropped first, so the file cannot grow forever;
 *   3. **never throw**: a broken or missing file means "no entries", not "crash the host".
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** How many sessions are remembered (ring). */
export const KEEP = 200

/** Ledger path. */
export function ledgerFile(dshHome) {
  return path.join(dshHome, 'charter', 'seen.json')
}

/**
 * Read the ledger. Any problem yields an empty ledger (**never throws**).
 * @returns {Promise<{ version: number, sessions: Record<string, object> }>}
 */
export async function readLedger(dshHome) {
  try {
    const parsed = JSON.parse(await readFile(ledgerFile(dshHome), 'utf8'))
    const raw = parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
    const sessions = {}
    for (const [id, entry] of Object.entries(raw)) {
      if (typeof id !== 'string' || !id) continue
      if (!entry || typeof entry !== 'object') continue
      sessions[id] = entry
    }
    return { version: 1, sessions }
  } catch {
    return { version: 1, sessions: {} }
  }
}

/** Atomic write (`.tmp` then rename) so a half-written file is never read back. */
export async function writeLedger(dshHome, sessions) {
  const file = ledgerFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  const payload = { version: 1, sessions: sessions ?? {} }
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
  return payload
}

/**
 * The ledger handle used by the plugin: one lazy load, serialized writes.
 * @param {{ dshHome: string }} options
 */
export function createLedger({ dshHome } = {}) {
  /** @type {Record<string, object>} */
  let sessions = {}
  let loaded = false
  let writeChain = Promise.resolve()

  async function load() {
    if (loaded) return
    sessions = (await readLedger(dshHome)).sessions
    loaded = true
  }

  /** Has this session already had its one injection (or its one failed attempt)? */
  async function has(sessionId) {
    await load()
    return Boolean(sessions[String(sessionId)])
  }

  /** Remember one session. Returns whether the write really landed. */
  async function mark(sessionId, entry = {}) {
    await load()
    const id = String(sessionId)
    sessions[id] = { at: new Date().toISOString(), ...entry }
    const ids = Object.keys(sessions)
    if (ids.length > KEEP) {
      const byTime = ids.slice().sort((a, b) => String(sessions[a]?.at ?? '').localeCompare(String(sessions[b]?.at ?? '')))
      for (const old of byTime.slice(0, ids.length - KEEP)) delete sessions[old]
    }
    // The chain never rejects: a failed write must not poison later writes.
    const attempt = writeChain.then(() => writeLedger(dshHome, sessions))
    writeChain = attempt.catch(() => {})
    try {
      await attempt
      return true
    } catch {
      return false
    }
  }

  /** Read-only snapshot, newest first. */
  async function list({ limit = KEEP } = {}) {
    await load()
    return Object.entries(sessions)
      .map(([id, entry]) => ({ sessionId: id, ...entry }))
      .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
      .slice(0, limit)
  }

  /** Drop everything (memory and disk). */
  async function clear() {
    sessions = {}
    loaded = true
    const attempt = writeChain.then(() => writeLedger(dshHome, {}))
    writeChain = attempt.catch(() => {})
    try {
      await attempt
      return true
    } catch {
      return false
    }
  }

  return { has, mark, list, clear, load }
}
