/**
 * dsh-plugin-sentinel — 宿主半边入口。
 *
 * **看着 agent 的每一轮**：它没跑完就停下时，留下证据、说清原因，并且这件事要活过一次重启。
 * 设计说明见仓库 `设计文档`（判据全部按宿主**实时事件目录**的权威契约写）。
 *
 * 三条纪律（设计文档第七节）：
 * 1. **只观察，不改会话**：绝不写对话事件、绝不 steer；
 * 2. **读不到就放行**：事件形状变了只记一条 warn，不抛异常——看护插件自己把 agent 搞挂是最糟的结局；
 * 3. 所有注册可逆（订阅与定时器都包在 `ctx.effect` 里）。
 *
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */

import {
  AGENT_ERROR,
  API_ERROR,
  applyAgentStatus,
  applyFailure,
  applySessionEvent,
  checkStall,
  emptySession,
} from './src/detect.js'
import { resolveDshHome } from './src/home.js'
import { createJournal, unfinishedFrom } from './src/journal.js'
import { registerPanel } from './src/panel.js'
import { registerTools } from './src/tools.js'

export const name = 'sentinel'

export const inject = ['tools']

/** "running 但多久没动静"算怀疑卡住（可被 profile 配置覆盖）。 */
const DEFAULT_STALL_MS = 180_000
/** 多久体检一次。 */
const CHECK_EVERY_MS = 30_000

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  const stallMs = Number(config?.stallMs) > 0 ? Number(config.stallMs) : DEFAULT_STALL_MS

  const journal = createJournal({
    dshHome,
    onRecord: (incident) => {
      // 给人看的信号之一：宿主日志。**不写对话**（那会污染会话，是 dsh-harden 踩过的坑）。
      ctx.logger?.warn?.(`sentinel: [${incident.severity}] ${incident.kind} 会话 ${incident.sessionId ?? '-'} 回合 ${incident.turn ?? '?'} —— ${incident.detail}`)
    },
  })

  /** 每个会话一个小状态机。 */
  const sessions = new Map()
  const stateOf = (id) => {
    const key = String(id ?? 'unknown')
    if (!sessions.has(key)) sessions.set(key, emptySession(key))
    return sessions.get(key)
  }
  const setState = (id, state) => sessions.set(String(id ?? 'unknown'), state)

  let recorded = 0
  let total = 0
  let lastEventAt = null

  async function record(incidents) {
    for (const incident of incidents) {
      const stored = await journal.record(incident)
      if (stored) recorded += 1
    }
    total = (await journal.list({ limit: 200 })).length
  }

  /** 所有事件处理都从这里进：**任何异常都被吞掉并如实记一条 warn**，绝不能影响宿主。 */
  function safely(what, fn) {
    return (...args) => {
      try {
        const result = fn(...args)
        if (result && typeof result.then === 'function') {
          result.catch((error) => ctx.logger?.warn?.(`sentinel: ${what} 处理失败（已忽略）：${String(error?.message ?? error)}`))
        }
      } catch (error) {
        ctx.logger?.warn?.(`sentinel: ${what} 处理失败（已忽略）：${String(error?.message ?? error)}`)
      }
    }
  }

  ctx.effect(() => {
    const disposers = []
    const keep = (maybeDispose) => {
      if (typeof maybeDispose === 'function') disposers.push(maybeDispose)
    }

    // ① 主心跳 + 回合状态（`session/event` 的签名是 `(session, event)`）
    keep(ctx.on('session/event', safely('session/event', (session, event) => {
      const id = session?.id ?? session?.header?.id
      const result = applySessionEvent(stateOf(id), event, Date.now())
      setState(id, result.state)
      lastEventAt = new Date().toISOString()
      if (result.incidents.length) return record(result.incidents)
      return undefined
    })))

    // ② 状态回到 idle 时判"回合还开着"——**这是"静默停住"的主判据**
    keep(ctx.on('agent/status', safely('agent/status', (payload) => {
      const id = payload?.agent?.id
      const result = applyAgentStatus(stateOf(id), payload?.status, Date.now())
      setState(id, result.state)
      if (result.incidents.length) return record(result.incidents)
      return undefined
    })))

    // ③ 显式失败：`agent/error` 的载荷是 `{ agent, turn, step, error }`
    keep(ctx.on('agent/error', safely('agent/error', (payload) => {
      const id = payload?.agent?.id
      const result = applyFailure(stateOf(id), AGENT_ERROR, payload)
      setState(id, result.state)
      return record(result.incidents)
    })))

    // ④ 显式失败：`api-session/error` 的签名是 `(sessionId, message)`——**两个位置参数，不是载荷对象**
    keep(ctx.on('api-session/error', safely('api-session/error', (sessionId, message) => {
      const result = applyFailure(stateOf(sessionId), API_ERROR, message)
      setState(sessionId, result.state)
      return record(result.incidents)
    })))

    // ⑤ 定时体检：running 但长时间没事件 → 怀疑卡住
    const timer = setInterval(() => {
      const now = Date.now()
      const pending = []
      for (const [id, state] of sessions) {
        const checked = checkStall(state, now, { stallMs })
        if (checked.incidents.length) {
          if (checked.state) setState(id, checked.state)
          pending.push(...checked.incidents)
        }
      }
      if (pending.length) void record(pending)
    }, CHECK_EVERY_MS)
    if (typeof timer.unref === 'function') timer.unref()

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 清理阶段的异常不重要
        }
      }
      clearInterval(timer)
    }
  }, 'sentinel: 事件订阅与定时体检')

  /** 工具与设置页共用的口径（同一个闭包，两处读到的数字必然一致）。 */
  const stats = () => ({
    watching: sessions.size,
    recorded,
    total,
    lastEventAt,
    stallMs,
  })

  registerTools(ctx, { dshHome, journal, config, stats })

  // 设置页（第六节"给人"那份信号）：**事故清单（只读）+ 一次显式清空**。
  // typert 只在有 Web 界面的 profile 里存在，所以由 registerPanel 自己用
  // `ctx.inject(['typert'], …)` 做软依赖——不写进插件级 inject，否则没界面时整个插件不工作。
  registerPanel(ctx, { dshHome, journal, stats })

  // 启动时把"上次进程留下的没跑完"报出来——**崩溃之后这才是最有用的信息**。
  void (async () => {
    try {
      const recent = await journal.list({ limit: 200 })
      total = recent.length
      const unfinished = unfinishedFrom(recent)
      if (unfinished.length) {
        const latest = unfinished[0]
        ctx.logger?.warn?.(`sentinel: 账本里有 ${unfinished.length} 轮**没跑完**的记录（最近一条：${latest.at} ${latest.kind} 会话 ${latest.sessionId ?? '-'} 回合 ${latest.turn ?? '?'} —— ${latest.detail}）`)
      } else {
        ctx.logger?.info?.('sentinel: 已开始看护（账本里没有"没跑完"的记录）')
      }
    } catch (error) {
      ctx.logger?.warn?.(`sentinel: 读账本失败（已忽略）：${String(error?.message ?? error)}`)
    }
  })()
}
