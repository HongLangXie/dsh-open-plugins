/**
 * agent 工具层：**两个只读工具**（+ 一份"快照"后端逻辑，启动时的记账也走它）。
 *
 * 这个插件要回答的问题只有一个：**各子智能体哪些还在运行、哪些已经完成、
 * 哪些已经失联（会话目录没了）**——只区分、只记录，**不删除任何东西**。
 *
 * 所以这里的两个工具都是只读的，工具层**不写台账**（台账只由 `index.js` 在启动时记一次）。
 * 快照的口径（`buildSnapshot`）与设置页共用，避免两处各算一套。
 */
import { classifyEntry, countStates, STATE, STATE_ORDER, STATE_TEXT, stateText } from './classify.js'
import { DEFAULT_MAX_SESSIONS, projcacheDirOf, readCatalogs, scanSessionDirs, sessionsDirOf } from './cache.js'
import { ledgerFileOf, MAX_ENTRIES, readLedger } from './ledger.js'

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

/** 结果的渲染：摘要在前，明细（JSON）在后——与 sentinel 的写法一致。 */
function render(_args, value) {
  const lines = [String(value?.summary ?? '(没有输出)')]
  if (value?.details !== undefined) lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 跑一次完整的只读快照：投影缓存里的条目 + 活 agent + 会话目录名 → 每条的判定。 */
export async function buildSnapshot(deps = {}, options = {}) {
  const dshHome = deps?.dshHome
  const maxSessions = clampInt(options.maxSessions, DEFAULT_MAX_SESSIONS, 1, 5000)

  const catalogs = await readCatalogs(dshHome, { maxSessions })
  const dirs = await scanSessionDirs(dshHome)
  const agents = agentsOf(deps?.ctx)
  const probe = agentProbe(agents)

  const problems = catalogs.problems.map((problem) => ({
    file: String(problem?.file ?? ''),
    reason: String(problem?.reason ?? ''),
  }))
  if (!dirs.ok) problems.push({ file: sessionsDirOf(dshHome), reason: String(dirs.reason ?? '读不到会话目录') })

  const sessions = []
  const rows = []
  for (const session of catalogs.sessions) {
    // 没有条目的会话不往结果里带：绝大多数会话根本没有子智能体，带进去只会淹没有用的信息。
    if (!session.entries.length) continue
    const group = {
      sessionId: session.sessionId,
      inheritedEventCount: session.inheritedEventCount,
      entries: [],
    }
    for (const entry of session.entries) {
      const agent = await probe(entry.childId)
      // 目录列表拿不到（dirs.ok === false）时传 null：不知道，别判成失联
      const dirExists = dirs.ok ? dirs.ids.has(entry.childId) : null
      const verdict = classifyEntry(entry, {
        agentExists: agent.agentExists,
        agentStatus: agent.agentStatus,
        dirExists,
      })
      const row = {
        sessionId: session.sessionId,
        childId: entry.childId,
        label: entry.label,
        mode: entry.mode,
        createdAt: entry.createdAt,
        state: verdict.state,
        why: verdict.why,
        agentExists: agent.agentExists,
        agentStatus: agent.agentStatus,
        dirExists,
      }
      rows.push(row)
      group.entries.push(row)
    }
    sessions.push(group)
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    dshHome,
    projcacheDir: projcacheDirOf(dshHome),
    sessionsDir: sessionsDirOf(dshHome),
    ledgerFile: ledgerFileOf(dshHome),
    scanned: catalogs.scanned,
    skipped: catalogs.skipped,
    livenessAvailable: Boolean(agents && typeof agents.get === 'function'),
    dirsAvailable: dirs.ok,
    problems,
    sessions,
    rows,
    counts: countStates(rows),
  }
}

/** 软依赖取 `agents`：**不许**写进插件级 inject（没有宿主服务时也得能跑）。 */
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
 * - `agents.get(id)` **只说明 agent 还活着**；它是不是正在跑要看 `agent.status`；
 * - 宿主 AgentStatus 只有 `'idle' | 'running'`（`idle`/`maintenance` 都按空闲归一），
 *   **没有 closed/disposed**，所以"没了"只能靠 `undefined` 判断；
 * - 读 `status` 抛错 / 读到空值 → `agentStatus: null`（调用方据此判 unknown，**不猜**）；
 * - 取不到服务 / 调用抛错 → 两者都是 null（"拿不到"，不是"没在跑"）。
 */
function agentProbe(agents) {
  const get = agents && typeof agents.get === 'function' ? agents.get.bind(agents) : null
  return async (childId) => {
    if (!get || !childId) return { agentExists: null, agentStatus: null }
    let raw
    try {
      raw = get(childId)
    } catch {
      return { agentExists: null, agentStatus: null }
    }
    let agent = raw
    if (raw && typeof raw.then === 'function') {
      try {
        agent = await raw
      } catch {
        return { agentExists: null, agentStatus: null }
      }
    }
    if (agent === undefined || agent === null) return { agentExists: false, agentStatus: null }
    try {
      const status = agent.status
      if (typeof status === 'string' && status !== '') {
        return { agentExists: true, agentStatus: status === STATE.RUNNING ? STATE.RUNNING : STATE.IDLE }
      }
      if (typeof status === 'number' && Number.isFinite(status)) {
        return { agentExists: true, agentStatus: String(status) === STATE.RUNNING ? STATE.RUNNING : STATE.IDLE }
      }
      return { agentExists: true, agentStatus: null }
    } catch {
      return { agentExists: true, agentStatus: null }
    }
  }
}

/** id 前 8 位（台账、工具输出统一这么缩，短且够区分）。 */
function shortId(id) {
  const text = String(id ?? '')
  return text.length > 8 ? `${text.slice(0, 8)}…` : text || '-'
}

/** 一条子智能体 → 一行（状态 / label / childId 前 8 位 / 判定理由）。 */
function entryLine(row) {
  const label = row.label ? row.label : '(没有 label)'
  return `  [${stateText(row.state)}] ${label}  childId ${shortId(row.childId)}  判定：${row.why}`
}

/** 把行按会话分组，保持快照里的顺序。 */
function groupBySession(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.sessionId)) groups.set(row.sessionId, [])
    groups.get(row.sessionId).push(row)
  }
  return [...groups.entries()].map(([sessionId, entries]) => ({ sessionId, entries }))
}

