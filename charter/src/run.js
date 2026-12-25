/**
 * One session, one self-check, at most one injected message.
 *
 * The whole bounded design lives here (仓库原则 7 / 需求第 4 条):
 *   - **silent when clean** (2026-11-02, requirement: a clean result should not pop up a report, since repeated reports queue in the session and disturb work)
 *     — a clean report (0 violations **and** 0 unchecked) injects **nothing**; it is only recorded in the
 *     ledger with `status: "clean"`. `injectWhenClean: true` restores the old "always tell me" behaviour;
 *   - **once per session** — the on-disk ledger is the claim, so a restart does not inject twice;
 *   - **at most `cap` injections per host run**, `0` (default) = **no per-run cap** — see
 *     `DEFAULT_CAP`: the per-session ledger is what bounds it, and the old `1` silently left most
 *     sessions uncovered (2026-10-31 真机：50 个会话只覆盖 19 个);
 *   - **subagents are skipped entirely** — no check, no ledger entry (`isSubagentSession`);
 *   - **the check runs once per session** — retries reuse the cached report instead of re-running
 *     `pnpm run check` (which is the expensive part);
 *   - **bounded attempts** — a missing agent is retried at most `maxAttempts` times, then charter
 *     records the failure and stops (no silent retry storm);
 *   - **never throws** — every path returns an outcome object; the caller only logs.
 *
 * charter does not delete files, does not edit configuration and does not commit; this module only
 * reads and, on success, hands one message to the host.
 */
import path from 'node:path'

import { DEFAULT_ALLOWED_BRANCHES, DEFAULT_CHECK_COMMAND, DEFAULT_CHECK_TIMEOUT_MS, collectWorkspaceReport } from './checks.js'
import { MAX_LINES, buildCharterMessage, renderReport } from './report.js'
import { DEFAULT_RULES_COUNT, MAX_RULES_COUNT } from './rules.js'

/**
 * Injections per host run. **`0` = unlimited** (the default since 2026-10-31).
 *
 * The old default `1` was the main reason charter covered only 19 of 50 sessions: after the first
 * injection of a host run every other session returned `cap-reached` **without even running the
 * check**, and the on-disk ledger — the thing that actually guarantees "once per session" — never
 * got a say. `cap` is now an emergency brake for a machine where many sessions start at once, not
 * a coverage limit. See 设计正文 第五节 for the boundary (ledger ring = 200).
 */
export const DEFAULT_CAP = 0
/** How often we may look for the agent of one session before giving up. */
export const DEFAULT_MAX_ATTEMPTS = 3

/**
 * Read the plugin config. Defaults live here, the profile only writes differences
 * (插件规范 第七节 第 1 条).
 */
export function normalizeSettings(config = {}) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    enabled: raw.enabled !== false,
    // ★ 2026-11-02: a passing report is noise in the session ("合格那就不用弹出来吧"). Default **off**;
    // flip it to `true` on a workspace that really wants the ✓ facts + the rules section every session.
    injectWhenClean: raw.injectWhenClean === true,
    workspaceRoot: asPath(raw.workspaceRoot),
    repoDir: nonEmpty(raw.repoDir),
    checkCwd: asPath(raw.checkCwd),
    profileName: nonEmpty(raw.profileName),
    checkWiring: raw.checkWiring !== false,
    cap: capValue(raw.cap, DEFAULT_CAP),
    maxAttempts: positiveInt(raw.maxAttempts, DEFAULT_MAX_ATTEMPTS),
    maxLines: positiveInt(raw.maxLines, MAX_LINES),
    // 使用者反馈规矩: how many rules travel with the report, and where to read them from
    // (default: `docs/设计/使用者反馈规矩.md` inside the repo). `0` = the section never appears,
    // and the file is not even read.
    rulesCount: rulesCountValue(raw.rulesCount, DEFAULT_RULES_COUNT),
    rulesFile: nonEmpty(raw.rulesFile),
    runCheck: raw.runCheck !== false,
    checkCommand: nonEmpty(raw.checkCommand) ?? DEFAULT_CHECK_COMMAND,
    checkTimeoutMs: positiveInt(raw.checkTimeoutMs, DEFAULT_CHECK_TIMEOUT_MS),
    allowedBranches: Array.isArray(raw.allowedBranches) && raw.allowedBranches.length
      ? raw.allowedBranches.map((item) => String(item)).filter(Boolean)
      : DEFAULT_ALLOWED_BRANCHES,
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function asPath(value) {
  const text = nonEmpty(value)
  return text ? path.resolve(text) : undefined
}

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/** `rulesCount` differs from the other numbers in one way: **0 is meaningful** (switch the section off). */
function rulesCountValue(value, fallback) {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(Math.floor(value), MAX_RULES_COUNT))
}

/**
 * `cap` is the second number where **`0` is meaningful**: it means "no per-run cap". So it must not
 * go through `positiveInt` (which would turn `0` back into the default). Negative / non-numeric
 * values fall back; there is no upper bound to clamp — the per-session ledger is the real limit.
 */
