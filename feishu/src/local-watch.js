/**
 * feishu/local-watch.js — 「本地改完就同步」的事件闸门 + 文件系统监听。
 *
 * 为什么不直接把定时器调成 1 分钟：每轮同步都要遍历整棵目录树（≈150 次请求），
 * 而使用者的真实动作是"改完一篇就走"。所以：
 *   - 文件一改（fs.watch 递归）→ 记账；
 *   - 静默 `debounceMs`（默认 3 秒，编辑器保存常常连写几次）后触发一次同步；
 *   - 同步自己会写镜像文件 → 触发前先 `markSelfWrite()`，`quietMs` 内忽略这些事件，
 *     不然会自己触发自己、变成死循环。
 *
 * 门控逻辑是这个文件的全部"智力"，单独抽出来是为了能离线测（不碰真文件系统）。
 */

/** 纯状态机：什么时候该跑一次同步。测试只测它。 */
export function createChangeGate({ debounceMs = 3000, quietMs = 12_000, now = () => Date.now() } = {}) {
  let lastEvent = 0
  let quietUntil = 0
  let fired = 0
  let missed = false   // 静默期内发生的真实改动：不能丢，静默一结束补跑

  const gate = {
    /** 有文件变化（不能被自己的写入触发，所以先看静默期）。 */
    notify() {
      if (now() < quietUntil) { missed = true; return false }
      lastEvent = now()
      return true
    },
    /** 同步要开始写文件了：接下来 quietMs 内的事件都当自己写的。 */
    markSelfWrite() {
      quietUntil = now() + quietMs
      lastEvent = 0
      return quietUntil
    },
    /** 已经静默够久了吗（够久才跑，连续保存只跑一次）。 */
    due() {
      if (now() < quietUntil) return false
      if (missed) return true   // 静默期里漏掉的改动，现在补跑
      return lastEvent !== 0 && now() - lastEvent >= debounceMs
    },
    /** 取走这一次触发（取走后就清零，避免重复跑）。 */
    consume() {
      if (!gate.due()) return false
      lastEvent = 0
      missed = false
      fired += 1
      return true
    },
    /** 观测用：一共触发了几次。 */
    get fired() {
      return fired
    },
  }
  return gate
}

/**
 * 真正挂 fs.watch。宿主里用；测试只测上面的 gate。
 *
 * @param {{ notesDir: string, gate: ReturnType<typeof createChangeGate>, onChange: Function, fsImpl?: object, intervalMs?: number }} options
 * @returns {{ stop: Function }}
 */
export function watchNotes({ notesDir, gate, onChange, fsImpl = null, intervalMs = 1000 } = {}) {
  const fs = fsImpl ?? null
  const noop = { stop() {} }
  if (!fs || typeof fs.watch !== 'function' || !notesDir) return noop

  let watcher = null
  try {
    // Windows 支持 recursive；其它平台不支持时抛错，这里退回"只监听顶层"
    watcher = fs.watch(notesDir, { recursive: true }, () => { gate.notify() })
  } catch {
    try { watcher = fs.watch(notesDir, () => { gate.notify() }) } catch { return noop }
  }

  const timer = setInterval(() => {
    if (!gate.consume()) return
    gate.markSelfWrite()
    try { onChange() } catch { /* 回调失败也不能把监听器带崩 */ }
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()

  return {
    stop() {
      try { watcher && watcher.close() } catch { /* 已经关了 */ }
      clearInterval(timer)
    },
  }
}
