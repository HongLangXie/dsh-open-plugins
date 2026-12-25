/**
 * 会话级「多子任务档次」的存储层。
 *
 * 2026-11-16 的需求：
 * 子智能体的数量不固定，按档次分为关闭、加速、加急三档……根据实际情况安排子智能体。
 *
 * **三档**：`off`（默认）/ `speed`（加速）/ `rush`（加急）。
 *
 * **为什么是文件而不是宿主服务**（三条，都是约束不是偏好）：
 *   1. 这个开关有两个读者：本插件（闸门与解释段）与 `preface`（常设指令里的并行段）。
 *      插件之间**不许互相 import**（插件规范 第九节 第 1 条），所以只能共享一份**数据**；
 *      宿主的会话级 KV 不保证存在，用一个小 JSON 最稳。
 *   2. **默认 `off`**：文件里只记「非关闭的会话」——没有记录就是关。这样"默认不折腾"不是
 *      一条需要同步的配置，而是存储结构本身（漏写 = 关，写坏 = 关，文件不存在 = 关）。
 *   3. **按会话隔离**：键就是 `sessionId`，A 会话开加速不影响 B 会话。
 *
 * 文件：`<DSH_HOME>/delegate/sessions.json`
 *
 *   { "version": 1, "updatedAt": 0, "sessions": { "<sessionId>": { "level": "speed", "at": 0 } } }
 *
 * 兼容：0.3.0 早期写成 `{ "on": true }` 的条目按 `speed`（加速）读。
 *
 * 写入是「临时文件 + rename」的原子替换（唯一临时名 + `EPERM/EBUSY/EACCES` 重试：
 * Windows 上杀软会短暂占住刚写完的临时文件）。读取侧只在本进程第一次访问时读一次
 * （之后以内存为准），因为本进程就是唯一的写者；`preface` 是另一个读者，它自己带 mtime 缓存。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 开关文件名与前缀目录（相对 `$DSH_HOME`）。 */
export const MODES_DIR = 'delegate'
export const MODES_FILE = 'sessions.json'
export const MODES_VERSION = 1

/** 状态表上限：正常只有个位数会话，这里只是防泄漏。 */
export const MAX_SESSIONS = 500

/**
 * 会话 id 的白名单字符：宿主用 `SessionId`（品牌化的 string），实测都是
 * `session-xxxxxxxx` 这种形态；这里放宽到常见的 URL 安全字符，够用且能挡住路径注入。
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/

/**
 * 解析 `$DSH_HOME`（自己一份，不跨插件 import —— 插件规范 第九节 第 1 条）。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(os.homedir(), '.dsh')
}

/**
 * 开关文件的绝对路径。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function modesFilePath(env = process.env) {
  return path.join(resolveDshHome(env), MODES_DIR, MODES_FILE)
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

/**
 * 认三档；其它值（含旧版的 `true`）一律当 `off`，但 `on: true` 的旧条目在读文件时按 `speed` 兜。
 *
 * @param {unknown} value
 * @returns {'off' | 'speed' | 'rush'}
 */
export function normalizeLevel(value) {
  return value === 'speed' || value === 'rush' ? value : 'off'
}

/**
 * @param {object} [options]
 * @param {string} [options.file] 开关文件路径（测试注入）
 * @param {{ readFileSync: Function, writeFileSync: Function, renameSync: Function, mkdirSync: Function, rmSync?: Function }} [options.io]
 * @param {object} [options.logger] 宿主 logger（可缺）
 * @param {() => number} [options.now] 时钟（测试注入）
 * @returns {{
 *   level: (sessionId?: string) => 'off' | 'speed' | 'rush',
 *   setLevel: (sessionId: string, level: string) => 'off' | 'speed' | 'rush',
 *   isOn: (sessionId?: string) => boolean,
 *   list: () => Array<{ sessionId: string, level: string }>,
 *   size: () => number,
 *   file: string
 * }}
 */
