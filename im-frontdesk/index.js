/**
 * dsh-plugin-im-frontdesk — host-side entry point.
 *
 * Two things, for sessions that arrive over an IM channel:
 *   1. a system-prompt section that makes the main agent behave like a front
 *      desk — acknowledge first, hand heavy work to subagents, keep the reply
 *      loop short;
 *   2. a **hard gate** on the call site (`src/gate.js`): the first two tool
 *      calls of a turn are refused until the model has said something to the
 *      user. The section alone was not enough — on the real channel the model
 *      read it and still ran tools for 60+ seconds without one visible word.
 *
 * Why a system-prompt section and not an injected message:
 *   - it lands in the system prompt of **every** request, not once in the
 *     history, so it cannot be "pushed out" of the context window;
 *   - it needs no timing trick (no "inject before turn one"), so a single-turn
 *     IM conversation still sees it;
 *   - the text is evaluated per request, so editing the md file takes effect
 *     immediately, without touching code or restarting.
 *
 * Boundaries:
 *   - read-only on disk: it writes no files and changes no config;
 *   - IM top-level only: `im:` sessions get both halves; subagents and normal
 *     web sessions get neither;
 *   - bounded: at most 2 denials per turn, then the gate opens by itself;
 *   - **never throws**: assembly-time exceptions would kill every request, so
 *     the plugin degrades to "registered but empty" / "gate not installed" at
 *     worst.
 */

import fs from 'node:fs'

import { createInstructionsReader, createSectionText } from './src/instructions.js'
import { createGate } from './src/gate.js'
import { SECTION_NAME, normalizeSettings } from './src/settings.js'

export const name = 'im-frontdesk'

/**
 * Hard dependency on `systemPrompt`: without it this text has nowhere to go.
 * Declaring the dependency (rather than probing with `ctx.get`) makes Cordis
 * call `apply` only once the service is ready — a soft probe would degrade
 * into "sometimes silently inactive", which is exactly the failure mode this
 * plugin must not have.
 *
 * `tools` is not declared here on purpose: the gate lives in each **agent's own
 * scope** (`agent.ctx.inject(['tools'], …)`), so the global layer needs nothing.
 */
export const inject = ['systemPrompt']

/**
 * Register the section and wire the gate. Body reading and session detection are
 * in `src/`, so this file stays readable at a glance.
 *
 * @param {object} ctx Cordis plugin context
 * @param {object} [config] this row's config from the profile
 */
export function apply(ctx, config = {}) {
  try {
    const settings = normalizeSettings(config)

    if (!settings.enabled) {
      ctx?.logger?.info?.('im-frontdesk: 已关闭（配置 enabled: false）')
      return
    }
    if (typeof ctx?.systemPrompt?.section !== 'function' || typeof ctx?.effect !== 'function') {
      ctx?.logger?.warn?.('im-frontdesk: 宿主没有提供 systemPrompt.section()/effect()，本插件不生效（只跳过，不算错误）')
      return
    }

    const gate = createGate({ logger: ctx.logger })
    const read = createInstructionsReader({
      file: settings.instructionsFile,
      maxChars: settings.maxChars,
      logger: ctx.logger,
      io: fs,
    })
    const text = createSectionText({ settings, read })

    ctx.effect(() => {
      const section = ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: settings.order,
        // Human-language body must not be treated as a template: a literal
        // `{{...}}` would otherwise fail interpolation for every request.
        interpolate: false,
        text,
      })
      const unsubscribes = wireGate(ctx, gate)

      return () => {
        for (const off of unsubscribes) safeCall(off)
        safeCall(() => section?.dispose?.())
        gate.disposeAll()
      }
    }, 'im-frontdesk: IM 前台系统提示词段 + 硬闸门（每轮最多拒 2 次工具调用）')

    ctx.logger?.info?.(
      `im-frontdesk: 已挂载系统提示词段「${SECTION_NAME}」（order=${settings.order}，` +
      `正文 ${settings.instructionsFile}，仅 IM 会话）+ 硬闸门（每轮最多拒 2 次工具调用，直到模型先说话）`,
    )
  } catch (error) {
    // Loading a plugin must never take the host down; one warn line is enough.
    try {
      ctx?.logger?.warn?.(`im-frontdesk: 装配失败，本次跳过：${String(error?.message ?? error)}`)
    } catch {
      // Nothing left to do.
    }
  }
}

/**
 * Subscribe the three session events the gate needs.
 *
 * `agent/created` is a **serial** event: a throw would fail agent creation, and
 * the injected Fiber must be awaited, otherwise the first request assembly can
 * race ahead of the gate. Every handler is wrapped anyway — a gate is a nicety,
 * a broken session is not.
 *
 * @returns {Array<() => void>} unsubscribe functions (possibly empty)
 */
function wireGate(ctx, gate) {
  if (typeof ctx?.on !== 'function') {
    safeWarn(ctx, 'im-frontdesk: 宿主没有提供 ctx.on()，本次不装硬闸门（系统提示词段照常）')
    return []
  }

  const offs = []
  offs.push(ctx.on('agent/created', async ({ agent } = {}) => {
    try {
      await gate.install(agent)
    } catch (error) {
      safeWarn(ctx, `im-frontdesk: 安装硬闸门失败（已忽略，不影响会话）：${describe(error)}`)
    }
  }))

  offs.push(ctx.on('agent/disposed', ({ agent } = {}) => {
    try {
      gate.uninstall(agent)
    } catch (error) {
      safeWarn(ctx, `im-frontdesk: 清理硬闸门失败（已忽略）：${describe(error)}`)
    }
  }))

  offs.push(ctx.on('session/event', (session, event) => {
    try {
      gate.onEvent(session, event)
    } catch {
      // Observation only: never fail the turn.
    }
  }))

  return offs
}

function safeCall(fn) {
  try {
    fn?.()
  } catch {
    // Nothing to do: dispose paths must not throw during teardown.
  }
}

function safeWarn(ctx, message) {
  try {
    ctx?.logger?.warn?.(message)
  } catch {
    // A failing logger must not break assembly.
  }
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
