/**
 * 解析 `$DSH_HOME`。
 *
 * 自己一份，不跨插件 import（docs/设计/插件规范.md 第九节 第 1 条）。
 * 运行时数据一律放 `<DSH_HOME>/…`，绝不落在工作区里（AGENTS.md 第一节）。
 */
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}
