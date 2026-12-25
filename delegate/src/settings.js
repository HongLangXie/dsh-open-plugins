/**
 * 配置与默认值 + **三档**口径。
 *
 * 2026-11-16 的需求：
 * 子智能体的数量不固定，按档次分为关闭、加速、加急三档……然后根据实际情况安排子智能体。
 * 交互上类似便捷插入关键词，使用者的体感就是按键选档次。
 *
 * 所以档次不是"固定派几个"，而是**允许/鼓励用多少并发**的口径：
 *
 *   | 档次 | 什么时候用 | 行为 |
 *   | :--- | :--- | :--- |
 *   | `off`  关闭 | 平时、不急的活 | 什么都不做（等于插件不存在） |
 *   | `speed` 加速 | 想快一点 | 判为"该拆"时至少派 **2** 个（一般 2–3 片）；判据沿用大工程/长活 |
 *   | `rush` 加急 | 赶时间、要尽快看到结果 | 判据**更早触发**（更小的文件数/更短的时长/更少的调用）；至少派 **3** 个（一般 3–6 片） |
 *
 * **数量不固定**：插件的"牙齿"只管**下限**（不够就拒一次读），上不封顶——派几片由模型
 * 按任务实际情况决定，理由里写的是"≥N（这一档 2–3 片）"这种区间，不是死数字。
 */
import { normalizeLevel } from './session-mode.js'

/** 解释段的段名与段位：紧跟 preface 的常设指令（10）之后、工具指导（≥1000）之前。 */
export const NOTICE_SECTION = 'delegate:adaptive'
export const DEFAULT_NOTICE_ORDER = 11

/** 三档。`off` 是默认档（新会话一律关）。 */
export const LEVELS = Object.freeze(['off', 'speed', 'rush'])
export const DEFAULT_LEVEL = 'off'

/** 改文件的工具：判定为"该拆"时禁掉。 */
export const WRITE_TOOLS = Object.freeze(['edit', 'write'])

/** "读"类工具：还没派人时，连读超过预算、或长活到点，就会被**硬拒一次**。 */
export const READ_TOOLS = Object.freeze(['read', 'grep', 'glob'])

/**
 * **委派死锁的逃生舱——不能删。**
 *
 * 为什么必须单独列出来：主智能体被判为"该拆"时，它自己不能改文件；如果这时
 * `subagent` / `subagent_fork` 也不能用，它就只剩两条路——空转，或者用 `pwsh` 绕。
 * 2026-10-30 真机事故就是这个形态：一次重启后模型手里没有任何宿主工具，
 * 调 `subagent` 直接 `unknown tool`，会话完全无法推进（详见设计说明第十一节）。
 *
 * 所以这两个名字必须**在任何拒绝逻辑之前**放行，且任何版本都不许把它们写进
 * `tools.restrict({ deny })` / `tools.restrict({ allow })` 的缺口里。删掉它们的后果
 * 不是"少一个便利工具"，是**把会话锁死**：既不能自己动手，也不能派人动手。
 *
 * 注意：`tools.restrict()` 会从模型视图里**隐藏**工具，不是"调用时拒绝"；一旦隐藏，
 * 本插件的 `guard` 也救不回来（guard 只能拒绝已存在的工具调用）。所以本插件坚持
 * 只用 `guard`，不用 `restrict`（源码审计测试 `test/delegate.escape.test.mjs` 守着）。
 */
export const ESCAPE_TOOLS = Object.freeze(['subagent', 'subagent_fork'])

/**
 * 只读观察类工具：看子智能体状态用。
 *
 * 它们**永远放行**，但**不计入** `dispatched`——"看一眼状态"不等于"派了活"，
 * 不能拿它凑并行度下限。
 */
export const OBSERVE_TOOLS = Object.freeze(['subagent_status_list', 'subagent_status_ledger'])

/** 派活类工具：出现即表示它已经在委派；`workflow` 按一次批量计入。 */
export const DELEGATE_TOOLS = Object.freeze([...ESCAPE_TOOLS, 'workflow'])

/** 任何模式、任何状态下都不允许拒绝的工具 = 逃生舱 + 只读观察。 */
export const ALWAYS_ALLOW_TOOLS = Object.freeze([...DELEGATE_TOOLS, ...OBSERVE_TOOLS])

/**
 * 两档的判据与并行度下限。
 *
 * `band` 是**给人看的口径与给模型看的区间**，`minSubagents` 才是插件真正执行的下限。
 * 加急档的阈值全部更早：文件数更少、时长更短、调用更少——"要加急"就该更早开始并行。
 */
export const LEVEL_PRESETS = Object.freeze({
  speed: Object.freeze({
    label: '加速',
    band: Object.freeze([2, 3]),
    bigFileCount: 200,
    readBudget: 8,
    longRunMs: 120000,
    longCalls: 24,
    minSubagents: 2,
    minBatchDenials: 1,
  }),
  rush: Object.freeze({
    label: '加急',
    band: Object.freeze([3, 6]),
    bigFileCount: 100,
    readBudget: 5,
    longRunMs: 60000,
    longCalls: 12,
    minSubagents: 3,
    minBatchDenials: 1,
  }),
})

