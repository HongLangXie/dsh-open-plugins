/**
 * dsh-plugin-subagent-status — 宿主半边入口。
 *
 * **只区分 + 记录，不删除任何东西。** 它回答一个问题：
 * 当前各子智能体分别处于运行中、已完成还是已失联（会话目录没了），
 * 并把**状态变化**记进自己的一份台账（`<DSH_HOME>/subagent-status/ledger.jsonl`），重启后照样能查。
 *
 * 三条纪律：
 * 1. **只读宿主数据**：只读投影缓存里的 `subagentCatalog` 与会话目录的**名字**；
 *    不读会话日志、不解 zstd、不碰 `<DSH_HOME>/sessions/**` 里的文件内容；
 * 2. **不删、不改**：失联的条目只显示，一个字节都不动（这是与已废弃的"清理幽灵"方案的分界）；
 * 3. **绝不把宿主搞挂**：任何失败都只记一条 warn；启动记账放在 `void (async () => …)()` 里，
 *    也不做后台定时（要求：启动时只做一次"快照 + 记录变化"）。
 *
 * 判据全部来自宿主事实：agent 在不在（`ctx.get('agents').get(childId)`）、
 * 它是不是正在跑（`agent.status === 'running'`）、子会话目录还在不在（只看目录名）。
 * 详见 `src/classify.js` 的注释。
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { classifyEntry, countStates, STATE } from './src/classify.js'
import { readCatalogFor, scanSessionDirs, sessionIdAliases } from './src/cache.js'
import { resolveDshHome } from './src/home.js'
import { recordChanges } from './src/ledger.js'
// 会话头部 chip 的宿主半边：它自己用 `ctx.inject(['typert'], …)` 做软依赖，所以这里静态 import 是安全的
// （没有 Web 界面的 profile 里，typert 不出现就不会注册，插件其它部分照常工作）。
import { registerPanel } from './src/panel.js'
import { buildSnapshot, registerTools } from './src/tools.js'

export const name = 'subagent-status'

// 硬依赖只有 tools；`agents` 是**软依赖**，在用到的时候才 `ctx.get('agents')`
export const inject = ['tools']

/** 一次快照最多扫多少个会话文件（可被 profile 的 config.maxSessions 覆盖）。 */
const DEFAULT_MAX_SESSIONS = 200

/** 客户端诊断日志最多留多少行（`note` 有界：超了就重写成最近这么多行）。 */
export const CLIENT_LOG_MAX_LINES = 200

/** `note` 一行里的截断：事件 60 字符、详情 200 字符（诊断日志不是垃圾桶）。 */
const CLIENT_NOTE_EVENT_MAX = 60
const CLIENT_NOTE_DETAIL_MAX = 200

/** `sessionId` 只认这套字符（`/`、空白、`..` 不进日志行；不合规写 null）。 */
const CLIENT_NOTE_SESSION_ID = /^[A-Za-z0-9._:-]+$/

/** 客户端日志：`<DSH_HOME>/subagent-status/client.log`（一行一条 JSON，追加型，好排查）。 */
function clientLogFileOf(dshHome) {
  return path.join(dshHome, 'subagent-status', 'client.log')
}

/** 截断成文本；没有值写 null（`event` 由调用方再兜成空串，保证它永远是字符串）。 */
function clipNoteText(value, max) {
  if (value === null || value === undefined) return null
  const text = typeof value === 'string' ? value : String(value)
  return text.length > max ? text.slice(0, max) : text
}

/** `sessionId` 只放行 `[A-Za-z0-9._:-]+`；其余（含空串、非字符串）一律 null。 */
function noteSessionId(value) {
  return typeof value === 'string' && CLIENT_NOTE_SESSION_ID.test(value) ? value : null
}

