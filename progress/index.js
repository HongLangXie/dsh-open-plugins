/**
 * progress — 宿主半边入口。
 *
 * **进度自检与循环提醒**：从宿主实时事件里判「现在在做什么 / 是否原地打转 / 下一步该做什么」，
 * 命中时**提醒**（用 `agent.inject()` 把一段 `plugin` 来源的上下文送进下一步，不唤醒新回合），
 * **绝不停止会话**（不 `cancel`、不 `steer`、不写对话事件）。
 *
 * 设计正文见仓库 `docs/设计/进度自检.md`。
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */
import { randomUUID } from 'node:crypto'

import {
  DEFAULTS,
  LEVEL_OK,
  applySessionEvent,
  buildReminder,
  describeState,
  emptySession,
  evaluateWindow,
  hintFor,
  levelLabel,
  normalizeConfig,
  resultSignature,
} from './src/detect.js'

export const name = 'progress'

/** 硬依赖 `tools`（提供一个只读查询工具）；`agents` 是软依赖，只在要提醒时取。 */
export const inject = ['tools']

/** 提醒用的消息来源：插件来源 + snapshot 形态（平台验证过的形状，不新增来源类型）。 */
export const SOURCE_PLUGIN = 'progress'

/**
 * 起一个「进度自检」提醒消息。
 * `id` 必须是非空 UUID（宪法铁律 6：漏了会把整份会话判损坏、历史打不开）。
 * @param {string} text
 * @returns {{ id: string, role: 'user', content: Array<{type:'text',text:string}>, source: object }}
 */
export function buildReminderMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: SOURCE_PLUGIN,
      form: 'snapshot',
      sections: [{ name: SOURCE_PLUGIN, text }],
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('progress: 已关闭（配置 enabled: false）')
    return
  }

  /** 每个会话的状态机（只放内存；判定只看当前回合）。 */
  const states = new Map()
  const stateOf = (id) => {
    const key = String(id ?? 'unknown')
    if (!states.has(key)) states.set(key, emptySession(key))
    return states.get(key)
  }

  /** 给模型送提醒：用 `agent.inject()`（next-step 队列、不唤醒驱动器）；拿不到 agent 就不送。 */
  function sendReminder(agent, reminder) {
    try {
      if (!agent || typeof agent.inject !== 'function') {
        ctx.logger?.warn?.('progress: 拿不到 agent.inject()，本次只记账不送提醒')
        return false
      }
      agent.inject(buildReminderMessage(reminder.text))
      return true
    } catch (error) {
      ctx.logger?.warn?.(`progress: 送提醒失败（已忽略）：${String(error?.message ?? error)}`)
      return false
    }
  }

  /** 取 agent：优先事件 payload 里的 agent，回落用 `agents.get(id)`。 */
  function resolveAgent(id, payloadAgent) {
    if (payloadAgent && typeof payloadAgent.inject === 'function') return payloadAgent
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      return agents && typeof agents.get === 'function' ? agents.get(id) : undefined
    } catch {
      return undefined
    }
  }

  /** 所有事件处理都吞掉异常：**绝不把宿主搞挂**（读不到就放行）。 */
  const safely = (what, fn) => {
    try {
      fn()
    } catch (error) {
      try {
        ctx.logger?.warn?.(`progress: ${what} 处理失败（已忽略）：${String(error?.message ?? error)}`)
      } catch {
        // 日志失败也不影响会话。
      }
    }
  }

  ctx.effect(() => {
    const exec = safely('session/event', () => {
      const off = ctx.on('session/event', (session, event) => {
        try {
          const id = session?.id ?? session?.header?.id
          const current = stateOf(id)
          const result = applySessionEvent(current, event, Date.now(), settings)
          states.set(String(id ?? 'unknown'), result.state)
          if (result.reminder) {
            // payload 里没有 agent（`session/event` 只给 session），走 `agents.get(id)`。
            const agent = resolveAgent(id, undefined)
            const sent = sendReminder(agent, result.reminder)
            const st = result.state
            ctx.logger?.info?.(
              `progress: 会话 ${String(id ?? '-').slice(0, 12)} 回合 ${st.turn ?? '?'} 第 ${st.step} 步 ` +
              `判定 ${levelLabel(result.reminder.level)}（提醒 ${st.reminders}/${settings.maxRemindersPerTurn}，${sent ? '已送入下一步' : '未送达'}）`,
            )
          }
        } catch (error) {
          ctx.logger?.warn?.(`progress: session/event 处理失败（已忽略）：${String(error?.message ?? error)}`)
        }
      })
      return typeof off === 'function' ? [off] : []
    })
    return () => {
      for (const dispose of exec) {
        try {
          dispose()
        } catch {
          // 清理阶段异常忽略。
        }
      }
    }
  }, 'progress: 进度自检（事件订阅）')

  // 启动时清掉已不在管（被回收）的会话状态；有界上限 200。
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (states.size <= 200) return
      const keep = new Set([...states.keys()].slice(-200))
      for (const key of [...states.keys()]) if (!keep.has(key)) states.delete(key)
    }, 60_000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'progress: 状态上限清理')

  // 只读工具：让模型/人可以问"这个会话现在在做什么、有没有打转、下一步建议"。
  ctx.tools.register({
    name: 'progress_check',
    description: '进度自检（只读）：报告本会话现在在做什么、是否在重复同一调用（原地打转）、下一步建议。不停止、不改会话。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选：查哪个会话；不给就查调用方自己' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
          details: {},
        },
        required: ['ok', 'summary'],
        additionalProperties: false,
      },
      render(_args, value) {
        const lines = [String(value?.summary ?? '(没有输出)')]
        if (value?.details !== undefined) lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      let id = typeof args?.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : null
      if (!id) id = exec?.agent?.id ?? exec?.agent?.session?.id ?? null
      if (!id) {
        return { ok: false, summary: '拿不到会话 id（未传 sessionId，也不在会话内调用）。', details: { hint: hintFor(LEVEL_OK) } }
      }
      const state = states.get(String(id))
      if (!state) {
        return { ok: true, summary: `会话 ${String(id).slice(0, 12)} 还没经过进度事件（可能不在本进程里）。`, details: null }
      }
      const view = describeState(state, settings)
      const summary = [
        `会话 ${String(id).slice(0, 12)}｜回合 ${view.turn ?? '?'} 第 ${view.step} 步｜判定：${view.levelLabel}`,
        `最近 ${view.window} 次结果里有 ${view.distinctCalls} 种调用、${view.distinctResults} 种结果；连续相同调用 ${view.run} 次`,
        `已连续 ${view.silentSteps} 步没有给用户说明；已提醒 ${view.reminders} 次`,
        view.hint,
      ].join('\n')
      return { ok: true, summary, details: view }
    },
  })

  ctx.logger?.info?.(
    `progress: 已启用（窗口 ${settings.windowSize}；打转阈值 调用≤${settings.loopMaxCalls} 且 结果≤${settings.loopMaxResults}；` +
    `每回合最多提醒 ${settings.maxRemindersPerTurn} 次）`,
  )
}

// 导出给测试：纯函数在 `src/detect.js`，这里只补回提醒消息构造。
export {
  DEFAULTS,
  LEVEL_OK,
  applySessionEvent,
  buildReminder,
  describeState,
  emptySession,
  evaluateWindow,
  hintFor,
  levelLabel,
  normalizeConfig,
  resultSignature,
}
