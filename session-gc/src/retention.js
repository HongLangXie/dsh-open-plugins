/**
 * 保留期判据：**纯函数**，哪些会话该被自动删。
 *
 * 这个文件是整个插件最需要被盯住的地方，所以它只做一件事：
 * 给一份会话清单 + 一份设置 + 一个"现在"，算出「删哪些 / 为什么留」。
 * 没有 IO、没有时间调用、没有环境依赖 —— 判据能被完整测到。
 *
 * ## 六道闸门（每一道都能单独解释给使用者）
 *
 * | # | 闸门 | 不过会怎样 |
 * | :--- | :--- | :--- |
 * | 1 | **必须是已归档**（`archived === true`） | 未归档 = 使用者还在用，绝不自动删 |
 * | 2 | **归档状态必须读得到**（`archived !== null`） | 读不到一律留，未知不等于没人用 |
 * | 3 | **不能是活会话**（由调用方喂进来的 liveness 决定） | 在跑/加载中的会话不删 |
 * | 4 | **不能是钉住的**（`pinned !== true`） | 使用者钉住 = 明确想留着 |
 * | 5 | **年龄超过档位** | 没到点不删 |
 * | 6 | **整族都要过前五关** | 见下 |
 *
 * 第 3 道闸门故意从外面喂进来而不是这里自己查：判活要读宿主服务，
 * 而"读不到服务"必须算**危险**（见 `liveness.js`），那不是一个纯函数能负责的事。
 * 这里只认 `liveness === 'not-live'` 这一个能删的值。
 *
 * ## 第 6 道闸门：为什么必须整族判定
 *
 * 实测本机：89 个父会话（75 个已归档）名下挂着 **1664 个子会话（523 MB）**，
 * 而子会话里只有 6 个被标记归档。**删父留子**会留下 1664 个"找不到父"的孤儿——
 * 文件还在盘上，界面上再也看不出它们属于谁。
 *
 * 所以：一个会话进候选时，它**整族**（自己 + 全部子孙）必须同时过闸门；
 * 任何一个不过，整个族都不删，并在 `skipped` 里写明是哪个成员挡住的。
 * 这条规则让"整族一起删"不会变成"删除一些你没归档过的东西却没人告诉你"。
 */

import { MAX_BYTES_PER_RUN, MAX_SESSIONS_PER_RUN, retentionTierOf } from './settings.js'
import { expandFamilies, normalizeSessionId } from './inventory.js'

/** 一天（毫秒）。 */
export const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 一条会话的年龄（天），按设置里的基准。
 *
 * 会话头里的 `createdAt` 可能缺失，缺了就退回 mtime —— 而不是当成 0 岁或无限老。
 * @param {object} session
 * @param {'mtime'|'createdAt'} ageBasis
 * @param {number} now
 * @returns {number} 天数（可能为 0 或负数，负数表示时钟倒退，按 0 算）
 */
export function ageDaysOf(session, ageBasis, now) {
  const created = Number(session?.createdAt)
  const mtime = Number(session?.mtimeMs)
  const basis = ageBasis === 'createdAt' && Number.isFinite(created) && created > 0 ? created : mtime
  if (!Number.isFinite(basis) || basis <= 0) return 0
  return Math.max(0, (now - basis) / DAY_MS)
}

/**
 * 算出这一轮该删哪些。
 *
 * @param {object[]} sessions 来自 `inventory.listSessions()` 的条目
 * @param {object} options
 * @param {object} options.settings 规整过的设置
 * @param {number} [options.now] 现在（毫秒），默认 `Date.now()`
 * @param {(sessionId: string) => 'running'|'idle-live'|'not-live'|'unknown'} [options.livenessOf]
 *        判活函数；**不传等于"全部未知"**，结果就是一条都不删（安全方向）。
 * @param {number} [options.maxSessions] 单轮上限，默认 {@link MAX_SESSIONS_PER_RUN}
 * @param {number} [options.maxBytes] 单轮字节上限，默认 {@link MAX_BYTES_PER_RUN}
 * @returns {{tier: object|null, candidates: object[], skipped: object[], totals: object, truncated: object}}
 */
