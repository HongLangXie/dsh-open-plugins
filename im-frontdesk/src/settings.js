/**
 * Settings and defaults.
 *
 * Defaults live here, inside the plugin; a profile only writes the diff.
 * Everything is normalized on the way in so that a malformed config can never
 * reach the section registration below.
 */
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * Stable name of the system-prompt section.
 * Registering the same name twice throws, so this string is defined only here.
 * It carries the plugin name so it is recognisable in host logs.
 */
export const SECTION_NAME = 'im-frontdesk:instructions'

/**
 * Default order.
 * 0 is usually the deployment persona, ~10 standing orders, tool guidance from
 * 1000. 20 keeps the front-desk rules right after the persona and before any
 * tool instructions, which is where they read as "how this session behaves".
 */
export const DEFAULT_ORDER = 20

/** Character cap for the body. A guard rail, not regular trimming. */
export const DEFAULT_MAX_CHARS = 6000

/**
 * Resolve `<DSH_HOME>`: `process.env.DSH_HOME` when set, otherwise `~/.dsh`.
 *
 * @param {NodeJS.ProcessEnv} [env] injectable for tests
 * @returns {string} absolute path
 */
export function resolveDshHome(env = process.env) {
  try {
    const raw = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
    if (raw) return path.resolve(raw)
  } catch {
    // A throwing env getter must not break plugin startup; fall through.
  }
  return path.join(homedir(), '.dsh')
}

/**
 * Default body location: `<DSH_HOME>/im-frontdesk/instructions.md`.
 *
 * One file for every workspace and every IM channel: that is the point of
 * keeping the text on disk — the user edits one file, not one file per repo.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute path
 */
export function defaultInstructionsFile(env = process.env) {
  return path.join(resolveDshHome(env), 'im-frontdesk', 'instructions.md')
}

/**
 * @param {unknown} value `instructionsFile` from the profile
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute path
 */
export function resolveInstructionsFile(value, env = process.env) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return defaultInstructionsFile(env)
  return path.resolve(text)
}

/**
 * Normalize the profile config into the shape the rest of the plugin trusts.
 *
 * Invalid values fall back to the defaults instead of throwing: a typo in a
 * profile should degrade to "plugin works with defaults", never to "session
 * assembly explodes".
 *
 * @param {object} [config] the config object of the profile row
 * @param {NodeJS.ProcessEnv} [env] injectable for tests
 * @returns {{ enabled: boolean, order: number, maxChars: number, instructionsFile: string }}
 */
export function normalizeSettings(config = {}, env = process.env) {
  const raw = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  return {
    // Only an explicit `false` disables it; a missing or odd value keeps the
    // plugin on, because "silently off" is the hardest failure to notice.
    enabled: raw.enabled !== false,
    order: finiteNumber(raw.order, DEFAULT_ORDER),
    maxChars: positiveInt(raw.maxChars, DEFAULT_MAX_CHARS),
    instructionsFile: resolveInstructionsFile(raw.instructionsFile, env),
  }
}

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function positiveInt(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
