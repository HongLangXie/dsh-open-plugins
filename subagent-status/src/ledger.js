/**
 * 状态台账：**状态变化要活过一次重启**。
 *
 * 为什么必须落盘：要回答的问题是哪几项还在运行、哪几项已完成、哪几项已失联，
 * 而这个问题在重启之后照样要能回答。进程内记忆一崩就没了，所以每次"状态变了"都追加一行。
 *
 * 三条纪律：
 * 1. **只在变化时追加**：同一个 childId 的上一条状态与这次相同就不写（重复调用是幂等的）；
 * 2. **有界**：文件里最多 `MAX_ENTRIES` 行，超了丢最旧的（台账不是历史库）；
 * 3. **读不到就放行**：坏行跳过、文件不存在就是空台账，**绝不抛**——
 *    记账插件自己把宿主搞挂是最糟的结局。
 *
 * 存储：`<DSH_HOME>/subagent-status/ledger.jsonl`，一行一条 JSON（追加型，好排查）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { stateText } from './classify.js'

/** 台账条数上限（内存与磁盘同一个上限；也是工具"最多列 500 条"的由来）。 */
export const MAX_ENTRIES = 500

/** 台账目录：`<DSH_HOME>/subagent-status`。 */
export function ledgerDirOf(dshHome) {
  return path.join(dshHome, 'subagent-status')
}

/** 台账文件：`<DSH_HOME>/subagent-status/ledger.jsonl`。 */
export function ledgerFileOf(dshHome) {
  return path.join(dshHome, 'subagent-status', 'ledger.jsonl')
}

/**
 * 读台账（新的在最后）。
 *
 * 坏行（不是 JSON / 不是对象）跳过并计入 `badLines`，**不抛**。
 * 这里不按 `MAX_ENTRIES` 截断：文件里有什么就读出什么（写入时才修剪），
 * 这样"文件里到底有多少行"不会被读接口悄悄改掉。
 *
 * @param {string} dshHome
 * @returns {Promise<{ entries: object[], total: number, badLines: number, file: string }>}
 */
export async function readLedger(dshHome) {
  const file = ledgerFileOf(dshHome)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    const code = String(error?.code ?? error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { entries: [], total: 0, badLines: 0, file }
    // 读不动（权限/占用）：当成空台账，但把原因留在 file 之外的返回值里没有位置，
    // 所以只吞掉——工具层拿到的就是"空台账"，不会崩。
    return { entries: [], total: 0, badLines: 0, file }
  }

  const entries = []
  let badLines = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed)
      else badLines += 1
    } catch {
      badLines += 1
    }
  }
  return { entries, total: entries.length, badLines, file }
}

/**
 * 记一次观测里的变化。
 *
 * `observations` 每项是 `{ sessionId, childId, label, mode, state, why? }`；
 * `why` 不给就按"上一次状态 → 这一次状态"自动生成（工具与台账口径一致）。
 *
 * 追加的一行字段齐全、**没值写 null**（`undefined` 会让 JSON 丢键，宿主那边就成了"有损 JSON"）：
 *
 *   { at, sessionId, childId, label, mode, state, prevState, why }
 *
 * 并发：同一个台账文件的写入在**本进程内**串行（见 `chains`），所以同时调两次不会互相覆盖；
 * 两个进程同时写同一个台账文件仍可能丢一次追加——DSH 正常只有一个宿主进程，接受这个边界。
 *
 * @param {string} dshHome
 * @param {{ observations?: object[], at?: string }} [input]
 * @returns {Promise<{ added: object[], unchanged: number, total: number }>}
 */
export async function recordChanges(dshHome, input = {}) {
  const file = ledgerFileOf(dshHome)
  const observations = Array.isArray(input?.observations) ? input.observations : []
  const at = typeof input?.at === 'string' && input.at.trim() ? input.at.trim() : new Date().toISOString()

  const previous = chains.get(file) ?? Promise.resolve()
  const next = previous.then(
    () => recordUnlocked(dshHome, observations, at),
    () => recordUnlocked(dshHome, observations, at),
  )
  // 链路本身不保留错误（一次失败不该传染给后面每一次），但调用方 still 拿到真实结果。
  chains.set(file, next.then(() => undefined, () => undefined))
  return next
}

/** 每个台账文件一条串行链（见 recordChanges 的"并发"一节）。 */
const chains = new Map()

/** 真正干活的一步：读台账 → 算变化 → 原子写回。 */
async function recordUnlocked(dshHome, observations, at) {
  const current = await readLedger(dshHome)

  /** childId → 台账里它**最后一次**的状态。 */
  const lastStates = new Map()
  for (const entry of current.entries) {
    const childId = textOf(entry?.childId)
    if (childId) lastStates.set(childId, textOf(entry?.state) || null)
  }

  const added = []
  let unchanged = 0
  for (const observation of observations) {
    if (!observation || typeof observation !== 'object') continue
    const childId = textOf(observation.childId)
    // 没有 childId 的观测没有身份，没法记账（榜单里出现空 childId 是数据问题，不是状态变化）。
    if (!childId) continue
    const state = textOf(observation.state) || 'unknown'
    const hasPrevious = lastStates.has(childId)
    const prevState = hasPrevious ? lastStates.get(childId) : null
    if (hasPrevious && prevState === state) {
      unchanged += 1
      continue
    }
    const entry = {
      at,
      sessionId: textOf(observation.sessionId) || null,
      childId,
      label: textOf(observation.label) || null,
      mode: textOf(observation.mode) || null,
      state,
      prevState: prevState || null,
      why: textOf(observation.why) || derivedWhy(prevState, state),
    }
    added.push(entry)
    // 同一次调用里同一个 childId 出现两次时，后一次以刚记下的状态为准
    lastStates.set(childId, state)
  }

  if (!added.length) return { added: [], unchanged, total: current.entries.length }

  const merged = [...current.entries, ...added]
  const kept = merged.length > MAX_ENTRIES ? merged.slice(-MAX_ENTRIES) : merged
  await writeLedgerFile(dshHome, kept)
  return { added, unchanged, total: kept.length }
}

/** 原子写（先写 `.tmp` 再 rename，避免读到写了一半的台账）。 */
async function writeLedgerFile(dshHome, entries) {
  const file = ledgerFileOf(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const body = entries.length ? `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n` : ''
  const tmp = `${file}.tmp`
  await writeFile(tmp, body, 'utf8')
  await rename(tmp, file)
}

/** 没给 why 时的默认理由：看得出"从哪来、到哪去"。 */
function derivedWhy(prevState, state) {
  const now = stateText(state)
  if (!prevState) return `首次记录：${now}`
  return `${stateText(prevState)} → ${now}`
}

/** 非空字符串才算有值（数字也接受并转成字符串），否则 null。 */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}
