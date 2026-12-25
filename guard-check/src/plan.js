// 自检的「到点了没有」判据：纯函数，时间/设置/状态全部当参数传进来。
// 这样测起来不需要等定时器（照 residue / git-backup 的做法）。

/** 本地日期键 `YYYY-MM-DD`。用本地时间，不用 UTC——UTC 在非零时区会在凌晨错位一天。 */
export function localDateKey(now) {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** ISO 周键 `YYYY-Www`（周一是 1）。 */
export function isoWeekKey(now) {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  // 移到本周周四：ISO 周以周四归属的年为准
  const day = date.getDay() || 7
  date.setDate(date.getDate() + 4 - day)
  const yearStart = new Date(date.getFullYear(), 0, 1)
  const week = Math.ceil(((date - yearStart) / 86400000 + 1) / 7)
  return `${date.getFullYear()}-W${String(week).padStart(2, '0')}`
}

/**
 * 这一轮该不该跑。
 *
 * @param {{settings: object, state: object, now: Date}} input
 * @returns {{due: boolean, key?: string, reason: string}}
 */
export function planRun({ settings, state, now }) {
  const mode = String(settings?.mode ?? 'off')
  if (mode === 'off') return { due: false, reason: '关闭' }
  if (state?.paused) return { due: false, reason: `已暂停：${state.pausedReason ?? '未知原因'}` }

  const day = localDateKey(now)
  const hour = Number.isInteger(settings?.hour) ? settings.hour : 9
  const weekday = Number.isInteger(settings?.weekday) ? settings.weekday : 1

  if (mode === 'boot') {
    const key = `boot:${day}`
    if (state?.lastKey === key) return { due: false, reason: '今天开机已经跑过' }
    return { due: true, key, reason: '开机自检' }
  }

  if (mode === 'daily') {
    const key = `day:${day}`
    if (state?.lastKey === key) return { due: false, reason: '今天已经跑过' }
    if (now.getHours() < hour) return { due: false, reason: `还没到 ${hour} 点` }
    return { due: true, key, reason: '每日自检' }
  }

  if (mode === 'weekly') {
    const key = `week:${isoWeekKey(now)}`
    if (state?.lastKey === key) return { due: false, reason: '本周已经跑过' }
    if (now.getDay() !== weekday) return { due: false, reason: `今天不是第 ${weekday} 天` }
    if (now.getHours() < hour) return { due: false, reason: `还没到 ${hour} 点` }
    return { due: true, key, reason: '每周自检' }
  }

  return { due: false, reason: `未知模式：${mode}` }
}

/** 失败计数达到这个数就暂停，等人处理（有界，不无限重试）。 */
export const MAX_FAILURES = 3

/**
 * 一次失败之后的新状态。
 *
 * @param {{state: object, error: string, now: Date}} input
 * @returns {object} 新的状态对象
 */
export function afterFailure({ state, error, now }) {
  const failures = Number(state?.consecutiveFailures ?? 0) + 1
  const paused = failures >= MAX_FAILURES
  return {
    ...state,
    consecutiveFailures: failures,
    lastFailureAt: now.toISOString(),
    lastError: String(error ?? '').slice(0, 500),
    paused,
    pausedReason: paused ? `连续失败 ${failures} 次：${String(error ?? '').slice(0, 200)}` : state?.pausedReason ?? null,
  }
}

/**
 * 一次成功之后的新状态：清失败计数、记下这次跑的 key。
 *
 * @param {{state: object, key: string, now: Date, sessionId?: string}} input
 * @returns {object} 新的状态对象
 */
export function afterSuccess({ state, key, now, sessionId, manual = false }) {
  const base = {
    ...state,
    lastRunAt: now.toISOString(),
    lastSessionId: sessionId ?? null,
  }
  // A manual run is an extra run, not "today's scheduled run": writing lastKey would skip
  // the scheduled one, and clearing `paused` would quietly undo the 3-failure brake.
  if (manual) return base
  return {
    ...base,
    consecutiveFailures: 0,
    paused: false,
    pausedReason: null,
    lastError: null,
    lastKey: key,
  }
}
