/**
 * 插件自己的设置：**保留期档位** + 触发方式 + 连带清理开关。
 *
 * 存在 `<DSH_HOME>/session-gc/settings.json`，形态是**裸 JSON 对象**
 * （与 `residue` / `git-backup` 一致）。profile 里传进来的 `config` 只当**兜底默认值**。
 *
 * 为什么自己存一份而不用 `cordis.patch.yml`：那是 profile 的配置覆盖层，
 * 用代码去改它的 YAML 会把使用者的注释与格式一起搅乱；自己一份 JSON 更干净，界面也能直接读写。
 *
 * ## 保留期为什么是固定档位
 *
 * 保留期采用固定档位（3 年、2 年、1 年、6 个月、3 个月、1 个月）——**六档，不接受自由输入**。
 * 理由与 `residue` 的间隔档位同源：删除是不可恢复的动作，档位一眼看得出上限；
 * 而"随手填个 0 天"正是无界写法，会让插件的第一次定时就把全部归档会话删光。
 *
 * ## 时间基准为什么是「最后活动时间」
 *
 * DSH 的 `archivedSessionIds` 只是一个**字符串数组**，没有归档时间戳（实测：`global` 只有
 * `initialized` / `workspaceIds` / `archivedSessionIds` / `pinnedSessionIds` 四个键）。
 * 所以"归档了多久"只能近似。本插件用**会话文件的 mtime**（最后一次写入 = 最后一次活动），
 * 并且把口径写进界面与证据：它衡量的是"多久没动过"，不是"归档了多久"。
 * `settings.ageBasis` 允许在 `mtime` 与 `createdAt`（会话头里的创建时间）之间切换。
 */

/**
 * 保留期档位。`days` 是这个档位折算的天数，`label` 是界面上显示的字。
 *
 * 折算用 30 / 365 天而不是精确月份，是为了让"删到哪一天"可复现：
 * 精确月份会让同一条设置在二月份比一月份早删两天，那不是一个能解释给使用者的数字。
 */
export const RETENTION_TIERS = Object.freeze([
  Object.freeze({ id: '1m', days: 30, label: '1 个月' }),
  Object.freeze({ id: '2m', days: 60, label: '2 个月' }),
  Object.freeze({ id: '3m', days: 90, label: '3 个月' }),
  Object.freeze({ id: '6m', days: 180, label: '6 个月' }),
  Object.freeze({ id: '1y', days: 365, label: '1 年' }),
  Object.freeze({ id: '2y', days: 730, label: '2 年' }),
  Object.freeze({ id: '3y', days: 1095, label: '3 年' }),
])

/** 合法的档位 id 列表（含"不自动删"）。 */
export const RETENTION_IDS = Object.freeze(['off', ...RETENTION_TIERS.map((tier) => tier.id)])

/**
 * 默认档位：**off**。
 *
 * 删除不可恢复，所以"装好就按某个档位定时删"不是本插件的默认行为——
 * 使用者必须自己选一次档位，才会开始按时间清。
 */
export const DEFAULT_RETENTION_ID = 'off'

/** 触发方式：`manual` = 只按按钮；`scheduled` = 到点自己清。 */
export const TRIGGERS = Object.freeze(['manual', 'scheduled'])

/** 定时的检查间隔档位（天）。**固定三档**。 */
export const INTERVAL_TIERS = Object.freeze([1, 3, 7])

/** 触发频率下限：**不得低于每天一次**（不许秒级/分钟级轮询）。 */
export const MIN_INTERVAL_DAYS = 1

/** 档位上限（最大的那一档）。 */
export const MAX_INTERVAL_DAYS = 7

export const DEFAULT_INTERVAL_DAYS = 1

/** 年龄基准：会话文件的 mtime（默认）或会话头的 createdAt。 */
export const AGE_BASES = Object.freeze(['mtime', 'createdAt'])

export const DEFAULT_AGE_BASIS = 'mtime'

/**
 * 单次执行的上限（有界规则，与 `residue` 同源）。
 *
 * 两个都设上限：只限条数，一个 20 MB 的会话就能让一轮清理变得难以解释；
 * 只限字节，一千个 1 KB 的空会话又能让一轮跑很久。
 */
export const MAX_SESSIONS_PER_RUN = 50

export const MAX_BYTES_PER_RUN = 512 * 1024 * 1024

export const DEFAULT_SETTINGS = Object.freeze({
  retentionTier: DEFAULT_RETENTION_ID,
  trigger: 'manual',
  checkIntervalDays: DEFAULT_INTERVAL_DAYS,
  ageBasis: DEFAULT_AGE_BASIS,
  /** 连带清理该会话的临时目录（spill）。默认**开**：它就是本插件的卖点之一。 */
  cleanTempFiles: true,
  /** 连带清理孤儿临时目录（对不上任何现存会话的 spill 目录）。默认**关**：它不属于任何会话，删它要人明确同意。 */
  cleanOrphanTempFiles: false,
  /**
   * 连带清理**临时产物**（`%TEMP%` 下 `dsh-*` 目录里超过保留期的那些）。
   *
   * 默认**开**：需求是把测试代码这类临时试验产物一并清理。
   * 只按**年龄**清（超过保留期天数），且跳过最近 2 小时内动过的（可能正在用）；
   * 认不出归属的东西不按会话删，但"放了两个月没人动"本身就是可以清的证据。
   */
  cleanTempArtifacts: true,
  /**
   * 临时产物多少天算"可以清"。
   *
   * **与会话保留期分开**：会话是使用者的数据，留 2 个月；`%TEMP%` 里的东西
   * 按定义就是一次性的，留 7 天已经足够保守（Windows 自己也会清 `%TEMP%`）。
   * 实测本机真正占空间的那几个（`dsh-boot` 196 MB / `dsh-subprocess` 171 MB /
   * `dsh-asar` 104 MB）都是近期创建的，用 60 天门槛会一直清不掉。
   */
  tempArtifactAgeDays: 7,
})

