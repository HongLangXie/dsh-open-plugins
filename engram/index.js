/**
 * engram — 使用者的长期记忆（单记忆，全 DSH 互通）。
 *
 * **它解决的是"我知道他的规矩，但执行时不照做"**：`preface` 把规矩写进系统提示词，
 * `charter` 只做工作区自检——两者都只是"念规矩"，没有记忆、不会随互动进化。
 * engram 补的是那一层：**记住使用者是谁、要什么、喜欢怎么做，并在后续会话里按那个风格做事。**
 *
 * 三件事，只有三件：
 *   1. **注入**：每个顶层会话的系统提示词里带一段记忆摘要（`ctx.systemPrompt.section()`，
 *      改 `memory.md` 下一步就生效，不用重启）；
 *   2. **工具**：9 个工具让 AI 主动记、查、改、删、提议、确认、整合；
 *   3. **自动学习**：从使用者自己的话里提取「方向」（不是「这轮干了什么」），直接进正式记忆。
 *
 * 边界（设计文档）：
 *   - **单记忆**：不按 workspace 隔离，所有工作区共享 `<DSH_HOME>/engram/`；
 *   - **记方向不记细节**：五道闸门，宁可少记不要记错；
 *   - **插件自身的问题不进记忆库**，进 `RULES.md`；
 *   - **绝不抛**：组装期抛异常会打死每个请求；
 *   - 子智能体默认跳过。
 */

import { createLearner } from './src/learn.js'
import { createSectionText } from './src/inject.js'
import { normalizeSettings, SECTION_NAME } from './src/settings.js'
import { createStore } from './src/store.js'
import { registerTools } from './src/tools.js'

export const name = 'engram'

/**
 * 硬依赖 `systemPrompt`（注入无处安放）与 `tools`（记忆工具是核心能力）。
 * 声明依赖而不是 `ctx.get` 软取，让 Cordis 保证服务就绪后才调 `apply`——
 * 软取在这里会退化成"偶尔静默不生效"，那正是要根除的毛病（插件规范 第五节）。
 */
export const inject = ['systemPrompt', 'tools']

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('engram: 已关闭（配置 enabled: false）')
    return
  }

  const store = createStore({ dir: settings.memoryDir, logger: ctx.logger })

  // ---- 1. 系统提示词段 ----
  if (typeof ctx.systemPrompt?.section === 'function') {
    const sectionText = createSectionText({
      settings,
      readMemory: () => store.readMemory(),
      readPending: () => store.readPending(),
    })

    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: SECTION_NAME,
          order: settings.order,
          // 记忆正文是人话，可能含 `{{…}}`。宿主的插值规则是严格的——未知变量会抛，
          // 抛了就是每个请求都组装失败。关掉插值，正文按字面保留。
          interpolate: false,
          text: sectionText,
        }),
      'engram: 使用者记忆（系统提示词段）',
    )
  } else {
    ctx.logger?.warn?.('engram: 宿主没有提供 systemPrompt.section()，注入不生效（工具仍然可用）')
  }

  // ---- 2. 记忆工具 ----
  if (typeof ctx.tools?.register === 'function') {
    registerTools({ ctx, settings, store, logger: ctx.logger })
  } else {
    ctx.logger?.warn?.('engram: 宿主没有提供 tools.register()，记忆工具不生效')
  }

  // ---- 3. 自动学习 ----
  if (settings.autoLearn) {
    const learner = createLearner({ settings, store, logger: ctx.logger })
    ctx.effect(() => {
      const dispose = ctx.on('session/event', (session, event) => {
        // Fire and forget：会话永远不该等学习，也不该被它打扰。
        void Promise.resolve()
          .then(() => learner.handle(session, event))
          .catch((error) => {
            try {
              ctx.logger?.warn?.(`engram: 自动学习异常（已忽略）：${String(error?.message ?? error)}`)
            } catch {
              // 日志失败不影响会话。
            }
          })
      })
      return () => {
        try {
          dispose?.()
        } catch {
          // 卸载清理尽力而为。
        }
      }
    }, 'engram: 自动学习')
  }

  const location = store.location()
  ctx.logger?.info?.(
    `engram: 已启用（记忆目录 ${location.dir}；注入上限 ${settings.maxChars} 字符 / ${settings.maxEntries} 条；` +
    `自动学习=${settings.autoLearn}；子智能体跳过=${settings.skipSubagents}；接管 preface=${settings.takeoverPreface}）`,
  )
}
