/**
 * dsh-plugin-token-usage — 宿主半边入口（只读）。
 *
 * 它回答一个问题：**"这些会话一共用了多少 token，按渠道 / 模型各是多少"**。
 * 数据只来自会话日志里的 `assistant/message.data.usage`（真实计费用量），
 * **不碰** `tokenMeter`（那是上下文估算，不是账单），也**不算钱**（价格会变，写死就是假话）。
 *
 * 三个文件的活分别是：
 *   - `src/collector.js` 逐帧解 zstd → 抽记录 → 跨会话去重；
 *   - `src/cache.js`     `<DSH_HOME>/token-usage/index.json`，按 `{size, mtimeMs}` 增量；
 *   - `src/summary.js`   聚合与契约结构（`{generatedAt, stale, session, global}`）。
 * 实测与口径见 `docs/DATA-SOURCES.md`。
 *
 * 出口是**一个 typert 远程服务**（`namespace: tokenUsage`，方法 `summary` / `refresh`），
 * 客户端半边 `client.js` 用 `ctx.remote.$mount()` 挂上后通过 `scope.remote.tokenUsage` 调它。
 * 刻意**不注册 HTTP 路由**：仓库规范（`DSH 插件规范` 第三节）
 * 规定 Client 调宿主走 typert。
 *
 * 三条纪律：
 * 1. **绝不阻塞请求**：第一个请求先给上一次快照（`stale: true`），重扫在后台做。
 *    唯一例外是"单会话快速路径"——只读当前会话那一个目录，实测 10 ms 级，最多等 0.9 秒。
 * 2. **绝不把宿主搞挂**：任何扫描失败只记一条 warn，返回旧快照；不抛到宿主。
 * 3. **一切注册可逆**：定时器包在 `ctx.effect` 里，typert 注册返回 disposer，禁用即干净。
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { loadIndex, readCache } from './src/cache.js'
import { scanSessions, sessionIdAliases } from './src/collector.js'
import { buildSummary, windowStartMs } from './src/summary.js'

export const name = 'token-usage'

/**
 * 没有硬依赖的服务：typert 只在有 Web 界面的 profile 里存在，
 * 所以它走 `ctx.inject(['typert'], …)` 软依赖（插件规范 第五节第 2 条），**不写在这里**。
 */
export const inject = []

/** typert 的远程命名空间：客户端 `client.js` 里的 `NS` 必须与它一致。 */
export const PANEL_NAMESPACE = 'tokenUsage'

/** 包名：描述符 id 的前缀。与 `package.json` 的 `name` 必须一致。 */
export const PANEL_PACKAGE = 'dsh-plugin-token-usage'

/** 缓存/快照的默认保留期（月）与刷新间隔（秒）。 */
const DEFAULTS = Object.freeze({ retentionMonths: 3, refreshSeconds: 120, includeSubagentSessions: true })

/** 单会话快速路径最多等多久（毫秒）。超过就先用旧数据，让请求按时返回。 */
const SESSION_SCAN_BUDGET_MS = 900

/** 缓存文件超过这个体积就不在启动时同步读了（几 MB 的 JSON 不该卡住 apply）。 */
const SYNC_CACHE_LIMIT_BYTES = 24 * 1024 * 1024

/**
 * 把 profile 给的配置夹成合法值（插件规范 第七节：默认值写在插件里）。
 * @param {object} [config]
 * @returns {{ retentionMonths:number, refreshSeconds:number, includeSubagentSessions:boolean }}
 */
export function normalizeConfig(config = {}) {
  const months = Number(config?.retentionMonths)
  const seconds = Number(config?.refreshSeconds)
  return {
    retentionMonths: Number.isFinite(months) ? Math.min(Math.max(Math.floor(months), 1), 3) : DEFAULTS.retentionMonths,
    refreshSeconds: Number.isFinite(seconds) ? Math.min(Math.max(Math.floor(seconds), 10), 86_400) : DEFAULTS.refreshSeconds,
    includeSubagentSessions: config?.includeSubagentSessions === undefined
      ? DEFAULTS.includeSubagentSessions
      : config.includeSubagentSessions !== false,
  }
}