/** 一轮里最多拒几次（防止死锁：模型就是不肯拆时，最终放行）。 */
export const DEFAULT_MAX_DENIALS = 3

/**
 * **写锁的独立硬上限**：写锁不占用读的 `maxDenials` 额度，到顶后放行。
 *
 * 为什么必须独立：0.2.0 里写锁直接 `return`、一次都不计数，于是 `maxDenials` 管不到它，
 * 大工程里 `edit`/`write` 会被**永久**拒绝——"绝不把会话锁死"对写路径是假的。
 */
export const DEFAULT_MAX_WRITE_DENIALS = 8

/**
 * **懒建会话的"空闲即开新轮"阈值**（毫秒）。
 *
 * 有些会话拿不到 `turn/start`（IM / 远程工作区等），状态是懒建的：不设这一条，
 * `denials` 只增不减（拒够次数后终身放行）、`long` 一旦置真就永久、`startedAt` 停在首次创建时刻
 * （几天后解释段会写"本轮已跑 1440 分 0 秒"）。距上次调用超过这么久就当作新的一轮。
 * `0` = 关掉自动开新轮。
 */
export const DEFAULT_LAZY_TURN_GAP_MS = 600000

/** 规模探针的上限：最多遍历多少个目录项；同一 cwd 的缓存时长。 */
export const DEFAULT_PROBE_MAX_ENTRIES = 20000
export const DEFAULT_PROBE_TTL_MS = 60000

/** 兼容旧的单档配置名（0.2.x 的扁平字段）；现在它们只在对应档没写 `presets` 时生效。 */
export const DEFAULT_BIG_FILE_COUNT = LEVEL_PRESETS.speed.bigFileCount
export const DEFAULT_READ_BUDGET = LEVEL_PRESETS.speed.readBudget
export const DEFAULT_LONG_RUN_MS = LEVEL_PRESETS.speed.longRunMs
export const DEFAULT_LONG_CALLS = LEVEL_PRESETS.speed.longCalls
export const DEFAULT_MIN_SUBAGENTS = LEVEL_PRESETS.speed.minSubagents
export const DEFAULT_MIN_BATCH_DENIALS = LEVEL_PRESETS.speed.minBatchDenials

/**
 * 某一档的解释段正文（**纯静态文案**）。
 *
 * ⚠️ 这段会被打进 **system prompt**：prompt caching 的前提是请求前缀**逐字节相同**，
 * 所以这里**一个随轮次变化的数字都不许有**（时长 / 调用次数 / 文件数 / 已派几个……）。
 * 档位只由人按键切换，所以不同档各有一份稳定文案，切换那一次最多失效一次缓存。
 *
 * @param {'speed' | 'rush'} level
 * @returns {string}
 */
export function defaultNotice(level) {
  const preset = LEVEL_PRESETS[level] ?? LEVEL_PRESETS.speed
  const [low, high] = preset.band
  return [
    `## 多子任务模式（本会话档次：${preset.label}）`,
    '',
    '- 判据是机械的：**工作区文件数 / 本轮已跑时长 / 本轮工具调用次数**，任一超阈值就判“该拆”。',
    `- 判“该拆”时：\`edit\`/\`write\` 会被拒（要改文件请派子智能体）；读类可能被硬拒一次。`,
    `- 该拆时请在**同一条**消息里并发 **≥${low} 个** \`subagent\`（这一档一般 ${low}–${high} 片，` +
    '具体几片按任务实际情况定：能拆几片就几片，别为了凑数硬拆）。',
    '- `subagent` / `subagent_fork` / `workflow` 与只读的 `subagent_status_*` **永远可用**：本插件从不隐藏工具，也不会拒绝它们。',
    '- 本轮的**具体数字**（已跑多久、几次调用、已派几个）不在本段，会写在**拒绝理由**里；被拒时看那段。',
    '- 这个档次是**按会话**的：改档（会话头部按钮 / Ctrl+Alt+M 循环、Ctrl+Alt+1/2/3 直选）后本段随之变化。',
  ].join('\n')
}

/** 旧的单档文案（保留导出，避免外部引用断掉）；等价于"加速"档。 */
export const DEFAULT_NOTICE = defaultNotice('speed')

/**
 * @param {object} [config]
 */