const text = (value) => String(value ?? '').trim()

/**
 * 保留期档位规整：只认六个 id 与 `off`，其它一律回 `off`。
 *
 * **不做"猜一个接近的档位"**：任何拼写错误都回到"不自动删"，
 * 也就是失败方向是"什么都不删"，而不是"按某个别的档位删光"。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeRetentionTier(value) {
  const id = text(value)
  return RETENTION_IDS.includes(id) ? id : DEFAULT_RETENTION_ID
}

/** 档位对象，或 `null`（`off`）。 */
export function retentionTierOf(value) {
  const id = normalizeRetentionTier(value)
  if (id === 'off') return null
  return RETENTION_TIERS.find((tier) => tier.id === id) ?? null
}

/**
 * 检查间隔规整：只认 1 / 3 / 7 三档，**低于一天一律夹到一天**。
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeIntervalDays(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_INTERVAL_DAYS
  const days = Number(value)
  if (!Number.isFinite(days)) return DEFAULT_INTERVAL_DAYS
  if (days < 2) return 1
  if (days < 5) return 3
  return MAX_INTERVAL_DAYS
}

/**
 * 触发方式规整。
 * @param {unknown} value
 * @returns {'manual'|'scheduled'}
 */
export function normalizeTrigger(value) {
  return text(value) === 'scheduled' ? 'scheduled' : 'manual'
}

/**
 * 年龄基准规整。
 * @param {unknown} value
 * @returns {'mtime'|'createdAt'}
 */
export function normalizeAgeBasis(value) {
  return text(value) === 'createdAt' ? 'createdAt' : DEFAULT_AGE_BASIS
}

/** 布尔开关规整：只有显式 `false` / `'false'` / `0` 才是关。 */
function normalizeBool(value, fallback) {
  if (value === false || value === 'false' || value === 0) return false
  if (value === true || value === 'true' || value === 1) return true
  return fallback
}

/**
 * 临时产物的年龄门槛（天）：1~365，默认 7。
 *
 * 不接受 0 或负数：那等于"刚建就删"，会把正在用的目录也扫进去。
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeTempArtifactAgeDays(value) {
  const days = Number(value)
  if (!Number.isFinite(days)) return DEFAULT_SETTINGS.tempArtifactAgeDays
  if (days < 1) return 1
  if (days > 365) return 365
  return Math.round(days)
}

/**
 * 把任意输入规整成一份完整、类型确定的设置。
 *
 * 每个字段都**单独**兜底，所以坏掉一个字段不会连累其它字段回到默认。
 * @param {object} [raw]
 * @param {object} [defaults] profile 里传进来的兜底值
 * @returns {object}
 */
export function normalizeSettings(raw = {}, defaults = {}) {
  const source = { ...(defaults ?? {}), ...(raw ?? {}) }
  return Object.freeze({
    retentionTier: normalizeRetentionTier(source.retentionTier),
    trigger: normalizeTrigger(source.trigger),
    checkIntervalDays: normalizeIntervalDays(source.checkIntervalDays),
    ageBasis: normalizeAgeBasis(source.ageBasis),
    cleanTempFiles: normalizeBool(source.cleanTempFiles, DEFAULT_SETTINGS.cleanTempFiles),
    cleanOrphanTempFiles: normalizeBool(source.cleanOrphanTempFiles, DEFAULT_SETTINGS.cleanOrphanTempFiles),
    cleanTempArtifacts: normalizeBool(source.cleanTempArtifacts, DEFAULT_SETTINGS.cleanTempArtifacts),
    tempArtifactAgeDays: normalizeTempArtifactAgeDays(source.tempArtifactAgeDays),
  })
}

/**
 * 设置是否"会真的删东西"。
 *
 * 只有「选了非 off 的档位」且「触发方式是定时」时，才会在无人按按钮的情况下删。
 * 界面与工具都拿这个判断要不要额外提示。
 * @param {object} settings
 * @returns {boolean}
 */
export function isAutomatic(settings) {
  return normalizeRetentionTier(settings?.retentionTier) !== 'off' && settings?.trigger === 'scheduled'
}

/** 人类可读的保留期描述（界面与工具共用一份，避免两处口径）。 */
export function describeRetention(settings) {
  const tier = retentionTierOf(settings?.retentionTier)
  if (tier === null) return '不自动删除（只看清单，手动决定）'
  const basis = normalizeAgeBasis(settings?.ageBasis) === 'createdAt' ? '创建时间' : '最后活动时间'
  return `删除已归档且${basis}超过 ${tier.days} 天（${tier.label}）的会话`
}