/** `$DSH_HOME`：环境变量优先，否则 `~/.dsh`（与 `subagent-status` / `sentinel` 同口径，各自实现一份）。 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  return join(homedir(), '.dsh')
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  const dshHome = resolveDshHome()
  const root = join(dshHome, 'sessions')

  /** 上一次成功扫描的结果（`loadIndex()` 的形状）。**只换不改**，请求永远读它。 */
  let snapshot = null
  /** 正在进行的全量刷新（并发请求共用同一个 Promise，不做踩踏）。 */
  let inflight = null
  /** 最近一次扫描/刷新的诊断信息（给设置页显示"上次刷新发生了什么"）。 */
  let lastRefresh = { at: null, ok: null, durationMs: null, problem: null }
  /** 单会话快速路径的短缓存：sessionId → { records, at }。 */
  const sessionCache = new Map()
  const warned = new Set()
  /**
   * 面板 provide 的幂等标记（**每次 `apply` 重新开始**）：同一插件作用域里只 provide 一次，
   * 禁用再启用 / HMR 重复走到这里时不会把同一命名空间再挂一遍。
   */
  const panelPhase = { provided: false }

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      ctx.logger?.warn?.(`token-usage: ${message}`)
    } catch {
      // 日志失败不影响功能。
    }
  }

  /** 启动时同步读一次缓存：只有一份 JSON（实测 1~2 MB），首个请求立刻就有数。 */
  const primeFromCache = () => {
    try {
      const file = join(dshHome, 'token-usage', 'index.json')
      let size = 0
      try {
        size = statSync(file).size
      } catch {
        return // 没有缓存：第一次跑，等后台扫描。
      }
      if (size > SYNC_CACHE_LIMIT_BYTES) {
        warnOnce('cache-too-big', `缓存 ${(size / 1048576).toFixed(1)} MB 太大，启动时不同步读（后台重扫后覆盖）`)
        return
      }
      const cached = readCache(dshHome)
      if (cached.ok) {
        snapshot = cached.index
        return
      }
      if (cached.problem) warnOnce('cache-bad', cached.problem)
    } catch (error) {
      warnOnce('prime-failed', `读缓存失败（不影响后台重扫）：${String(error?.message ?? error)}`)
    }
  }

  primeFromCache()

  /**
   * 全量重扫（后台跑；`refresh` 方法也用它）。**从不 reject**：失败只记问题，保留旧快照。
   * @param {{ force?: boolean, reason?: string }} [options]
   * @returns {Promise<object>} 刷新结果摘要
   */
  const refresh = (options = {}) => {
    if (inflight) return inflight
    const startedAt = Date.now()
    inflight = (async () => {
      try {
        const index = await loadIndex({
          dshHome,
          root,
          retentionMonths: settings.retentionMonths,
          signal: null,
          // 界面上的"刷新"是**真的重扫**：不把 force 传下去，`src/cache.js` 的强制分支永远不会生效。
          force: options.force === true,
          onWarning: (message) => warnOnce(`scan:${message.slice(0, 60)}`, message),
        })
        snapshot = index
        // 缓存里的记录是全量的，单会话缓存已过时（保留期可能刚被裁剪过）。
        sessionCache.clear()
        lastRefresh = { at: new Date().toISOString(), ok: true, durationMs: Date.now() - startedAt, problem: index.cache?.problem ?? null }
        const stats = index.stats ?? {}
        ctx.logger?.info?.(
          `token-usage: 扫描完成 ${lastRefresh.durationMs} ms —— ${stats.files ?? 0} 个会话日志` +
          `（复用 ${stats.reused ?? 0} / 解析 ${stats.parsed ?? 0} / 坏文件 ${stats.badFiles ?? 0}），` +
          `${index.records.length} 条用量记录`,
        )
        return { ok: true, ...lastRefresh, records: index.records.length, stats }
      } catch (error) {
        const problem = String(error?.message ?? error)
        lastRefresh = { at: new Date().toISOString(), ok: false, durationMs: Date.now() - startedAt, problem }
        warnOnce('refresh-failed', `扫描失败（保留旧快照，不影响请求）：${problem}`)
        return { ok: false, ...lastRefresh }
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  /** 快照够旧就让后台重扫一次（**不等**它，请求拿旧快照先返回）。 */
  const refreshIfStale = () => {
    const age = snapshot?.generatedAt ? Date.now() - Date.parse(snapshot.generatedAt) : Number.POSITIVE_INFINITY
    if (age >= settings.refreshSeconds * 1000) void refresh()
  }

  /**
   * 单会话快速路径：只扫这个会话的目录，不碰全库。
   *
   * 当前会话每 60 秒会被问一次，如果每次都走全量（实测 5.9 秒）就完全不可用。
   * 结果按 `refreshSeconds` 缓存；超过预算（0.9 秒）就用上一次的结果，**不阻塞**。
   *
   * @param {string} sessionId
   * @returns {Promise<{ records:Array<object>|null, fresh:boolean }>} `records: null` = **读不到**
   *   （超时/扫描失败，未知），`records: []` = 读到了、确实没有记录。
   */
  const readSession = async (sessionId) => {
    const hit = sessionCache.get(sessionId)
    const ttl = settings.refreshSeconds * 1000
    if (hit && Date.now() - hit.at < ttl) return { records: hit.records, fresh: true }
    const scan = scanSessions({
      root,
      onlySessionId: sessionId,
      sinceMs: windowStartMs(settings.retentionMonths),
      includeSubagentSessions: settings.includeSubagentSessions,
      onWarning: (message) => warnOnce(`session:${message.slice(0, 60)}`, message),
    }).catch((error) => {
      warnOnce('session-scan-failed', `单会话扫描失败（用快照里的数据）：${String(error?.message ?? error)}`)
      return null
    })
    const records = await withBudget(scan, SESSION_SCAN_BUDGET_MS)
    // `null` = 超时或扫描失败：**读不到**，不是"本会话 0 条"。上层据此把这一维标成未知，
    // 而不是拿一个 0 去冒充读到的数据（否则界面会出现"本会话 0 / 全部历史 1.2M"这种假数字）。
    if (records === null) return { records: null, fresh: false }
    sessionCache.set(sessionId, { records, at: Date.now() })
    // 有界：只留最近 64 个会话的快速路径缓存。
    if (sessionCache.size > 64) {
      const oldest = [...sessionCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) sessionCache.delete(oldest[0])
    }
    return { records, fresh: true }
  }

  /**
   * `summary` 的实现：**契约结构由 `src/summary.js` 唯一一处组装**，这里只负责取数。
   * @param {{ sessionId?: string|null }} [input]
   * @returns {Promise<object>} 契约结构（另附 `diagnostics` 与 `notes`，不改契约字段）
   */
  const summary = async (input = {}) => {
    const requested = typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : null
    if (!requested) refreshIfStale()

    let rows = snapshot?.records ?? []
    let sessionStale = false
    let sessionUnavailable = false
    if (requested) {
      // 当前会话要新；但**不许**让它把请求拖住。
      const mine = await readSession(requested)
      sessionStale = mine.fresh === false
      if (mine.records === null) {
        // 读不到 ≠ 没有数据：不替换快照里那一行，并把这一维标成"未知"（契约给 `session: null`）。
        sessionUnavailable = true
      } else {
        // 用刚读到的这一份**替换**快照里同会话的记录（而不是追加，否则会重复计数）；
        // 空数组也算读到——那说明这个会话真的没有记录。
        const aliases = new Set(sessionIdAliases(requested))
        rows = [...rows.filter((record) => !aliases.has(String(record?.sessionId ?? ''))), ...mine.records]
      }
      refreshIfStale()
    }

    // `stale` 只说一件事："这份数字比 refreshSeconds 旧"（或单会话那次没在预算内读出来）。
    const age = snapshot?.generatedAt ? Date.now() - Date.parse(snapshot.generatedAt) : Number.POSITIVE_INFINITY
    const stale = !snapshot || age >= settings.refreshSeconds * 1000 || sessionStale
    const value = buildSummary({
      records: rows,
      sessionId: requested,
      range: input.range,
      sessionUnavailable,
      includeSubagentSessions: settings.includeSubagentSessions,
      retentionMonths: settings.retentionMonths,
      generatedAt: snapshot?.generatedAt ?? new Date().toISOString(),
      stale,
    })

    // 诊断信息（附加字段）：界面上的"刷新"按钮与"数据从哪来"都靠它。
    value.diagnostics = {
      refreshing: inflight !== null,
      lastRefresh,
      cacheFile: snapshot?.cache?.file ?? join(dshHome, 'token-usage', 'index.json'),
      cacheBytes: snapshot?.cache?.bytes ?? 0,
      cacheProblem: snapshot?.cache?.problem ?? null,
      scan: snapshot?.stats
        ? {
          files: snapshot.stats.files ?? null,
          reused: snapshot.stats.reused ?? null,
          parsed: snapshot.stats.parsed ?? null,
          badFiles: snapshot.stats.badFiles ?? null,
          records: snapshot.records.length,
          duplicates: snapshot.stats.duplicates ?? null,
          warnings: (snapshot.stats.warnings ?? []).slice(0, 10),
        }
        : null,
      config: settings,
    }
    return value
  }

  /**
   * 面板服务对象用的两道收口。
   *
   * ① **裸值 + 带 `code` 的 Error**：typert 网关自己加信封
   *    （`{ok:true,value}` / `{ok:false,error:{code,message}}`）。宿主半边**绝不能再包一层**——
   *    客户端的 `unwrap()` 只剥一层，多包一层就是"页面在、字段全 undefined"，
   *    这是 `src/panel.js` 记着的真机事故形态。
   * ② **过网关的值必须是普通 JSON**：一个值为 `undefined` 的属性会让宿主判"不是无损 JSON"，
   *    调用直接失败。所以边界上抹一遍（`undefined → null`）。
   */
  const jsonSafe = (value) => {
    if (value === undefined) return null
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }

  /** 统一收口：成功交**裸值**，失败 throw 一个带 `code` 的 Error（信封由网关加）。 */
  const guard = (code, fn) => async (...args) => {
    try {
      return jsonSafe(await fn(...args))
    } catch (error) {
      if (typeof error?.code === 'string' && error.code) throw error
      const failure = new Error(String(error?.message ?? error))
      failure.code = code
      throw failure
    }
  }

  const service = {
    /** @param {string|null} sessionId `null` = 全库汇总（此时 `session` 为 `null`） */
    summary: guard('summary-failed', async (sessionId, range) => summary({ sessionId: typeof sessionId === 'string' ? sessionId : null, range })),
    /** 强制重扫（零参方法：调用方必须零实参，否则网关按参数个数校验会拒）。 */
    refresh: guard('refresh-failed', async () => {
      const result = await refresh({ force: true })
      if (result.ok !== true) {
        const failure = new Error(result.problem ?? '重扫失败')
        failure.code = 'refresh-failed'
        throw failure
      }
      return {
        generatedAt: snapshot?.generatedAt ?? null,
        durationMs: result.durationMs ?? null,
        records: result.records ?? 0,
        stats: result.stats ?? null,
      }
    }),
  }

  registerPanel(ctx, service, warnOnce, panelPhase)
  // 启动就排一次后台刷新：缓存可能是几小时前的，也可能根本不存在。
  void refresh()
  ctx.effect(() => {
    const timer = setInterval(() => void refresh(), settings.refreshSeconds * 1000)
    // 别让一个后台定时器把进程钉住（测试与 CLI 里尤其明显）。
    if (typeof timer?.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'token-usage: 定时重扫')
  ctx.logger?.info?.(
    `token-usage: 已启用（保留 ${settings.retentionMonths} 个月；每 ${settings.refreshSeconds} 秒后台重扫；` +
    `子智能体会话${settings.includeSubagentSessions ? '计入' : '不计入'}）`,
  )
}

/**
 * 宿主侧的调用描述符。**与 `client.js` 的 `REMOTE.descriptors` 一一对应**
 * （id / service / namespace / method / 参数名任一不一致，客户端就调不通）。
 * @returns {readonly object[]}
 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((param) => Object.freeze({
      name: param,
      wire: param,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })
  return Object.freeze([
    descriptor('summary', ['sessionId', 'range']),
    descriptor('refresh', []),
  ])
}

/**
 * 手工服务必须自己带上 `typertRemote` 绑定。
 *
 * DSH 0.2.x 把 Remote receiver 当 Cordis Service 解析，然后要求它带一个
 * `typertRemote` 绑定（`service` 指向自身、`serviceKey`/`namespace` 是命名空间）；
 * 缺了它，网关在方法跑起来**之前**就报 `gateway/binding-invalid`——
 * 页面渲染正常、按钮点了没反应。`ctx.reflect.provide()` 给的普通对象不会自动带这个绑定。
 *
 * @param {object} target
 * @param {string} [namespace]
 * @returns {object}
 */
export function bindPanelService(target, namespace = PANEL_NAMESPACE) {
  if (!target || typeof target !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (target.typertRemote !== undefined) return target
  Object.defineProperty(target, 'typertRemote', {
    value: Object.freeze({ service: target, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return target
}

/**
 * 注册 typert：先声明接口，再把实现挂上去。
 *
 * 用 `ctx.inject(['typert'], …)` 而不是插件级 `inject`：没有 Web 界面的 profile 里
 * 根本没有 typert，那时候不该让整个插件加载失败。
 */
function registerPanel(ctx, service, warnOnce, phase) {
  // 幂等标记由 `apply` 建、`apply` 开头重置；独立调用时退回一个只活在本作用域的。
  const state = phase && typeof phase === 'object' ? phase : { provided: false }
  try {
    ctx.inject(['typert'], (scope) => {
      scope.effect(() => scope.typert.register({
        package: PANEL_PACKAGE,
        face: 'host',
        schemas: [],
        invocations: panelInvocations(),
        model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
      }), 'token-usage: typert invocations')
      // provide 也必须**可逆**：禁用再启用 / HMR 会再走一遍这里，重复 provide 会把整块
      // typert 注册打挂。清理由 `scope.effect` 收；宿主没有 `unprovide` 时保持"已提供"
      // （挂着的仍是同一个 service 对象），宁可少撤一次，也不要第二次挂上去。
      scope.effect(() => {
        if (!state.provided) {
          try {
            scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(service))
            state.provided = true
          } catch (error) {
            warnOnce('provide-failed', `provide 失败（界面不可用，数据层不受影响）：${String(error?.message ?? error)}`)
          }
        }
        return () => {
          if (!state.provided) return
          try {
            if (typeof scope.reflect?.unprovide === 'function') {
              scope.reflect.unprovide(PANEL_NAMESPACE)
              state.provided = false
            }
          } catch (error) {
            warnOnce('unprovide-failed', `撤销 provide 失败（忽略，下次装配会重新挂）：${String(error?.message ?? error)}`)
          }
        }
      }, 'token-usage: typert provide')
      ctx.logger?.info?.('token-usage: 面板服务已挂载（remote.tokenUsage）')
    })
  } catch (error) {
    // 没有 typert / 网关拒绝绑定：只影响界面，扫描与缓存照常（工具侧还能用别的方式读）。
    warnOnce('typert-failed', `注册 typert 失败（界面不可用，数据层不受影响）：${String(error?.message ?? error)}`)
  }
}

/** 在预算内等一个 Promise；超时返回 `null`（调用方据此用旧数据）。 */
async function withBudget(promise, ms) {
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), ms)
        if (typeof timer?.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