function capValue(value, fallback) {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

/**
 * Is this session a **subagent**? Then charter stays completely out of the way: no check, no
 * ledger entry, no injection.
 *
 * A subagent does not read the constitution or keep the ledger — it has one job, and a workspace
 * self-check is pure noise inside it (2026-10-31 账本里 19 条裸 uuid 就是子智能体会话).
 * `delegationDepth` is the host's own field (`plugins/preface` / `plugins/delegate` use the same
 * one); `origin: 'subagent'` is the second spelling, so a host that only reports one of them still
 * cannot sneak a subagent through. Anything unreadable counts as "not a subagent" — a missing
 * skip can only cost one extra report, never a silent hole.
 */
export function isSubagentSession(session) {
  const depth = session?.header?.delegationDepth ?? session?.delegationDepth
  if (Number.isFinite(depth) && depth > 0) return true
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

/**
 * Is this report a genuine pass? "Clean" means **nothing wrong and nothing unresolved**:
 * no violation *and* no unchecked item. A report with only `facts` (dirty git tree, a plugin that is
 * not wired into this profile, …) still counts as clean — those are facts by design (设计正文 3.2/3.4),
 * not things the human has to fix.
 *
 * The distinction matters because "未核" is **not** a pass (设计正文 3.3: 宁可说"没核到"，也不许说"通过了").
 */
export function isCleanReport(report) {
  const violations = Array.isArray(report?.violations) ? report.violations : []
  const unchecked = Array.isArray(report?.unchecked) ? report.unchecked : []
  return violations.length === 0 && unchecked.length === 0
}

/**
 * Where is this session's workspace root?
 *
 * The session header carries the workspace (`cwd`) — the same field the backup plugin reads out of
 * the session files. Field names differ between host versions, so several spellings are tried and
 * `undefined` simply means "cannot check this session" (recorded as unchecked, never as a violation).
 * A profile can pin it with `workspaceRoot` when auto-detection comes up empty.
 */
export function workspaceRootOf(session) {
  const candidates = [
    session?.header?.cwd,
    session?.cwd,
    session?.header?.workspaceRoot,
    session?.workspaceRoot,
    session?.header?.workspace,
  ]
  for (const value of candidates) {
    const text = nonEmpty(value)
    if (text) return path.resolve(text)
  }
  return undefined
}

/** The live agent of this session, if the host has one. Never resumes a session (that would be steering). */
export function resolveAgent(agents, sessionId) {
  if (!agents) return undefined
  try {
    const agent = typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (agent && typeof agent.followup === 'function') return agent
  } catch {
    // fall through to the list scan
  }
  try {
    const list = typeof agents.list === 'function' ? agents.list() : []
    for (const item of Array.isArray(list) ? list : []) {
      if (item?.id === sessionId && typeof item.followup === 'function') return item
    }
  } catch {
    // no agent is the same as an unusable agent here
  }
  return undefined
}

/** In-process bookkeeping. HMR re-runs `apply()`, so this is a cache, not the source of truth. */
export function createRunState() {
  return {
    /** Sessions that are done for this process (successfully injected or given up on). */
    done: new Set(),
    /** Sessions with an attempt in flight — guards against two events racing. */
    inFlight: new Set(),
    /** Attempt counter per session. */
    attempts: new Map(),
    /** Cached report per session: the check itself must not run twice. */
    reports: new Map(),
    /** How many messages this process has injected. */
    injected: 0,
  }
}

/**
 * The one entry point used by `index.js` (and by the tests).
 *
 * @param {object} input
 * @param {string} input.sessionId
 * @param {object} [input.session] the live session object from `session/event`
 * @param {object} [input.agents] host `agents` service (soft dependency)
 * @param {{ has: Function, mark: Function }} [input.ledger]
 * @param {object} [input.state] `createRunState()` result
 * @param {object} [input.settings] `normalizeSettings()` result
 * @param {object} [input.logger] host logger (`info` / `warn`)
 * @param {object} [input.deps] injectable IO for tests (`collect` / `buildMessage` / `render`)
 * @returns {Promise<{ injected: boolean, code: string }>}
 */
export async function runCharterForSession(input = {}) {
  const {
    sessionId,
    session,
    agents,
    ledger,
    state = createRunState(),
    settings = normalizeSettings(),
    logger,
    deps = {},
  } = input

  const collect = deps.collect ?? collectWorkspaceReport
  const buildMessage = deps.buildMessage ?? buildCharterMessage
  const render = deps.render ?? renderReport
  const log = (level, line) => {
    try {
      logger?.[level]?.(line)
    } catch {
      // Logging must never affect the session.
    }
  }
  const outcome = (code, extra = {}) => ({ injected: false, code, ...extra })

  const id = nonEmpty(sessionId)
  if (!id) return outcome('no-session-id')
  if (settings.enabled === false) return outcome('disabled')
  // Subagents are out of scope **before anything else**: no check, no ledger entry, no message.
  // Checking here (rather than in `index.js`) keeps the rule testable and covers every caller.
  if (isSubagentSession(session)) return outcome('subagent')
  // "this session is already handled" is checked **before** the per-run cap: the specific reason is
  // the useful one for diagnosis, and it must not be masked once the cap has been used up.
  if (state.done.has(id)) return outcome('done')
  if (state.inFlight.has(id)) return outcome('in-flight')

  try {
    if (await ledger?.has?.(id)) {
      state.done.add(id)
      return outcome('already-recorded')
    }
  } catch {
    // A broken ledger must not stop the self-check; worst case it can inject twice.
  }

  // `cap: 0` = no per-run cap; the per-session ledger is the bound (设计正文 4.3 / 第五节).
  if (settings.cap > 0 && state.injected >= settings.cap) return outcome('cap-reached')

  const attempts = (state.attempts.get(id) ?? 0) + 1
  state.attempts.set(id, attempts)
  state.inFlight.add(id)

  /** Give up path: after the last attempt the session is marked "done" in the ledger. */
  const giveUp = async (code, extra = {}) => {
    if (attempts >= settings.maxAttempts) {
      state.done.add(id)
      const stored = await markLedger(ledger, id, { status: 'failed', reason: code, attempts, root: extra.root ?? null })
      if (!stored) log('warn', `charter: 记账写盘失败（${code}）—— 下次开机可能再试一遍`)
      log('warn', `charter: 会话 ${short(id)} 的自检放弃了（${code}，试了 ${attempts} 次）`)
    } else {
      log('warn', `charter: 会话 ${short(id)} 的自检这次没做成（${code}），等下一个事件再试（${attempts}/${settings.maxAttempts}）`)
    }
    return outcome(code, { attempts, ...extra })
  }

  try {
    const root = settings.workspaceRoot ?? workspaceRootOf(session)
    if (!root) return await giveUp('no-workspace-root')

    // The check runs **once per session**; later attempts reuse the cached report.
    let report = state.reports.get(id)
    if (!report) {
      report = await collect({ root, settings, deps })
      state.reports.set(id, report)
    }

    // ★ 2026-11-02: **合格不打扰**. A clean report is recorded and then dropped — no agent lookup, no
    // `followup`, nothing queued in the session (requirement: repeated reports queue in the session and disturb work).
    // The ledger entry keeps "this session has been checked", so the expensive check still runs once.
    if (!settings.injectWhenClean && isCleanReport(report)) {
      state.done.add(id)
      const stored = await markLedger(ledger, id, {
        status: 'clean',
        attempts,
        root,
        violations: 0,
        unchecked: 0,
        rules: rulesStatus(report),
      })
      if (!stored) log('warn', 'charter: 自检合格、不打扰会话；但记账写盘失败 —— 下次开机可能再查一遍')
      log('info', `charter: 会话 ${short(id)} 自检合格（0 违规、0 未核），按 injectWhenClean=false 不注入`)
      return { injected: false, code: 'clean', attempts, root, report }
    }

    const agent = resolveAgent(agents, id)
    if (!agent) return await giveUp('no-agent', { root })

    // The list of feedback rules is read inside `collect()` — the one self-check per session — so
    // a retry reuses it instead of hitting the disk again (需求第 3 条).
    const text = render(report, { maxLines: settings.maxLines, rulesCount: settings.rulesCount })
    agent.followup(buildMessage(text))

    state.injected += 1
    state.done.add(id)
    const stored = await markLedger(ledger, id, {
      status: 'injected',
      attempts,
      root,
      violations: report.violations.length,
      unchecked: report.unchecked.length,
      rules: rulesStatus(report),
    })
    if (!stored) log('warn', `charter: 注入成功但记账写盘失败 —— 下次开机可能重复注入一次`)
    log('info', `charter: 已把自检结论注入会话 ${short(id)}（${report.violations.length} 项违规、${report.unchecked.length} 项未核、使用者反馈 ${rulesStatus(report) ?? '-'}）`)
    return { injected: true, code: 'injected', attempts, root, text, report }
  } catch (error) {
    // ★ 需求第 2 条：注入失败**不许**影响会话。
    log('warn', `charter: 自检/注入失败（已忽略，不影响会话）：${String(error?.message ?? error)}`)
    return await giveUp('threw')
  } finally {
    state.inFlight.delete(id)
  }
}

/** A ledger write is best effort; the outcome never depends on it. */
async function markLedger(ledger, sessionId, entry) {
  try {
    return Boolean(await ledger?.mark?.(sessionId, entry))
  } catch {
    return false
  }
}

/**
 * The ledger keeps the feedback-list outcome ("ok" / "missing" / "empty" / "unchecked" / "off") so
 * that "the rules were not injected" can be told apart from "there was nothing to inject".
 * A report from an older/injected `collect` simply has no rules: that is `undefined`, not a lie.
 */
function rulesStatus(report) {
  const status = report?.rules?.status
  return typeof status === 'string' && status ? status : undefined
}

function short(id) {
  const text = String(id ?? '-')
  return text.length > 14 ? `${text.slice(0, 10)}…` : text
}