export function normalizeSettings(config = {}) {
  const raw = config && typeof config === 'object' ? config : {}
  const presetInput = raw.presets && typeof raw.presets === 'object' ? raw.presets : {}
  return {
    enabled: raw.enabled !== false,
    // 单档时代的 `mode: always` 仍认：它等价于"每一轮都判为该拆"，与档次叠加。
    mode: normalizeMode(raw.mode),
    maxDenials: positiveInt(raw.maxDenials, DEFAULT_MAX_DENIALS),
    // 写锁的独立上限：不占用上面的 maxDenials，到顶就放行（否则大工程里 edit/write 永久被拒）。
    maxWriteDenials: positiveInt(raw.maxWriteDenials, DEFAULT_MAX_WRITE_DENIALS),
    // 懒建会话（拿不到 turn/start）：距上次调用超过这么久就当作新的一轮（0 = 关掉）。
    lazyTurnGapMs: nonNegativeInt(raw.lazyTurnGapMs, DEFAULT_LAZY_TURN_GAP_MS),
    // 规模探针的有界参数：最多走多少个目录项、同一 cwd 缓存多久。
    probeMaxEntries: positiveInt(raw.probeMaxEntries, DEFAULT_PROBE_MAX_ENTRIES),
    probeTtlMs: positiveInt(raw.probeTtlMs, DEFAULT_PROBE_TTL_MS),
    // 长活是否也禁改文件（`false` = 长活只放开读、不禁写）。
    writeLockOnLong: raw.writeLockOnLong !== false,
    // 只用于启动日志，避免在日志里重复写死工具名。
    denyToolsHint: WRITE_TOOLS.join(' / '),
    // 子智能体一律不判、不动：它们必须保留 edit/write 与自由读取。
    skipSubagents: raw.skipSubagents !== false,
    notice: raw.notice !== false,
    noticeOrder: finiteNumber(raw.noticeOrder, DEFAULT_NOTICE_ORDER),
    // 自定义解释段文案：给了就**两档共用**一份（高级用法；默认按档各一份）。
    noticeText: nonEmpty(raw.noticeText),
    // 两档的数值：默认 ← 旧的扁平字段（兼容 0.2.x）← `presets.<档>.*`
    presets: {
      speed: normalizePreset(presetInput.speed, LEVEL_PRESETS.speed, {
        bigFileCount: raw.bigFileCount,
        readBudget: raw.readBudget,
        longRunMs: raw.longRunMs,
        longCalls: raw.longCalls,
        minSubagents: raw.minSubagents,
        minBatchDenials: raw.minBatchDenials,
      }),
      rush: normalizePreset(presetInput.rush, LEVEL_PRESETS.rush, {}),
    },
  }
}

/**
 * 某一档实际生效的数值（`off` 返回 undefined —— 那一档什么都不做）。
 *
 * @param {ReturnType<typeof normalizeSettings>} settings
 * @param {string} level
 * @returns {object | undefined}
 */
export function settingsForLevel(settings, level) {
  const key = normalizeLevel(level)
  if (key === 'off') return undefined
  const preset = settings.presets?.[key] ?? LEVEL_PRESETS[key]
  return {
    ...settings,
    level: key,
    label: preset.label,
    band: preset.band,
    bigFileCount: preset.bigFileCount,
    readBudget: preset.readBudget,
    longRunMs: preset.longRunMs,
    longCalls: preset.longCalls,
    minSubagents: preset.minSubagents,
    minBatchDenials: preset.minBatchDenials,
  }
}

/** 某一档的解释段文案：自定义文案优先（两档共用），否则每档一份。 */
export function noticeTextFor(settings, level) {
  const key = normalizeLevel(level)
  if (key === 'off') return ''
  if (typeof settings.noticeText === 'string' && settings.noticeText.trim()) return settings.noticeText
  return defaultNotice(key)
}

/** `adaptive` = 按规模/时长判；`always` = 每轮都禁改文件（但仍不限制读）；未知值回落 adaptive。 */
export function normalizeMode(value) {
  return value === 'always' || value === 'adaptive' ? value : 'adaptive'
}

function normalizePreset(given, defaults, legacy) {
  const input = given && typeof given === 'object' ? given : {}
  const pick = (field, fallback, allowZero = false) => {
    const fromPreset = input[field]
    if (Number.isFinite(fromPreset) && (allowZero ? fromPreset >= 0 : fromPreset > 0)) return Math.floor(fromPreset)
    const fromLegacy = legacy?.[field]
    if (Number.isFinite(fromLegacy) && (allowZero ? fromLegacy >= 0 : fromLegacy > 0)) return Math.floor(fromLegacy)
    return fallback
  }
  return {
    label: defaults.label,
    band: defaults.band,
    bigFileCount: pick('bigFileCount', defaults.bigFileCount),
    readBudget: pick('readBudget', defaults.readBudget),
    longRunMs: pick('longRunMs', defaults.longRunMs, true),
    longCalls: pick('longCalls', defaults.longCalls, true),
    minSubagents: pick('minSubagents', defaults.minSubagents),
    minBatchDenials: pick('minBatchDenials', defaults.minBatchDenials, true),
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function finiteNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** 允许 0 的整数：用于"0 = 关掉这条判据"。 */
function nonNegativeInt(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}
