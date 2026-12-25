/**
 * 配置与默认值。
 *
 * 默认值写在插件里，profile 只写差异（docs/设计/插件规范.md 第七节 第 1 条）。
 */
import path from 'node:path'

import { resolveDshHome } from './home.js'
import { modesFilePath } from './session-mode.js'

/** 系统提示词段的稳定名字；同层重复注册会抛错，所以它只有这一处定义。 */
export const SECTION_NAME = 'preface:standing-orders'

/**
 * 默认落点：紧跟部署人设（order 0）之后、任何工具指导之前（工具段从 1000 起）。
 * 放在这里是为了让它读起来像"身份的一部分"，而不是一条附注。
 */
export const DEFAULT_ORDER = 10

/** 正文上限（字符）。它只防呆，不是常规裁剪；超出会截断并留一行说明。 */
export const DEFAULT_MAX_CHARS = 8000

/**
 * @param {object} [config] profile 里这一行的 config
 * @param {NodeJS.ProcessEnv} [env] 测试可注入
 * @returns {{ enabled: boolean, order: number, maxChars: number, instructionsFile: string, modesFile: string, skipSubagents: boolean }}
 */
export function normalizeSettings(config = {}, env = process.env) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    enabled: raw.enabled !== false,
    order: finiteNumber(raw.order, DEFAULT_ORDER),
    maxChars: positiveInt(raw.maxChars, DEFAULT_MAX_CHARS),
    instructionsFile: resolveInstructionsFile(raw.instructionsFile, env),
    // 「多子任务模式」开关文件：真相由 `delegate` 写，这里只读；留个口子方便测试与换机器。
    modesFile: resolveModesFile(raw.modesFile, env),
    // 子智能体默认不吃这段：它们拿不到委派能力（maxDepth 默认 1），
    // 给它们讲"先拆任务、派子智能体"只会制造噪音和无效调用。
    skipSubagents: raw.skipSubagents !== false,
  }
}

/**
 * 正文来源。
 *
 * 默认 `<DSH_HOME>/preface/instructions.md` —— **一个文件，所有工作区**。
 * 这是它相对"每个工作区写 AGENTS.md"的全部意义：使用者只需要维护一份。
 *
 * @param {unknown} value 配置里的相对/绝对路径
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveInstructionsFile(value, env = process.env) {
  const text = typeof value === 'string' && value.trim() ? value.trim() : ''
  if (text) return path.resolve(text)
  return path.join(resolveDshHome(env), 'preface', 'instructions.md')
}

/**
 * 「多子任务模式」开关文件：默认 `<DSH_HOME>/delegate/sessions.json`（与 `delegate` 同一份）。
 *
 * @param {unknown} value 配置里的相对/绝对路径
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveModesFile(value, env = process.env) {
  const text = typeof value === 'string' && value.trim() ? value.trim() : ''
  if (text) return path.resolve(text)
  return modesFilePath(env)
}

function finiteNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}
