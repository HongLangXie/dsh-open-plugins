/**
 * 解析 `$DSH_HOME`。
 *
 * 本插件自己实现一份（几行），不 import 别的插件的：**插件之间不许互相依赖**
 * （`README.md` 1.3 第 2 条）。与 `src/home.js` 的口径保持一致：
 * 环境变量优先，否则 `~/.dsh`。
 */
import { homedir } from 'node:os'
import path from 'node:path'

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}
