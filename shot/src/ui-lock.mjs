/**
 * shot/src/ui-lock.mjs —— 宿主侧的两个闸：**界面互斥锁**与**浏览器进程池**。
 *
 * 为什么需要它们（2026-11-25 定的口径）：
 *   - `shot_live` 拍日夜两版时要临时改主题。两个实拍同时改主题会**互相踩**：
 *     后一个把主题改了，前一个拍到的主题就不对；还原时还可能把对方的中间态当成"原样"写回去。
 *     所以"会改使用者界面"的调用必须**一次只跑一个**（`createUiLock`）；
 *   - `shot_session` / `shot_open` 每个都要起一个 headless 浏览器（约 40 MB），
 *     不能无限开，所以用**有界并发**（`createPool`，默认 2）。
 *
 * 两个闸的共同契约（测试按这个钉）：
 *   - `run(task, { label })` → `Promise<{ value, queuedMs }>`；`queuedMs` **只算排队等待**，不含执行；
 *     队列空闲时任务**同步开始**（不注册超时计时器），所以第一个任务的 `queuedMs` **恒为 0**；
 *   - 排队超过 `limitMs` 就**抛错（不执行 task）**，`error.code === 'queue-timeout'`，
 *     message 形如「前面还有 N 个任务，等了 X ms」；
 *   - 任务抛错也**一定出队**（释放槽位），否则一次失败会永久堵死后面的调用；
 *   - `pending()` = 还在排队的条数；`reset()` 只给测试用。
 *
 * 边界：不碰 CDP、不读文件、不改页面——它只管"谁能开始"，不管"开始后干什么"。
 * 顶层只有两个默认实例（不启动任何东西），`__resetForTests()` 只清这两个。
 */

/** 排队超时的错误码（调用方据此区分"等不来"与"跑失败"）。 */
export const QUEUE_TIMEOUT_CODE = 'queue-timeout'

/** 整数参数收口：非法值一律回落默认，避免把 NaN 传进 setTimeout。 */
function integer(value, fallback, min) {
  const numeric = Math.round(Number(value))
  return Number.isFinite(numeric) && numeric >= min ? numeric : fallback
}

/** 排队超时的错误：带 few 个可读字段，调用方不必再解析 message。 */
function queueTimeoutError({ blocking, queuedMs }) {
  const error = new Error(`前面还有 ${blocking} 个任务，等了 ${queuedMs} ms`)
  error.code = QUEUE_TIMEOUT_CODE
  error.blocking = blocking
  error.queuedMs = queuedMs
  return error
}

/**
 * 通用闸：FIFO、有界并发、有界等待。
 *
 * `concurrency = 1` 就是严格串行（界面互斥用）；`> 1` 就是池（headless 用）。
 * 队首不满足条件时**整队等**——不允许后面的短任务插队（插队会让"谁在改界面"变得不可预测）。
 *
 * @param {{ concurrency?: number, limitMs?: number, now?: () => number }} [options]
 * @returns {{
 *   run: (task: () => any, options?: { label?: string }) => Promise<{ value: any, queuedMs: number }>,
 *   pending: () => number,
 *   running: () => number,
 *   reset: () => void,
 * }}
 */
