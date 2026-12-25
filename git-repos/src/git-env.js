/**
 * Git environment sanitising for child processes.
 *
 * The host may inject a half set of GIT_CONFIG_* variables (COUNT/VALUE present
 * but KEY missing), which makes every git command fail. Strip the injected
 * GIT_CONFIG_* entries in that case; a valid injection (or none) passes through.
 */
export function sanitizeGitEnv(env = process.env) {
  const copy = { ...env }
  const count = Number(copy.GIT_CONFIG_COUNT)
  if (Number.isInteger(count) && count > 0 && copy.GIT_CONFIG_KEY_0 === undefined) {
    for (const key of Object.keys(copy)) {
      if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
        delete copy[key]
      }
    }
  }
  return copy
}