/** 文件不存在（`ENOENT` / `ENOTDIR`）不算错误：第一行就是新建。 */
function isMissingFile(error) {
  const code = String(error?.code ?? error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * **只用于诊断**：把一行事件追加进 `<DSH_HOME>/subagent-status/client.log`。
 *
 * 行形状固定：`{ at, event, sessionId, detail }`，字段齐全、**没有 undefined**（没值写 null）。
 * 三条纪律：
 * 1. **有界**：文件超过 `CLIENT_LOG_MAX_LINES` 行就重写成最近这么多行（临时文件 + rename 的原子写，
 *    与 `src/ledger.js` 同一手法）；
 * 2. **写失败不抛**：返回 `{ file, lines:null }`——诊断日志写不进去不该让调用方炸；
 * 3. 同一文件的写入在**本进程内**串行（`noteChains`），同时记两次不会互相覆盖。
 *
 * @param {string} dshHome
 * @param {{ event?: string, sessionId?: string, detail?: string }|null} [request]
 * @returns {Promise<{ file: string, lines: number|null }>}
 */
export function writeClientNote(dshHome, request) {
  const file = clientLogFileOf(dshHome)
  const previous = noteChains.get(file) ?? Promise.resolve()
  const next = previous.then(
    () => appendNoteUnlocked(file, request),
    () => appendNoteUnlocked(file, request),
  )
  // 链路本身不保留错误（一次失败不该传染给后面每一次），调用方拿到的仍是真实结果。
  noteChains.set(file, next.then(() => undefined, () => undefined))
  return next
}

/** 每个日志文件一条串行链（见 writeClientNote 的"串行"一节）。 */
const noteChains = new Map()

/** 真正干活的一步：读现有行 → 追加 → 超限就原子重写。 */
async function appendNoteUnlocked(file, request) {
  const entry = {
    at: new Date().toISOString(),
    event: clipNoteText(request?.event, CLIENT_NOTE_EVENT_MAX) ?? '',
    sessionId: noteSessionId(request?.sessionId),
    detail: clipNoteText(request?.detail, CLIENT_NOTE_DETAIL_MAX),
  }
  const line = JSON.stringify(entry)
  try {
    await mkdir(path.dirname(file), { recursive: true })
    let existing = ''
    try {
      existing = await readFile(file, 'utf8')
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
    const lines = existing.split('\n').filter((item) => item.trim() !== '')
    if (lines.length < CLIENT_LOG_MAX_LINES) {
      const glue = existing && !existing.endsWith('\n') ? '\n' : ''
      await appendFile(file, `${glue}${line}\n`, 'utf8')
      return { file, lines: lines.length + 1 }
    }
    const kept = [...lines, line].slice(-CLIENT_LOG_MAX_LINES)
    await writeNoteFile(file, kept)
    return { file, lines: kept.length }
  } catch {
    return { file, lines: null }
  }
}

/** 原子写（先写 `.tmp` 再 rename，避免读到写了一半的日志）。 */
async function writeNoteFile(file, lines) {
  const tmp = `${file}.tmp`
  await writeFile(tmp, lines.length ? `${lines.join('\n')}\n` : '', 'utf8')
  await rename(tmp, file)
}

/**
 * **一个会话**的子智能体摘要（会话头部 chip 用：只读一个投影缓存文件，**不扫全库**）。
 *
 * 判据与 `buildSnapshot()` **完全一致**（同一个 `classifyEntry()`：有活 agent 吗 → 在跑吗 →
 * 子会话目录还在吗），所以 chip 上的数字与 `subagent_status_list` 说的是同一件事。
 *
 * 三条边界：
 * 1. **完全不写盘**：不记台账、不建目录、不改宿主数据——读不动就只报 `ok:false`；
 * 2. 拿不到 `agents` 服务（或调用抛错）→ 每个条目只剩 `unknown`，并带 `livenessAvailable:false`，
 *    **绝不**把"拿不到"说成"已经跑完了"；
 * 3. `sessionId` 非法（含 `../`）→ `ok:false, problem:'bad-session-id'`，连文件都不试（由 `readCatalogFor` 判）。
 *
 * **会话 id 一律用 `readCatalogFor()` 返回的规范 id**（裸 uuid）：入参可能是 `session-<uuid>`，
 * 返回的 `sessionId` 必须是同一种口径，否则 chip 的 key 与台账/目录/工具各说一套。
 * 注意两种 id 域：本会话的 id（`catalog.sessionId`）与子智能体的 id（`entry.childId`）不是一回事，
 * `scanSessionDirs()` 的名字集合与 `agents.get()` 比对的是**后者**。
 *
 * @param {{ dshHome?: string, ctx?: object }} [deps]
 * @param {string} sessionId
 * @returns {Promise<{
 *   sessionId: string|null,
 *   counts: { running: number, idle: number, finished: number, lost: number, unknown: number, total: number },
 *   generatedAt: string,
 *   ok: boolean,
 *   problem: string|null,
 *   livenessAvailable: boolean,
 *   dirsAvailable: boolean,
 * }>}
 */
export async function summarizeSession(deps = {}, sessionId) {
  const dshHome = deps?.dshHome
  const generatedAt = new Date().toISOString()
  // 入参 `session-<uuid>` / `<uuid>` 都在 readCatalogFor 里归一；这里拿到的 `sessionId` 是命中文件的规范 id。
  const catalog = await readCatalogFor(dshHome, sessionId)
  if (!catalog.ok) {
    return {
      sessionId: catalog.sessionId,
      counts: countStates([]),
      generatedAt,
      ok: false,
      problem: catalog.problem,
      livenessAvailable: false,
      dirsAvailable: false,
    }
  }

  const agents = agentsOf(deps?.ctx)
  const livenessAvailable = Boolean(agents && typeof agents.get === 'function')
  const probe = probeAgent(agents)
  const dirs = await scanSessionDirs(dshHome)

  const rows = []
  for (const entry of catalog.entries) {
    const agent = await probe(entry.childId)
    // 目录列表拿不到（dirs.ok === false）时传 null：不知道，别判成失联（与 buildSnapshot 一致）。
    // 判定走 `dirExistsFor()`：目录名有裸 uuid 与 `session-<uuid>` 两套写法，两种都试。
    const dirExists = dirExistsFor(dirs, entry.childId)
    const verdict = classifyEntry(entry, {
      agentExists: agent.agentExists,
      agentStatus: agent.agentStatus,
      dirExists,
    })
    rows.push({ ...entry, state: verdict.state, why: verdict.why })
  }

  return {
    // 规范 id：与 readCatalogFor 同一口径（`sessionIdOf()` 剥掉 `session-` 前缀），调用方不许再自己拼。
    sessionId: catalog.sessionId,
    counts: countStates(rows),
    generatedAt,
    ok: true,
    // 目录列表读不到时状态会保守判成 unknown：正文说清楚"为什么少了 finished/lost"
    problem: dirs.ok ? null : 'dirs-unavailable',
    livenessAvailable,
    dirsAvailable: dirs.ok,
  }
}

/**
 * "会话目录还在吗"（只比对 `scanSessionDirs()` 的名字集合，**不读任何文件**）。
 *
 * 两种写法都试（`sessionIdAliases()`）：目录名与投影缓存名的命名不一定是同一种
 * （本机实测 397 个会话目录里有 64 个带 `session-` 前缀，缓存里则是裸 uuid 为主）。
 * `dirs.ok === false` 时给 `null`（不知道），调用方据此判 unknown，绝不顺手判成失联。
 *
 * @param {{ ids: Set<string>, ok: boolean }|null|undefined} dirs
 * @param {string} id
 * @returns {boolean|null}
 */
function dirExistsFor(dirs, id) {
  if (!dirs || !dirs.ok) return null
  for (const alias of sessionIdAliases(id)) {
    if (dirs.ids.has(alias)) return true
  }
  return false
}

/** 软依赖取 `agents`（与 `src/tools.js` 同款：**不许**写进插件级 inject）。 */
function agentsOf(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
  } catch {
    return undefined
  }
}

/**
 * 把"活 agent"探成 `{ agentExists, agentStatus }`。
 *
 * **与 `src/tools.js` 的 `agentProbe()` 是同一口径**（那边是私有的，本文件不改它的导出，
 * 所以这里保留一份等价实现）：`agents.get(id)` 只说明"还活着"，"在跑"要看 `agent.status`；
 * 取不到服务 / 调用抛错 / 读到空状态，都只是"不知道"（null），**绝不猜成"没在跑"**。
 * 改判定口径时两处必须一起改，否则 chip 与工具会各说一套。
 */
function probeAgent(agents) {
  const get = agents && typeof agents.get === 'function' ? agents.get.bind(agents) : null
  return async (childId) => {
    if (!get || !childId) return { agentExists: null, agentStatus: null }
    let agent
    try {
      agent = get(childId)
      if (agent && typeof agent.then === 'function') agent = await agent
    } catch {
      return { agentExists: null, agentStatus: null }
    }
    if (agent === undefined || agent === null) return { agentExists: false, agentStatus: null }
    try {
      const status = agent.status
      const text = typeof status === 'string'
        ? status
        : (typeof status === 'number' && Number.isFinite(status) ? String(status) : '')
      if (!text) return { agentExists: true, agentStatus: null }
      return { agentExists: true, agentStatus: text === STATE.RUNNING ? STATE.RUNNING : STATE.IDLE }
    } catch {
      return { agentExists: true, agentStatus: null }
    }
  }
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  const maxSessions = Number(config?.maxSessions) > 0 ? Math.floor(Number(config.maxSessions)) : DEFAULT_MAX_SESSIONS

  /** 一次只读的快照（不写盘）。工具层直接用 `buildSnapshot`，启动那一次记账也用它。 */
  const scan = () => buildSnapshot({ dshHome, ctx }, { maxSessions })

  /**
   * 会话头部 chip 的**单会话**摘要依赖（只读，不写盘）。
   *
   * 它每次只读**一个**会话的投影缓存文件（不像 `buildSnapshot()` 那样扫全库），所以 chip 每次拉取都很轻。
   */
  // 诊断：客户端每次调 summary 就记一行（有界 200 行）。看不到界面时，靠它判断"客户端到底活没活"。
  async function noteClientEvent(event, sessionId, detail) {
    try {
      const dir = path.join(dshHome, 'subagent-status')
      await mkdir(dir, { recursive: true })
      const file = path.join(dir, 'client.log')
      const row = JSON.stringify({
        at: new Date().toISOString(),
        event: String(event ?? ''),
        sessionId: sessionId === null || sessionId === undefined ? null : String(sessionId).slice(0, 80),
        detail: detail === null || detail === undefined ? null : String(detail).slice(0, 200),
      })
      await appendFile(file, row + '\n', 'utf8')
      const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter((line) => line !== '')
      if (lines.length > 200) {
        const tmp = file + '.tmp'
        await writeFile(tmp, lines.slice(-200).join('\n') + '\n', 'utf8')
        await rename(tmp, file)
      }
    } catch {}
  }

  const summary = async (sessionId) => {
    const result = await summarizeSession({ dshHome, ctx }, sessionId)
    void noteClientEvent('summary-called', sessionId, (result && result.counts ? result.counts.total : '?') + ' 条 / ' + ((result && result.problem) || 'ok'))
    return result
  }

  /**
   * **诊断日志**依赖：把一行事件追加进 `<DSH_HOME>/subagent-status/client.log`。
   * 只写插件自己的日志文件（有界 200 行），不碰会话数据；写失败只回 `lines:null`，不抛。
   */
  const note = async (request) => writeClientNote(dshHome, request)

  registerTools(ctx, { dshHome, ctx, maxSessions })

  // 会话头部 chip 的宿主半边。`typert` 的软依赖由 registerPanel 自己处理，
  // 不写进插件级 inject——没有 Web 界面的 profile 里这段代码也得能跑。
  registerPanel(ctx, { dshHome, summary, note })

  // 启动时**只做一次**：快照扫描 + 记录变化。整段包在 try/catch 里，绝不抛到宿主。
  void (async () => {
    try {
      const at = new Date().toISOString()
      const snapshot = await scan()
      // 观测的字段与台账一行的字段一致（why 也带上：台账里那句理由就是这里判出来的）
      const observations = snapshot.rows.map((row) => ({
        sessionId: row.sessionId,
        childId: row.childId,
        label: row.label,
        mode: row.mode,
        state: row.state,
        why: row.why,
      }))
      const recorded = await recordChanges(dshHome, { observations, at })

      const counts = snapshot.counts
      ctx.logger?.info?.(
        `subagent-status: 启动快照 —— ${counts.total} 条子智能体` +
        `（运行中 ${counts.running} / 空闲 ${counts.idle} / 已完成 ${counts.finished} / 失联 ${counts.lost} / 未知 ${counts.unknown}）；` +
        `台账${recorded.added.length ? `新增 ${recorded.added.length} 条变化` : '没有变化'}（共 ${recorded.total} 条）`,
      )
      if (snapshot.problems.length) {
        ctx.logger?.warn?.(`subagent-status: ${snapshot.problems.length} 处读不动（已跳过，不影响其它会话与判定）`)
      }
      if (!snapshot.livenessAvailable) {
        ctx.logger?.warn?.('subagent-status: 启动时还拿不到 agents 服务，这一轮只能判出「未知」；下一次快照会重新判')
      }
    } catch (error) {
      ctx.logger?.warn?.(`subagent-status: 启动快照失败（已忽略，不影响宿主）：${String(error?.message ?? error)}`)
    }
  })()
}