export function selectExpired(sessions, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const settings = options.settings ?? {}
  const tier = retentionTierOf(settings.retentionTier)
  const ageBasis = settings.ageBasis === 'createdAt' ? 'createdAt' : 'mtime'
  const maxSessions = Number.isFinite(options.maxSessions) ? options.maxSessions : MAX_SESSIONS_PER_RUN
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_BYTES_PER_RUN
  const livenessOf = typeof options.livenessOf === 'function' ? options.livenessOf : () => 'unknown'

  const list = Array.isArray(sessions) ? sessions : []
  const skipped = []
  const eligible = []

  // 先把整族的展开关系建好：一次建表，避免每条会话都重新扫一遍全表。
  const byId = new Map()
  for (const session of list) byId.set(normalizeSessionId(session?.id), session)
  const familyCache = new Map()

  for (const session of list) {
    const ageDays = ageDaysOf(session, ageBasis, now)
    const reason = skipReasonOf(session, ageDays, tier, livenessOf)
    if (reason !== null) {
      skipped.push({ id: session.id, reason, ageDays })
      continue
    }

    // 第 6 道闸门：整族都要过前五关。同一族只展开一次（缓存按根会话 id）。
    const id = normalizeSessionId(session.id)
    let family = familyCache.get(id)
    if (family === undefined) {
      family = expandFamilies(list, [id])
      familyCache.set(id, family)
    }
    const blocked = familyBlockedMember(family.toDelete, byId, ageBasis, tier, livenessOf, now)
    if (blocked !== null) {
      skipped.push({
        id: session.id,
        reason: 'family-blocked',
        ageDays,
        blockedBy: blocked.id,
        blockedReason: blocked.reason,
        familySize: family.toDelete.length,
      })
      continue
    }
    eligible.push({ ...session, ageDays, familyIds: family.toDelete })
  }

  if (tier === null) {
    return {
      tier: null,
      candidates: [],
      skipped,
      totals: { eligible: 0, eligibleBytes: 0, scanned: list.length },
      truncated: { sessions: 0, bytes: 0 },
    }
  }

  // 大会话优先：同样删 50 个，先删大的更省空间，也让"这一轮删了什么"更好解释。
  eligible.sort((left, right) => right.bytes - left.bytes)

  /**
   * 预算按**整族**算，不是按单条算。
   *
   * 一个候选被选中意味着它整族都会被删，所以"这一轮占了多少预算"必须按族加总；
   * 否则 50 个父会话、每个带 20 个子会话 = 一轮删 1050 个，与 `MAX_SESSIONS_PER_RUN` 的承诺不符。
   */
  const candidates = []
  const seen = new Set()
  let familyCount = 0
  let bytes = 0
  for (const session of eligible) {
    if (familyCount >= maxSessions) break
    const familyIds = session.familyIds ?? [normalizeSessionId(session.id)]
    // 同一族只收一次：族里已有成员进过候选就跳过（否则会把族重复计入）。
    const rootKey = familyIds[0] ?? normalizeSessionId(session.id)
    if (seen.has(rootKey)) continue
    const familyBytes = familyIds.reduce((sum, id) => {
      const member = byId.get(id)
      return sum + (Number(member?.bytes) || 0)
    }, 0)
    // **第一个永远进**：单个族超过整轮预算时不跳过，否则那个大族永远删不掉。
    if (familyCount > 0 && bytes + familyBytes > maxBytes) continue
    seen.add(rootKey)
    candidates.push({ ...session, familyIds, familyBytes, familySize: familyIds.length })
    familyCount += 1
    bytes += familyBytes
  }

  const eligibleBytes = eligible.reduce((sum, session) => sum + session.bytes, 0)
  return {
    tier,
    candidates,
    skipped,
    totals: {
      eligible: eligible.length,
      eligibleBytes,
      scanned: list.length,
      /** 候选真正会删掉的会话数（含整族展开），与 candidates.length 不同。 */
      sessionsToDelete: candidates.reduce((sum, session) => sum + (session.familySize ?? 1), 0),
      bytesToDelete: bytes,
    },
    truncated: {
      sessions: Math.max(0, eligible.length - candidates.length),
      bytes: Math.max(0, eligibleBytes - bytes),
    },
  }
}

