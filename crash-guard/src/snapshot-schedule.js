/**
 * 低频定时快照：让"健康快照"跟上启动之后的配置变化。
 *
 * ## 为什么需要它（2026-11-21 实测）
 *
 * 快照原来只在启动时存一次。实测 19:59:33 启动时存过（当时 patch 36495 B，
 * 与已有快照同内容 → 去重没新增），但 20:00:30 某个插件把 patch 改成 29779 B。
 * 于是最新快照仍是旧版本，与当前配置不一致——真崩溃时自愈恢复的是旧快照，
 * **等于回退掉 20:00:30 之后的配置变化**。
 *
 * ## 四条边界
 *
 * 1. **可逆**：用 `ctx.effect()` 注册，清理函数里 `clearInterval`；热重载重跑 `apply()`
 *    时旧定时器会被清掉，不会越挂越多。
 * 2. **可关**：`config.snapshotIntervalMs = 0` 表示关闭；不传则 30 分钟一次。
 * 3. **永不抛**：读 profile、存快照、落盘全部包在 try/catch 里，失败只记一笔。
 * 4. **不乱跑**：拿不到 profile 的 patch（子智能体 / 无 profile 环境）→ 这一轮跳过。
 *
 * 去重由 `snapshotIfHealthy` 的内容哈希保证：内容没变时定时器只读文件、不写盘。
 */
import { readProfileState } from './profile.js'
import { snapshotIfHealthy } from './snapshot.js'
import { readLedger, writeLedger } from './ledger.js'
import { statSync } from 'node:fs'
import path from 'node:path'

/** 默认间隔：30 分钟（"够快跟上变化"与"不刷目录"的折中）。 */
export const SNAPSHOT_INTERVAL_DEFAULT_MS = 30 * 60 * 1000

/**
 * 注册低频定时快照。
 *
 * @param {object} input
 * @param {object} input.ctx 插件上下文（只用到 `ctx.effect`）
 * @param {object} [input.config] 插件配置
 * @param {string} input.home `$DSH_HOME`
 * @param {string} input.profile profile 名
 * @param {string} [input.ledgerFile] `last.json` 路径
 * @param {Function} [input.snapshot] 快照实现（测试注入）
 * @param {{ setInterval: Function, clearInterval: Function }} [input.timers] 定时器实现（测试注入）
 * @returns {{ intervalMs: number, tick: () => Promise<object|null> } | null}
 *   未注册（关闭 / 没有 ctx.effect）时返回 `null`
 */
export function scheduleSnapshots({
  ctx,
  config = {},
  home,
  profile,
  ledgerFile,
  snapshot = snapshotIfHealthy,
  timers = { setInterval, clearInterval },
  // 缺省：只有用时真实定时器才启用（测试里注入假定时器时不注册，避免假定时器挂住进程）。
  watchFiles = timers.setInterval === setInterval,
} = {}) {
  if (!ctx?.effect) return null
  const raw = config?.snapshotIntervalMs
  const intervalMs =
    raw === undefined || raw === null || raw === '' ? SNAPSHOT_INTERVAL_DEFAULT_MS : Number(raw)
  // 0 / 负数 / NaN 一律视为"关闭定时快照"：使用者要的是能明确关掉，而不是传 0 变成 1ms。
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null

  /** 跑一轮定时快照。**永不抛**。 */
  const tick = async () => {
    let result
    try {
      const state = await readProfileState({ home, profile })
      // 子智能体 / 无 profile 环境里没有 patch 文件：这一轮跳过，不制造空快照。
      if (!state?.patchPath || !state.patch) return null
      result = await snapshot({
        patchPath: state.patchPath,
        pkgPath: state.pkgPath,
        minEntries: Number(config.snapshotMinEntries) > 0 ? Number(config.snapshotMinEntries) : 2,
        keep: Number(config.snapshotKeep) > 0 ? Number(config.snapshotKeep) : 30,
      })
    } catch (error) {
      result = { saved: false, reason: `定时快照异常：${error?.message || error}` }
    }
    // 定时快照的结果也落进 last.json：否则"这次存了没、为什么没存"同样不可见。
    await recordSnapshot(ledgerFile, result)
    return result
  }

  let timer = null
  ctx.effect(() => {
    timer = timers.setInterval(() => {
      // 回调里不 await：定时器不该因为一次慢 IO 而堆积；tick 自己吞掉所有异常。
      void tick()
    }, intervalMs)
    // 不让定时器单独吊住宿主进程退出（Node 的 Timer 才有 unref）。
    if (timer && typeof timer.unref === 'function') timer.unref()
    return () => {
      if (timer) timers.clearInterval(timer)
      timer = null
    }
  })

  // 2026-12-25：配置文件一变就补一份快照——30 分钟定时快照有一个窗口期：
  // 那 30 分钟内改过的插件配置若随后崩溃，自愈只能恢复到上一份（等于回退掉改动）。
  // 用 mtime 轮询而不是 fs.watch：Windows 上 watcher.close() 会把 node --test 卡死；
  // 这里每 2 秒 stat 两个文件，变了就存；unref 不让它吊住宿主/测试退出。
  if (watchFiles) {
    ctx.effect(() => {
      const dir = path.join(home, 'profiles', profile)
      const last = new Map()
      const mark = (file) => {
        try { return statSync(path.join(dir, file)).mtimeMs } catch { return null }
      }
      for (const file of ['cordis.patch.yml', 'package.json']) last.set(file, mark(file))
      const watchTimer = timers.setInterval(() => {
        let changed = false
        for (const file of ['cordis.patch.yml', 'package.json']) {
          const m = mark(file)
          if (m !== null && m !== last.get(file)) {
            last.set(file, m)
            changed = true
          }
        }
        if (changed) void tick()
      }, 2000)
      if (watchTimer && typeof watchTimer.unref === 'function') watchTimer.unref()
      return () => {
        if (watchTimer) timers.clearInterval(watchTimer)
      }
    })
  }

  return { intervalMs, tick }
}

/** 把一次快照结果并进 `last.json`（保留原有自愈结论）。**永不抛**。 */
async function recordSnapshot(ledgerFile, snapshot) {
  if (!ledgerFile || !snapshot) return
  try {
    const last = await readLedger(ledgerFile)
    const next = last && typeof last === 'object' ? last : { at: new Date().toISOString() }
    next.snapshot = snapshot
    next.snapshotAt = new Date().toISOString()
    await writeLedger(ledgerFile, next)
  } catch {
    // 落盘失败不影响宿主
  }
}
