/**
 * 外部投递队列：<DSH_HOME>/notify/inbox.jsonl。
 *
 * 定时任务 / 脚本往这个文件追加一行 JSON 就是一条通知（与旧收件箱的投递方式一致）。
 * 这里用 fs.watch + 2 秒轮询兜底；重复行靠 id 去重（没有 id 的行用整行哈希当 id）。
 */
import { existsSync, readFileSync, watch } from 'node:fs'
import path from 'node:path'
import { lineId } from './store.js'

export function createInboxWatcher({ inboxPath, onRecord, logger, intervalMs = 2000 }) {
  const dir = path.dirname(inboxPath)
  const base = path.basename(inboxPath)
  const warn = (message) => logger?.warn?.(`notify: ${message}`)
  let watcher = null
  let debounce = null
  let poll = null
  let stopped = false

  const read = () => {
    if (stopped) return
    try {
      if (!existsSync(inboxPath)) return
      const text = readFileSync(inboxPath, 'utf8')
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        let record
        try { record = JSON.parse(line) } catch { continue }
        if (!record || typeof record !== 'object' || Array.isArray(record)) continue
        if (typeof record.id !== 'string' || record.id.trim() === '') record.id = lineId(line)
        try { onRecord(record) } catch (error) { warn(`入库失败：${error.message}`) }
      }
    } catch (error) {
      warn(`读 inbox.jsonl 失败：${error.message}`)
    }
  }

  const schedule = () => {
    if (stopped || debounce !== null) return
    debounce = setTimeout(() => { debounce = null; read() }, 60)
  }

  return {
    start() {
      stopped = false
      read()
      try {
        watcher = watch(dir, (_event, name) => {
          if (name === null || name === undefined || name === base) schedule()
        })
        watcher.on('error', (error) => { warn(`inbox 监听停止：${error.message}`); try { watcher?.close() } catch { /* 已关 */ }; watcher = null })
      } catch (error) {
        warn(`inbox 监听起不来（改用轮询）：${error.message}`)
      }
      poll = setInterval(read, intervalMs)
      poll.unref?.()
    },
    stop() {
      stopped = true
      try { watcher?.close() } catch { /* 已关 */ }
      watcher = null
      if (debounce !== null) { clearTimeout(debounce); debounce = null }
      if (poll !== null) { clearInterval(poll); poll = null }
    },
  }
}
