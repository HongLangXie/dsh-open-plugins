/**
 * Tool registration for the github plugin.
 *
 * The definitions live in three modules - `account-tools.js` (identity and
 * settings), `query-tools.js` (the six reads), `write-tools.js` (the two
 * writes) - so no single file approaches the 600-line ceiling. This module only
 * wires them to one runtime and hands back a single disposer, so
 * disable/enable behaves exactly like a host restart (plugin spec 5).
 *
 * The gates and the runtime live in `tooling.js`: one copy, so `readOnly` can
 * never mean something slightly different in one module than in another.
 */
import { registerAccountTools } from './account-tools.js'
import { registerQueryTools } from './query-tools.js'
import { registerWriteTools } from './write-tools.js'
import { createRuntime } from './tooling.js'

// Re-exported so callers (and tests) have one obvious import site for the
// contract, exactly like the jira plugin's tools.js.
export {
  ACCOUNT_PARAM, TIMEOUT_PARAM, DEFAULT_TOOL_TIMEOUT_MS,
  assertConfirmed, assertNotReadOnly, assertWriteAllowed,
} from './tooling.js'

export const TOOL_NAMES = Object.freeze([
  'github_account_add', 'github_accounts', 'github_account_remove', 'github_configure',
  'github_whoami', 'github_repos', 'github_repo', 'github_issues', 'github_prs', 'github_actions',
  'github_create_issue', 'github_comment',
])

/**
 * Register all twelve tools.
 * @param {object} ctx cordis host context
 * @param {{ config?: object, fetchImpl?: typeof fetch }} [options]
 * @returns {() => void} unregisters every tool
 */
export function registerTools(ctx, options = {}) {
  const deps = { runtime: (args) => createRuntime(ctx, options.config, args, options.fetchImpl) }
  const disposers = [
    ...registerAccountTools(ctx),
    ...registerQueryTools(ctx, deps),
    ...registerWriteTools(ctx, deps),
  ]
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Unregistering must not throw during unload; the host is going away.
      }
    }
  }
}
