/**
 * 会话级「多子任务档次」的**只读**视角（preface 用）。
 *
 * 档次（`off` / `speed` / `rush`）的真相在 `delegate` 插件写的
 * `<DSH_HOME>/delegate/sessions.json` 里；preface 只读它，决定「先拆后做」那一段
 * 要不要出现、以及用"加速"还是"加急"的措辞。
 *
 * **为什么自己再写一份读取器、不 import 那个插件**：插件之间不许互相 import
 * （插件规范 第九节 第 1 条）。共享的是**数据文件**，不是模块；文件格式写在
 * `docs/设计/delegate强制委派.md` 第十二节，两边各有测试守着同一份格式。
 *
 * 三条硬约束（都在同步的提示词组装路径上）：
 *   1. **绝不抛**——组装期抛异常会打死每个请求；所有路径都返回字符串。
 *   2. **绝不阻塞**——每次最多一次 `statSync`，mtime/size 没变就不重读。
 *   3. **读不懂就按"关"**——默认关是安全方向；文件损坏不能变成"所有会话都强制并行"。
 */
import fs from 'node:fs'
import path from 'node:path'

import { resolveDshHome } from './home.js'

/** 与 `delegate` 侧保持一致：目录、文件名、会话 id 白名单、三档取值。 */
export const MODES_DIR = 'delegate'
export const MODES_FILE = 'sessions.json'
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/
export const LEVELS = Object.freeze(['off', 'speed', 'rush'])

/** 空集合：文件不存在 / 读不懂时用它（= 全部关闭）。 */
const EMPTY = Object.freeze(new Map())

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function modesFilePath(env = process.env) {
  return path.join(resolveDshHome(env), MODES_DIR, MODES_FILE)
}

/**
 * 认三档；其它值一律当 `off`。
 *
 * @param {unknown} value
 * @returns {'off' | 'speed' | 'rush'}
 */
export function normalizeLevel(value) {
  return value === 'speed' || value === 'rush' ? value : 'off'
}

/**
 * @param {object} [options]
 * @param {string} [options.file] 开关文件路径
 * @param {{ statSync: Function, readFileSync: Function }} [options.io] 测试注入
 * @param {object} [options.logger] 宿主 logger（可缺）
 * @returns {{ level: (sessionId?: string) => 'off' | 'speed' | 'rush', isOn: (sessionId?: string) => boolean, file: string }}
 */
export function createModeReader({ file = modesFilePath(), io = fs, logger } = {}) {
  const disk = io ?? fs
  /** @type {{ mtimeMs: number, size: number, levels: ReadonlyMap<string, string> } | null} */
  let cache = null
  let warned = false

  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      logger?.warn?.(`preface: ${message}`)
    } catch {
      // 日志失败不影响会话。
    }
  }

  function openLevels() {
    let stat
    try {
      stat = disk.statSync(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') warnOnce(`读不到多子任务档次（按"全部关闭"处理）：${describe(error)}`)
      // 文件不存在 = 还没有任何会话切过档，这就是默认状态。
      return EMPTY
    }
    try {
      if (cache !== null && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.levels
      const parsed = JSON.parse(disk.readFileSync(file, 'utf8'))
      const entries = parsed?.sessions
      const levels = new Map()
      if (entries && typeof entries === 'object') {
        for (const [id, value] of Object.entries(entries)) {
          if (!SESSION_ID_PATTERN.test(id)) continue
          // 0.3.0 早期写过 `{ on: true }`：按加速读，避免升级后措辞突然变回"关闭"。
          const level = value?.level !== undefined
            ? normalizeLevel(value.level)
            : (value?.on === true ? 'speed' : 'off')
          if (level !== 'off') levels.set(id, level)
        }
      }
      cache = { mtimeMs: stat.mtimeMs, size: stat.size, levels }
      warned = false
      return levels
    } catch (error) {
      // 坏文件按"全部关闭"处理：宁可少提醒并行，也不要凭空让每个会话都强制并行。
      warnOnce(`多子任务档次文件损坏（按"全部关闭"处理）：${describe(error)}`)
      return cache?.levels ?? EMPTY
    }
  }

  function level(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return 'off'
    try {
      return openLevels().get(sessionId) ?? 'off'
    } catch {
      return 'off'
    }
  }

  return { level, isOn: (sessionId) => level(sessionId) !== 'off', file }
}

/**
 * 这次请求该去查哪个会话的档次：**顶层用自己的 id，子智能体用父会话的 id**。
 *
 * 为什么子智能体跟父级：常设指令是系统提示词段，父子逐字节相同才能共享前缀缓存
 * （见 `delegate` 的 `src/guard.js` 文件头）。父 id 拿不到时退回自己的 id（不会崩）。
 *
 * @param {unknown} context 组装上下文（`{ agent }`）或裸 agent
 * @returns {string | undefined}
 */
export function modeKeyOf(context) {
  try {
    const agent = picked(context)
    const header = agent?.session?.header ?? agent?.header
    const own = agent?.session?.id ?? header?.id
    if (!header || typeof header !== 'object') return typeof own === 'string' && own ? own : undefined
    const delegated = header.origin === 'subagent'
      || (typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) && header.delegationDepth > 0)
    if (!delegated) return typeof own === 'string' && own ? own : undefined
    const parent = header.parentSession
    if (typeof parent === 'string' && parent) return parent
    if (parent && typeof parent === 'object' && typeof parent.id === 'string' && parent.id) return parent.id
    return typeof own === 'string' && own ? own : undefined
  } catch {
    return undefined
  }
}

/**
 * 这次请求的会话是什么档次。拿不准一律按**关**。
 *
 * @param {unknown} context
 * @param {{ level: (sessionId?: string) => string }} reader
 * @returns {'off' | 'speed' | 'rush'}
 */
export function levelOf(context, reader) {
  try {
    if (!reader || typeof reader.level !== 'function') return 'off'
    return normalizeLevel(reader.level(modeKeyOf(context)))
  } catch {
    return 'off'
  }
}

/**
 * 兼容旧名字：只要不是关闭就算"开着"。
 *
 * @param {unknown} context
 * @param {{ level: (sessionId?: string) => string }} reader
 * @returns {boolean}
 */
export function isModeOn(context, reader) {
  return levelOf(context, reader) !== 'off'
}

/** 组装上下文是 `{ agent }`，也接受裸 agent（两个调用点都能用）。 */
function picked(context) {
  if (!context || typeof context !== 'object') return undefined
  return 'agent' in context && context.agent && typeof context.agent === 'object' ? context.agent : context
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
