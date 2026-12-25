/**
 * 探针状态机（宿主半边）。
 *
 * 两半各说各话的桥就这么窄：客户端**持有一个长轮询**（`poll` 由宿主挂起，命令一到立刻返回），
 * 执行完调 `report()` 交结果；`webview_probe` 工具入队后最多等 30 秒。
 *
 * 为什么是长轮询而不是"客户端每 300ms 轮一次"：页面被最小化 / 被遮住时，
 * Chromium 会把定时器节流到**每分钟一次**（真机实测：恰好 60 秒一次）。
 * 用 `setInterval` 的客户端在这时就会"命令领走了、几十秒不吭声"——
 * 长轮询不依赖定时器，命令入队即送达。
 *
 * 这里刻意保留**诊断信息**（轮询了几次、命令有没有被领走、有没人正在等），
 * 因为探针失败时唯一有用的就是"卡在哪一环"——只说"超时"等于什么都没说。
 */
import { randomUUID } from 'node:crypto'

const HISTORY_LIMIT = 10
/** 客户端没给等待时长时的默认值；与客户端那边的 `POLL_HOLD_MS` 一致。 */
const DEFAULT_HOLD_MS = 15000
const MAX_HOLD_MS = 30000

/**
 * @returns {{
 *   enqueue: (cmd: string, args: object, script?: string) => {id:string, cmd:string, args:object},
 *   pollWait: (waitMs?: number) => Promise<null | {id:string, cmd:string, args:object}>,
 *   report: (input: object) => {recorded:boolean, id:any},
 *   waitFor: (id: string, timeoutMs: number) => Promise<{report:object|null, timedOut:boolean, waitedMs:number}>,
 *   snapshot: () => object,
 * }}
 */
export function createProbeHub() {
  /** 待客户端来领的命令（FIFO）。 */
  const queue = []
  /** 正挂着的长轮询（正常情况下最多一个）。 */
  const pollWaiters = []
  /** id -> { resolve, timer }：等 report 的那一头。 */
  const waiters = new Map()
  /** 最近的结果，给排障用（不落盘）。 */
  const history = []
  /** 客户端那边的心跳。`polls === 0` 就说明客户端半边根本没挂上。 */
  const client = { polls: 0, lastPollAt: null, reports: 0, lastReportAt: null }

  function takeEntry() {
    const entry = queue.shift()
    if (entry === undefined) return null
    entry.takenAt = new Date().toISOString()
    return { id: entry.id, cmd: entry.cmd, args: entry.args, script: entry.script }
  }

  /** 有命令、也有客户端在等 → 立刻交出去（这就是"不等定时器"的那一步）。 */
  function deliver() {
    while (queue.length > 0 && pollWaiters.length > 0) {
      const waiter = pollWaiters.shift()
      if (waiter.done) continue
      const command = takeEntry()
      if (command === null) {
        pollWaiters.unshift(waiter)
        break
      }
      waiter.done = true
      clearTimeout(waiter.timer)
      waiter.resolve(command)
    }
  }

  /**
   * 入队一条命令。
   *
   * `script` 是"要丢进 guest 执行的脚本"（`src/page-scripts.js` 拼好），随信封一起走：
   * 客户端半边只负责执行，页面语义不在它那边（那样契约会漂移，客户端也会顶破单文件上限）。
   */
  function enqueue(cmd, args, script) {
    const entry = {
      id: `cmd-${randomUUID().slice(0, 8)}`,
      cmd,
      args: args ?? {},
      script: typeof script === 'string' ? script : null,
      enqueuedAt: new Date().toISOString(),
      takenAt: null,
    }
    queue.push(entry)
    deliver()
    return { id: entry.id, cmd: entry.cmd, args: entry.args }
  }

  /**
   * 长轮询：有命令马上给；没有就挂着，直到有命令或超时（超时给 null **不是**错误）。
   */
  function pollWait(waitMs) {
    client.polls += 1
    client.lastPollAt = new Date().toISOString()
    const immediate = takeEntry()
    if (immediate !== null) return Promise.resolve(immediate)

    const hold = Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, MAX_HOLD_MS) : DEFAULT_HOLD_MS
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null, done: false }
      waiter.timer = setTimeout(() => {
        if (waiter.done) return
        waiter.done = true
        const index = pollWaiters.indexOf(waiter)
        if (index >= 0) pollWaiters.splice(index, 1)
        resolve(null)
      }, hold)
      pollWaiters.push(waiter)
    })
  }

  /**
   * 记账 + 唤醒等待者。**永远不抛**：客户端执行失败时，这条路径本身必须还能走通，
   * 否则真正的错误原文就再也传不回来了。
   */
  function report(input) {
    const id = typeof input?.id === 'string' ? input.id : ''
    const entry = {
      id,
      ok: input?.ok === true,
      value: input?.value === undefined ? null : input.value,
      error: input?.error === undefined || input.error === null ? null : String(input.error),
      at: new Date().toISOString(),
    }
    client.reports += 1
    client.lastReportAt = entry.at
    history.unshift(entry)
    if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT

    const waiter = waiters.get(id)
    if (waiter === undefined) return { recorded: false, id }
    clearTimeout(waiter.timer)
    waiters.delete(id)
    waiter.resolve({ report: entry, timedOut: false, waitedMs: Date.now() - waiter.startedAt })
    return { recorded: true, id }
  }

  /** 等某条命令的结果；到点就回 `timedOut`（**不**假装成功）。 */
  function waitFor(id, timeoutMs) {
    return new Promise((resolve) => {
      const waiter = {
        startedAt: Date.now(),
        timer: null,
        resolve: (outcome) => resolve(outcome),
      }
      waiter.timer = setTimeout(() => {
        waiters.delete(id)
        resolve({ report: null, timedOut: true, waitedMs: Date.now() - waiter.startedAt })
      }, timeoutMs)
      waiters.set(id, waiter)
    })
  }

  /** 排障快照：把"客户端来没来、命令领没领、最近回了什么"一次说清。 */
  function snapshot() {
    return {
      client: { ...client },
      queued: queue.length,
      heldPolls: pollWaiters.filter((waiter) => waiter.done !== true).length,
      pendingCommands: queue.map((entry) => ({ id: entry.id, cmd: entry.cmd, takenAt: entry.takenAt })),
      // 只留"发生了什么"，**不留回包内容**：`value` 里可能是页面读出来的任何东西（账号密码、token），
      // 而 snapshot 会被 tools/runner 在失败时塞进 details 回到对话里 —— 那等于把明文抄进会话记录。
      history: history.slice(0, 3).map((entry) => ({ id: entry.id, ok: entry.ok, error: entry.error, at: entry.at })),
    }
  }

  return { enqueue, pollWait, report, waitFor, snapshot }
}