/**
 * 这道会话为什么**不**进候选；能进就返回 `null`。
 *
 * 顺序是有意的：先判"是不是归档/未知"（最根本的），再判活、再判钉、最后判年龄。
 * 于是同一会话同时命中几条时，报出来的是最根本的那条理由。
 * @returns {string|null}
 */
function skipReasonOf(session, ageDays, tier, livenessOf) {
  if (session?.archived === null || session?.archived === undefined) return 'archived-unknown'
  if (session.archived !== true) return 'not-archived'
  if (session?.pinned === true) return 'pinned'
  const liveness = livenessOf(session.id)
  if (liveness !== 'not-live') return `liveness-${liveness}`
  if (tier === null) return 'retention-off'
  if (ageDays < tier.days) return 'not-expired'
  return null
}

/**
 * 整族里有没有成员挡住这次删除。
 *
 * 返回第一个挡住的成员（含理由），全过返回 `null`。
 *
 * **顺序与理由都按"最根本的优先"**：一个族里若有一个成员归档状态读不到，
 * 报的是 `archived-unknown` 而不是它的年龄——因为那才是不能删的真正原因。
 *
 * 注意子孙的归档状态：实测本机 1664 个子会话里只有 6 个被标记归档，
 * 绝大多数是"未归档"。整族删除**必须**容忍这一点，否则一个族都删不掉；
 * 我们靠"根会话必须已归档"来保证只删使用者明确归档过的家族，
 * 靠"每个成员都不许是活的/钉住的/归档状态未知"来保证不误删。
 *
 * @param {string[]} familyIds 整族的会话 id（含根）
 * @param {Map<string,object>} byId 全会话表
 * @param {'mtime'|'createdAt'} ageBasis
 * @param {object|null} tier
 * @param {(id:string)=>string} livenessOf
 * @param {number} now
 * @returns {{id:string, reason:string}|null}
 */
function familyBlockedMember(familyIds, byId, ageBasis, tier, livenessOf, now) {
  for (const memberId of familyIds) {
    const member = byId.get(memberId)
    if (member === undefined) continue
    const ageDays = ageDaysOf(member, ageBasis, now)
    const reason = memberSkipReason(member, ageDays, tier, livenessOf)
    if (reason !== null) return { id: memberId, reason }
  }
  return null
}

/**
 * 家族**成员**的判定：比根会话少一条"必须已归档"。
 *
 * 根会话要已归档（使用者明确想清掉的家族），成员只要不反对就行：
 * 归档状态读不到 / 活得 / 钉住 / 未到期 —— 这四条任一命中就整族不删。
 * 成员**未归档**不构成阻挡（本机 1664 个子会话里 1658 个都未归档）。
 * @returns {string|null}
 */
function memberSkipReason(member, ageDays, tier, livenessOf) {
  if (member?.archived === null || member?.archived === undefined) return 'archived-unknown'
  if (member?.pinned === true) return 'pinned'
  const liveness = livenessOf(member.id)
  if (liveness !== 'not-live') return `liveness-${liveness}`
  if (tier === null) return 'retention-off'
  if (ageDays < tier.days) return 'not-expired'
  return null
}

/**
 * 把候选清单描述成一句话（工具输出与证据文件共用一份口径）。
 * @param {object} selection
 * @returns {string}
 */
export function describeSelection(selection) {
  const tier = selection?.tier ?? null
  if (tier === null) return '保留期档位是「不自动删除」，只列清单不动手。'
  const count = selection.candidates.length
  if (count === 0) {
    return `已归档会话里没有超过 ${tier.days} 天（${tier.label}）的可删项。`
  }
  const bytes = selection.candidates.reduce((sum, session) => sum + session.bytes, 0)
  const tail = selection.truncated.sessions > 0
    ? `；另有 ${selection.truncated.sessions} 个（${formatBytes(selection.truncated.bytes)}）留到下一轮`
    : ''
  return `本轮可删 ${count} 个已归档会话，共 ${formatBytes(bytes)}${tail}。`
}

/** 字节数转人话。 */
export function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}