function createGate({ concurrency = 1, limitMs = 60000, now = () => Date.now() } = {}) {
  const slots = integer(concurrency, 1, 1)
  const budget = integer(limitMs, 60000, 1)
  const clock = typeof now === 'function' ? now : () => Date.now()

  /** 还在等（没开始）的条目，按进入顺序。 */
  const waiting = []
  let running = 0

  function start(entry) {
    waiting.shift()
    entry.started = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    running += 1
    // 空闲直通的任务没有 enqueuedAt（它根本没排队），排队时长恒为 0。
    const queuedMs = entry.enqueuedAt === null ? 0 : Math.max(0, clock() - entry.enqueuedAt)
    // 用 .then 而不是 async：任务同步抛错也必须走到 finally 那一格（否则永不出队）。
    Promise.resolve()
      .then(() => entry.task())
      .then(
        (value) => entry.resolve({ value, queuedMs }),
        (error) => entry.reject(error),
      )
      .then(() => {
        running -= 1
        pump()
      }, () => {
        running -= 1
        pump()
      })
  }

  function pump() {
    while (waiting.length > 0 && running < slots) start(waiting[0])
  }

  /**
   * 排一个任务。
   * @param {() => any} task 真正干活的函数（可以返回 Promise）
   * @param {{ label?: string }} [options] 只用于排障标记，不参与调度
   */
  function run(task, options = {}) {
    if (typeof task !== 'function') return Promise.reject(new Error('run 需要一个函数'))
    const label = typeof options?.label === 'string' && options.label ? options.label : null
    const waitingPromise = new Promise((resolve, reject) => {
      const entry = {
        task,
        label,
        resolve,
        reject,
        enqueuedAt: null,
        started: false,
        timer: null,
      }
      waiting.push(entry)
      pump()
      // 空闲直通：pump 已经同步把它开跑了 → 排队时长**恒为 0**（enqueuedAt 保持 null）。
      // 只有真的没跑起来（前面有人 / 槽位满了）才记 enqueuedAt 并起超时计时器。
      // 这样"注册 setTimeout 的耗时跨过 1ms 边界"不会被算成排队 1ms
      // （2026-11-25 修的偶发 `1 !== 0`：第一个任务本来就没排队）。
      if (!entry.started) {
        entry.enqueuedAt = clock()
        entry.timer = setTimeout(() => {
          if (entry.started) return
          const index = waiting.indexOf(entry)
          const blocking = (index < 0 ? waiting.length : index) + running
          if (index >= 0) waiting.splice(index, 1)
          entry.started = true // 标记成"已经结束了"，pump 不会再拿它开跑
          entry.timer = null
          reject(queueTimeoutError({ blocking, queuedMs: Math.max(0, clock() - entry.enqueuedAt) }))
          pump() // 队伍里少了一个，后面的人可能立刻能开始
        }, budget)
        // 不让一个排队计时器把宿主进程吊着不退出（Node 才有 unref；浏览器侧没有也无害）。
        entry.timer.unref?.()
      }
    })
    // 调用方可能"先把 promise 攥着、过一会儿才 await"（工具层就是这样：先入队、拿到结果再处理）。
    // 那种写法在 Node 里会被报成 unhandledRejection —— 这里挂一个空的处理函数把它**标成已处理**：
    // 调用方仍然会收到同一个拒绝，只是不会因为"晚了一步"惊动进程级钩子。
    waitingPromise.catch(() => {})
    return waitingPromise
  }

  return {
    run,
    pending: () => waiting.length,
    running: () => running,
    reset: () => {
      for (const entry of waiting.splice(0)) {
        if (entry.timer) clearTimeout(entry.timer)
        entry.started = true
        entry.reject(new Error('队列已重置（只在测试里用）'))
      }
      running = 0
    },
  }
}

/**
 * 界面互斥：一次只跑一个"会改使用者界面"的任务。
 * @param {{ limitMs?: number, now?: () => number }} [options]
 */
export function createUiLock(options = {}) {
  return createGate({ concurrency: 1, limitMs: options.limitMs, now: options.now })
}

/**
 * 浏览器池：headless 截图进程的并发上限（默认 2，每个进程约 40 MB）。
 * @param {{ concurrency?: number, limitMs?: number, now?: () => number }} [options]
 */
export function createPool(options = {}) {
  return createGate({ concurrency: options.concurrency ?? 2, limitMs: options.limitMs, now: options.now })
}

/** 模块级默认实例（`index.js` 之外想直接用也能拿到；本身不启动任何东西）。 */
export const uiLock = createUiLock({ limitMs: 60000 })
export const browserPool = createPool({ concurrency: 2, limitMs: 60000 })

/** 仅供测试：把模块级默认实例清干净（正在跑的任务不受影响，排队中的会被拒）。 */
export function __resetForTests() {
  uiLock.reset()
  browserPool.reset()
}
