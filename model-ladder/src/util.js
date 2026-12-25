/**
 * 入口共用的小工具：会话 id、路由比较、安全卸载、错误描述。
 *
 * `index.js` / `runtime.js` / `events.js` / `tool.js` 都要用这几件，
 * 放一处避免各写一份（行为与拆分前逐字一致）。
 */

/** 配置里的路由与选中的档完全一致时不动配置（少一次无意义的请求头变更）。 */
export function sameRoute(config, entry) {
  if (!config || typeof config !== 'object') return false
  const sameEffort = (config.reasoningEffort ?? undefined) === (entry.reasoningEffort ?? undefined)
  return config.provider === entry.provider && config.model === entry.model && sameEffort
}

/**
 * 取"会话 id"：`agent/error` 与 `session/event` 里都能拿到一份，用它把两者对上。
 * 拿不到就返回 `undefined`（认不出渠道 → 不拉黑，失败放行）。
 */
export function sessionIdOf(source) {
  try {
    const session = source?.session ?? source
    const id = session?.header?.id ?? session?.id ?? source?.id
    return typeof id === 'string' && id.trim() ? id.trim() : undefined
  } catch {
    return undefined
  }
}

/** 注销时：同步 disposer 直接调，异步的吞掉 rejection（卸载失败不该冒泡到宿主）。 */
export function safeDispose(disposer) {
  if (typeof disposer !== 'function') return
  try {
    const result = disposer()
    if (result && typeof result.then === 'function') {
      result.then(undefined, () => {
        // 忽略：卸载阶段的失败没有更好的处理方式。
      })
    }
  } catch {
    // 忽略：同上。
  }
}

export function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
