/**
 * 每个会话「联网开 / 关」的账本。
 *
 * 只存布尔值：`true` = 允许 `web_search` / `web_fetch`（默认），`false` = 在本会话里把这两个工具
 * 从模型视图里隐藏。落盘到 `<DSH_HOME>/web-toggle/state.json`，重启后仍然记得——
 * "我明明关了，重启又开了"是最容易让人不信任开关的一种行为。
 */

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 关掉联网时从模型视图里隐藏的工具。 */
export const WEB_TOOLS = ['web_search', 'web_fetch']

/**
 * 建一个按会话的开关账本。
 *
 * @param {{ file?: string, defaults?: boolean, log?: (message: string) => void }} [options]
 *   `file` 是持久化路径（不给就是纯内存）；`defaults` 是新会话的默认值。
 * @returns {{ enabled(sessionId: string): boolean, set(sessionId: string, on: boolean): boolean,
 *   load(): Promise<void>, saved(): boolean }}
 */
export function createToggleStore({ file, defaults = true, log } = {}) {
  /** @type {Map<string, boolean>} */
  const state = new Map()
  let loaded = false
  let lastSaved = false

  const note = (message) => {
    try {
      log?.(message)
    } catch {
      // 日志失败不影响开关。
    }
  }

  return {
    /** 这个会话现在是不是开着联网。没记过就是默认值。 */
    enabled(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return defaults
      return state.get(sessionId) ?? defaults
    },

    /** 记下并（尽力）落盘。返回落盘是否成功——失败不抛，只是"下次重启记不住"。 */
    set(sessionId, on) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      state.set(sessionId, on === true)
      lastSaved = false
      if (file === undefined) {
        // **没有落盘路径就不许报"已保存"**：那正是"说了没验证的话"。
        return false
      }
      // 异步落盘：调用方（HTTP 路由）要的是"立刻生效"，接口不能因为写盘失败而拒。
      void persist(file, state, note).then(
        () => {
          lastSaved = true
        },
        (error) => {
          note(`保存开关状态失败：${String(error?.message ?? error)}`)
        },
      )
      return true
    },

    /**
     * **同步**读回上次的状态。
     *
     * 为什么必须是同步：启动时它是"限制装不装"的唯一输入。异步读会让第一次请求组装
     * 抢在读回之前，那一刻按默认值（开）在跑——使用者看到的就是"重启后默认打开"。
     * 文件很小（一个会话一个布尔），同步读的代价可以忽略。
     *
     * @returns 读回的条目数（0 = 没有文件或文件不可用，按默认值工作）。
     */
    loadSync() {
      if (loaded || file === undefined) {
        loaded = true
        return 0
      }
      loaded = true
      let count = 0
      try {
        if (!existsSync(file)) return 0
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [sessionId, value] of Object.entries(parsed)) {
            if (typeof value === 'boolean') {
              state.set(sessionId, value)
              count += 1
            }
          }
        }
      } catch (error) {
        note(`同步读回开关状态失败（按默认处理）：${String(error?.message ?? error)}`)
      }
      return count
    },

    /** 读回上次的状态。文件不存在/坏了就当作没有记录（不是错误）。 */
    async load() {
      if (loaded || file === undefined) {
        loaded = true
        return
      }
      loaded = true
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [sessionId, value] of Object.entries(parsed)) {
            if (typeof value === 'boolean') state.set(sessionId, value)
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') note(`读回开关状态失败（按默认处理）：${String(error?.message ?? error)}`)
      }
    },

    /** 最近一次写盘有没有成功（给状态路由用，便于判断"重启后还记不记得"）。 */
    saved() {
      return lastSaved
    },
  }
}

/**
 * 原子写：先写临时文件再 rename，避免宿主机被拔电时留下半个 JSON。
 *
 * @param {string} file 目标文件。
 * @param {Map<string, boolean>} state 要写的内容。
 * @param {(message: string) => void} note 日志。
 */
async function persist(file, state, note) {
  await mkdir(dirname(file), { recursive: true })
  const payload = Object.fromEntries(state)
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  note(`已保存 ${Object.keys(payload).length} 个会话的开关状态`)
}

/**
 * 默认落盘位置。
 *
 * **两个来源都要试**：`DSH_HOME` 环境变量，以及它缺失时的 `~/.dsh`。
 * 真机踩过：桌面宿主进程里没有 `DSH_HOME`，只读环境变量会导致"状态显示已落盘、
 * 实际一个文件都没写"——所以这里必须用与宿主一致的回落规则（`@deepseek-ai/dsh-home-paths`
 * 的 `defaultDshHome()` 就是 `join(homedir(), '.dsh')`）。
 *
 * @param {string | undefined} home `DSH_HOME`。
 * @param {string} [osHome] 操作系统用户目录（测试可注入）。
 * @returns {string} 状态文件路径。
 */
export function defaultStateFile(home, osHome = homedir()) {
  const root = typeof home === 'string' && home !== '' ? home : join(osHome, '.dsh')
  return join(root, 'web-toggle', 'state.json')
}
