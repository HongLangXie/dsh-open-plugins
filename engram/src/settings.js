/**
 * 配置与默认值。
 *
 * 默认值写在插件里，profile 只写差异（DSH 插件规范 第七节 第 1 条）。
 */
import path from 'node:path'

import { resolveDshHome } from './home.js'

/** 系统提示词段的稳定名字；同层重复注册会抛错，所以它只有这一处定义。 */
export const SECTION_NAME = 'engram:user-memory'

/**
 * 默认段位 5：紧跟部署人设（order 0），在 preface 的常设指令（order 10）之前。
 * 「你是谁」比「怎么做事」更根本，所以记忆排在常设指令前面。
 */
export const DEFAULT_ORDER = 5

/** 注入预算：1200 字符 / 12 条 / 单条 100 字符（设计文档 第三节）。 */
export const DEFAULT_MAX_CHARS = 1200
export const DEFAULT_MAX_ENTRIES = 12
export const DEFAULT_MAX_CHARS_PER_ENTRY = 100

/** 记忆库总量上限；超了由 consolidate 归档最低权重的条目，不无限膨胀。 */
export const DEFAULT_MAX_TOTAL_ENTRIES = 200

/** 写入时判"同一条"的相似度（包含度，不是 Jaccard）。 */
export const DEFAULT_DEDUPE_THRESHOLD = 0.6
/** 整合时判"该合并"的相似度，比写入更严：宁可两条并存，也不要合错。 */
export const DEFAULT_CONSOLIDATE_THRESHOLD = 0.75

/**
 * @param {object} [config] profile 里这一行的 config
 * @param {NodeJS.ProcessEnv} [env] 测试可注入
 */
export function normalizeSettings(config = {}, env = process.env) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    enabled: raw.enabled !== false,
    order: finiteNumber(raw.order, DEFAULT_ORDER),
    maxChars: positiveInt(raw.maxChars, DEFAULT_MAX_CHARS),
    maxEntries: positiveInt(raw.maxEntries, DEFAULT_MAX_ENTRIES),
    maxCharsPerEntry: positiveInt(raw.maxCharsPerEntry, DEFAULT_MAX_CHARS_PER_ENTRY),
    maxTotalEntries: positiveInt(raw.maxTotalEntries, DEFAULT_MAX_TOTAL_ENTRIES),
    dedupeThreshold: ratio(raw.dedupeThreshold, DEFAULT_DEDUPE_THRESHOLD),
    consolidateThreshold: ratio(raw.consolidateThreshold, DEFAULT_CONSOLIDATE_THRESHOLD),
    memoryDir: resolveMemoryDir(raw.memoryDir, env),
    // 子智能体默认不吃这段：它们只有一件活，给它们讲"使用者的长期偏好"是噪音。
    skipSubagents: raw.skipSubagents !== false,
    // 自动学习：从使用者自己的消息里提取方向。默认开，但判据很保守（src/extract.js）。
    autoLearn: raw.autoLearn !== false,
    // 将来吞掉 preface 的开关：默认关，两边同时注入会重复。
    takeoverPreface: raw.takeoverPreface === true,
    prefaceFile: resolvePrefaceFile(raw.prefaceFile, env),
  }
}

/**
 * 记忆目录。默认 `<DSH_HOME>/engram` —— **一个目录，所有工作区共享**。
 *
 * 这是"全 DSH 互通"的落点：不按 workspace 分目录，所以换工作区、换会话读到的是同一份。
 *
 * @param {unknown} value
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveMemoryDir(value, env = process.env) {
  const text = typeof value === 'string' && value.trim() ? value.trim() : ''
  if (text) return path.resolve(text)
  return path.join(resolveDshHome(env), 'engram')
}

/**
 * preface 的正文文件（只在 `takeoverPreface: true` 时读）。
 *
 * @param {unknown} value
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolvePrefaceFile(value, env = process.env) {
  const text = typeof value === 'string' && value.trim() ? value.trim() : ''
  if (text) return path.resolve(text)
  return path.join(resolveDshHome(env), 'preface', 'instructions.md')
}

function finiteNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function ratio(value, fallback) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback
}
