/**
 * Resolve `$DSH_HOME`.
 *
 * Own copy on purpose: plugins must not depend on each other
 * (docs/设计/插件规范.md 第九节 第 1 条). Runtime data belongs under `<DSH_HOME>/…`,
 * never inside the workspace (AGENTS.md 第一节).
 */
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute path
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}
