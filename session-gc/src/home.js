/**
 * 解析 `$DSH_HOME`。
 *
 * 本插件自己实现一份（三行），不 import 别的插件的：**插件之间不许互相依赖**
 * （`README.md` 1.3 第 2 条）。与 `residue/src/home.js` 同款，是有意重复的最小片段。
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

/** 会话根目录。 */
export function sessionsRoot(dshHome) {
  return path.join(dshHome, 'sessions')
}

/** 工作区注册表（`archivedSessionIds` 的唯一真相）。 */
export function workspaceRegistryFile(dshHome) {
  return path.join(dshHome, 'storages', 'workspace.json')
}

/** 会话列表用的投影缓存目录。 */
export function projectionCacheDir(dshHome) {
  return path.join(dshHome, 'storages', 'session_projcache', 'sessions')
}

/** 插件自己的工作目录（状态、证据、隔离区都放这里）。 */
export function workDir(dshHome) {
  return path.join(dshHome, 'session-gc')
}