export function createSessionModes({ file = modesFilePath(), io = fs, logger, now = Date.now } = {}) {
  const disk = io ?? fs
  const clock = typeof now === 'function' ? now : Date.now
  /** @type {Map<string, { level: 'speed' | 'rush', at: number }>} */
  const entries = new Map()
  /** 上次读到的文件签名：mtime+size 没变就不重读（一次 statSync 的成本，微秒级）。 */
  let stamp = null
  let warned = false
  let saveSeq = 0

  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      logger?.warn?.(`delegate: ${message}`)
    } catch {
      // 日志失败不影响会话。
    }
  }

  /**
   * 读文件进内存：**文件变了就重读**。
   *
   * 为什么不是"只读一次"：档位可能被**外部**改（手改文件、另一个进程、用户拿编辑器和
   * 界面各改一次）。只读一次的话，外部改动永远不生效，而界面上又看不出区别——
   * 2026-11-17 就是这样把测试会话的档位写进文件却怎么都不生效。
   * 代价只有一次 `statSync`（微秒级），换来"文件即真相"。
   */
  function load() {
    let stat
    try {
      stat = disk.statSync(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') warnOnce(`读不到开关文件（按"全部关闭"处理）：${describe(error)}`)
      // 文件不存在 / 读不到 = 全关（默认状态）。已经缓存过的条目也要清掉，否则会残留旧档位。
      if (entries.size > 0) entries.clear()
      stamp = { mtimeMs: -1, size: -1 }
      return
    }
    if (stamp !== null && stamp.mtimeMs === stat.mtimeMs && stamp.size === stat.size) return
    let raw
    try {
      raw = disk.readFileSync(file, 'utf8')
    } catch (error) {
      warnOnce(`读不到开关文件（按"全部关闭"处理）：${describe(error)}`)
      return
    }
    try {
      const parsed = JSON.parse(raw)
      const sessions = parsed?.sessions
      stamp = { mtimeMs: stat.mtimeMs, size: stat.size }
      entries.clear()
      if (!sessions || typeof sessions !== 'object') return
      for (const [id, value] of Object.entries(sessions)) {
        if (!isValidSessionId(id)) continue
        // 0.3.0 早期写过 `{ on: true }`：按加速读，避免升级后"开着的会话突然变关"。
        const level = value?.level !== undefined
          ? normalizeLevel(value.level)
          : (value?.on === true ? 'speed' : 'off')
        if (level === 'off') continue
        entries.set(id, { level, at: Number.isFinite(value?.at) ? value.at : 0 })
      }
    } catch (error) {
      // 坏文件按"全部关闭"处理：默认关是安全方向，绝不能因为读不懂就变成全开。
      warnOnce(`开关文件损坏（按"全部关闭"处理）：${describe(error)}`)
      entries.clear()
      stamp = { mtimeMs: stat.mtimeMs, size: stat.size }
    }
  }

  function prune() {
    if (entries.size <= MAX_SESSIONS) return
    const oldest = [...entries.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [id] of oldest.slice(0, entries.size - MAX_SESSIONS)) entries.delete(id)
  }

  function serialize() {
    /** @type {Record<string, { level: 'speed' | 'rush', at: number }>} */
    const sessions = {}
    for (const [id, entry] of entries) sessions[id] = { level: entry.level, at: entry.at }
    return `${JSON.stringify({ version: MODES_VERSION, updatedAt: clock(), sessions }, null, 2)}\n`
  }

  /**
   * 原子写：同目录临时文件（**名字唯一**）→ rename。
   *
   * Windows 上防病毒/索引器会短暂占住刚写完的临时文件，裸 rename 会偶发
   * `EPERM`/`EBUSY`/`EACCES`——所以重试几次，并且临时文件名带 pid 与序号，
   * 不让两处写入撞同一个名字（本项目 `model-priority/src/state.js` 同样是这套做法）。
   */
  function save() {
    disk.mkdirSync(path.dirname(file), { recursive: true })
    saveSeq += 1
    const temp = `${file}.${process.pid}.${saveSeq}.tmp`
    disk.writeFileSync(temp, serialize(), 'utf8')
    let lastError
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        disk.renameSync(temp, file)
        return
      } catch (error) {
        lastError = error
        const retryable = error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES'
        if (!retryable) break
        sleepSync(10 * (attempt + 1))
      }
    }
    try {
      disk.rmSync?.(temp, { force: true })
    } catch {
      // 临时文件可能已经被 rename 走了。
    }
    throw lastError
  }

  /** 这个会话现在是什么档次。任何异常都按"关"处理。 */
  function level(sessionId) {
    if (!isValidSessionId(sessionId)) return 'off'
    try {
      load()
      return entries.get(sessionId)?.level ?? 'off'
    } catch {
      return 'off'
    }
  }

  /**
   * 设置档次（`off` = 删掉这一条）。写盘失败会回滚内存并抛出，让调用方如实报错，
   * 不制造"界面上开了、重启后又没了"的假成功。
   *
   * @param {string} sessionId
   * @param {string} value
   * @returns {'off' | 'speed' | 'rush'}
   */
  function setLevel(sessionId, value) {
    if (!isValidSessionId(sessionId)) throw new TypeError(`不支持的会话 id：${String(sessionId)}`)
    const next = normalizeLevel(value)
    load()
    const previous = entries.get(sessionId)
    if (next === 'off') entries.delete(sessionId)
    else entries.set(sessionId, { level: next, at: clock() })
    prune()
    try {
      save()
    } catch (error) {
      if (previous !== undefined) entries.set(sessionId, previous)
      else entries.delete(sessionId)
      warnOnce(`写入开关文件失败（内存已回滚）：${describe(error)}`)
      throw error
    }
    return next
  }

  function list() {
    load()
    return [...entries.entries()].map(([sessionId, entry]) => ({ sessionId, level: entry.level }))
  }

  function size() {
    load()
    return entries.size
  }

  return {
    level,
    setLevel,
    // 兼容旧调用点（0.3.0 的二进制开关）：只要不是 `off` 就算"开着"。
    isOn: (sessionId) => level(sessionId) !== 'off',
    list,
    size,
    file,
  }
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}

/** 同步小睡（Node 主线程允许 `Atomics.wait`）；环境不支持就不睡，最多少重试几次。 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 不支持就算，不为了等待把写入路径搞复杂。
  }
}