/** 计数说成一句中文。 */
function countsLine(counts) {
  return STATE_ORDER.map((state) => `${STATE_TEXT[state]} ${counts[state]}`).join(' / ')
}

/**
 * 注册两个工具。
 *
 * @param {object} ctx 宿主上下文（需要 ctx.tools）
 * @param {{ dshHome: string, ctx?: object, maxSessions?: number }} deps
 */
export function registerTools(ctx, deps) {
  const snapshotOptions = () => ({ maxSessions: deps.maxSessions })

  ctx.tools.register({
    name: 'subagent_status_list',
    description:
      '列出所有子智能体的状态（只读）：运行中 / 空闲 / 已完成 / 失联 / 未知，可按 state 过滤。判据都是宿主事实——agent 还在且正在跑一轮 = 运行中；agent 还挂着但不在跑 = 空闲；没有活 agent 但子会话目录还在 = 已完成；子会话目录也没了 = 失联（只显示，**不删除任何东西**）；拿不到 agents 服务 = 未知。**本工具只读**，不写台账、不改任何宿主数据。',
    parameters: {
      type: 'object',
      properties: {
        state: {
          type: 'string',
          enum: [...STATE_ORDER],
          description: `只看这个状态（${STATE_ORDER.map((state) => `${state}=${STATE_TEXT[state]}`).join('，')}）；不传就是全部`,
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    isConcurrencySafe: () => true,
    async execute(args) {
      const filter = typeof args?.state === 'string' && args.state.trim() !== '' ? args.state.trim() : null
      if (filter && !STATE_ORDER.includes(filter)) {
        throw new Error(`state 只能是 ${STATE_ORDER.join(' / ')}，收到的是 "${filter}"`)
      }
      const snapshot = await buildSnapshot(deps, snapshotOptions())
      const rows = filter ? snapshot.rows.filter((row) => row.state === filter) : snapshot.rows
      const groups = groupBySession(rows)

      const head = `扫描 ${snapshot.scanned} 个会话` +
        (snapshot.skipped > 0 ? `（还有 ${snapshot.skipped} 个没扫）` : '') +
        `，找到 ${snapshot.counts.total} 条子智能体：${countsLine(snapshot.counts)}。`
      const filtered = filter ? `当前只看「${stateText(filter)}」：${rows.length} 条。` : ''
      const problems = snapshot.problems.length
        ? `⚠ 有 ${snapshot.problems.length} 处读不动的地方（明细见 details.problems），这些会话没有参与判定。`
        : ''
      const liveness = snapshot.livenessAvailable
        ? ''
        : '⚠ 拿不到 agents 服务（没有活 agent 的判据）→ 这些条目只能算「未知」。'

      const body = rows.length
        ? groups.flatMap((group) => [
          '',
          `会话 ${shortId(group.sessionId)}（${group.entries.length} 条）`,
          ...group.entries.map(entryLine),
        ])
        : ['', rows.length === 0 && snapshot.counts.total > 0 ? '没有符合过滤条件的数据。' : '还没有发现任何子智能体记录。']

      // 头部几行"有才显示"；body 里的空行是会话之间的分隔，不能一起滤掉。
      const header = [head, filtered, problems, liveness].filter(Boolean)
      const footer = ['', '本工具只读：不改任何状态、不删任何东西。台账里记了什么用 subagent_status_ledger 看（台账只在插件启动时记一次）。']
      const summary = [...header, ...body, ...footer].join('\n')

      return {
        ok: true,
        summary: summary.replace(/\n{3,}/g, '\n\n').trim(),
        details: {
          counts: snapshot.counts,
          shown: rows.length,
          filter: filter ?? null,
          scanned: snapshot.scanned,
          skipped: snapshot.skipped,
          sessions: snapshot.sessions.length,
          livenessAvailable: snapshot.livenessAvailable,
          dirsAvailable: snapshot.dirsAvailable,
          problems: snapshot.problems,
          generatedAt: snapshot.generatedAt,
        },
      }
    },
  })

  ctx.tools.register({
    name: 'subagent_status_ledger',
    description:
      '读子智能体状态台账（只读）：一行一条**状态变化**（时间 / 状态 / childId / 所属会话 / 上一次状态 / 判定理由）。台账文件在 <DSH_HOME>/subagent-status/ledger.jsonl，重启后照样能查；同一状态不会重复记。**本工具只读**。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: `返回多少条（默认 20，最多 ${MAX_ENTRIES}）` },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    isConcurrencySafe: () => true,
    async execute(args) {
      const limit = clampInt(args?.limit, 20, 1, MAX_ENTRIES)
      const ledger = await readLedger(deps.dshHome)
      const rows = ledger.entries.slice(-limit).reverse()

      const head = `子智能体状态台账：共 ${ledger.total} 条` +
        (ledger.badLines > 0 ? `（另有 ${ledger.badLines} 行坏了，已跳过）` : '') +
        `。文件 ${ledger.file}`
      const body = rows.length
        ? ['', `最近 ${rows.length} 条（新的在前）：`, ...rows.map(ledgerLine)]
        : ['', '台账还是空的（还没有任何"状态变化"被记下来）。']

      return {
        ok: true,
        summary: [head, ...body, '', '本工具只读。'].join('\n').replace(/\n{3,}/g, '\n\n').trim(),
        details: {
          file: ledger.file,
          total: ledger.total,
          badLines: ledger.badLines,
          shown: rows.length,
          limit,
          maxEntries: MAX_ENTRIES,
          entries: rows,
        },
      }
    },
  })
}

/** 一条台账 → 一行（任务要求"一行一条"）。 */
function ledgerLine(entry) {
  const when = String(entry?.at ?? '').replace('T', ' ').replace(/\..+$/, '')
  const from = entry?.prevState ? stateText(entry.prevState) : '首次记录'
  const label = entry?.label ? `「${entry.label}」` : ''
  return [
    when || '(没有时间)',
    `[${stateText(entry?.state)}]`,
    `childId ${shortId(entry?.childId)}`,
    `会话 ${shortId(entry?.sessionId)}`,
    `${from} → ${stateText(entry?.state)}`,
    label,
    entry?.why ? `判定：${entry.why}` : '',
  ].filter(Boolean).join('  ')
}

/** 夹到 `[min, max]` 的整数；不是数就用 fallback。 */
function clampInt(value, fallback, min, max) {
  const size = Number(value)
  if (!Number.isFinite(size) || size < 1) return fallback
  return Math.min(Math.max(Math.floor(size), min), max)
}
