/**
 * Resolve `$DSH_HOME`.
 *
 * This plugin implements its own copy (three lines) instead of importing
 * another plugin's: plugins must never depend on each other
 * (DSH 插件规范 第九节 第 1 条).
 */
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute path
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}
