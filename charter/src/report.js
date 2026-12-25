/**
 * Turning a report into the one message we inject (design: `docs/设计/charter强制规范.md` 第四节).
 *
 * Three hard rules live here:
 *
 *   1. **the message must carry `message.id`** (a non-empty UUID). This is the constitution's
 *      铁律 6: a host-level injection without an id once made the whole session unreadable
 *      ("lacks an identified message"). `buildCharterMessage` is the only place charter builds a
 *      message, and `test/message.test.mjs` + `test/run.test.mjs` guard this line.
 *   2. **the text stays short** (≤ `MAX_LINES` lines): one verdict line, one line per violation,
 *      one line per unchecked item, then the 使用者反馈 section. **No constitution digest** since
 *      2026-10-31: `AGENTS.md` is injected by the host every turn, so repeating it here was pure
 *      duplication (`CHARTER_DIGEST` used to be the last line).
 *   3. **the feedback section never eats the rest**: its size is reserved first, so a long list —
 *      or a long violation list — can only shrink *itself*, never push the message over the cap.
 */
import { randomUUID } from 'node:crypto'

import { DEFAULT_RULES_COUNT, MAX_RULES_COUNT, RULES_RELATIVE } from './rules.js'

/** Hard cap on the injected text (12 before the 使用者反馈 section existed; +4 for it). */
export const MAX_LINES = 16

/**
 * How many `✓` fact lines a **clean** report may carry: one per self-check item
 * (工作区根计数 / git 分支与未提交改动 / `pnpm run check` / `插件装配 N/M`).
 *
 * It used to be 2, which silently hid the two facts that 2026-10-31 turned *into* facts —
 * "未提交改动" and "插件装配" would never have been visible at all. Four lines still fit the
 * 16-line budget with room to spare, so the cap is now "one per item" instead of "two at most".
 */
export const MAX_FACTS = 4

/** How a "could not read the list" status is worded (`loadFeedbackRules` in `src/rules.js`). */
const RULES_REASON = {
  missing: '清单读不到',
  empty: '清单为空',
  unchecked: '读清单没成',
}

/**
 * The injected message. Shape matches the platform's own user messages, which is what
 * `agent.followup()` accepts and what the host validates.
 *
 * ★ `id` is not decoration — see the header of this file.
 */
export function buildCharterMessage(text) {
  const value = typeof text === 'string' && text.trim() ? text.trim() : 'charter：自检没有结论'
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: value }], source: { kind: 'user' } }
}

/**
 * The 使用者反馈 tail: one title line plus at most N item lines.
 *
 * `undefined` rules (a caller that never asked for the list) render **nothing** — a workspace
 * without the file history must not gain a permanent "未核" line. `status: 'off'` is the same.
 * A list that exists but could not be read becomes exactly **one** line and is **never** a
 * violation (需求第 3 条：记"未核"，不许报成违规).
 *
 * @param {object|undefined} rules `report.rules` from `loadFeedbackRules`
 * @param {number} count configured N
 * @param {number} limit whole-message line budget (used to clamp N itself)
 */
export function renderRulesSection(rules, count = DEFAULT_RULES_COUNT, limit = MAX_LINES) {
  if (!rules || typeof rules !== 'object') return []
  const status = typeof rules.status === 'string' ? rules.status : ''
  if (status === 'off') return []
  const label = typeof rules.label === 'string' && rules.label ? rules.label : RULES_RELATIVE
  const wanted = clampItems(count, limit)
  if (!wanted) return []

  if (status !== 'ok') {
    const reason = RULES_REASON[status] ?? '清单未核'
    return [`使用者反馈：未核（${reason}：${label}）`]
  }
  const items = (Array.isArray(rules.items) ? rules.items : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .slice(0, wanted)
  if (!items.length) return [`使用者反馈：未核（${RULES_REASON.empty}：${label}）`]
  return [`使用者反馈（前 ${items.length} 条，全表见 ${label}）`, ...items.map((item) => `• ${item}`)]
}

/** N is bounded twice: by `MAX_RULES_COUNT` and by the line budget (head + title + 1 body line). */
function clampItems(count, limit) {
  const wanted = Number.isFinite(count) ? Math.floor(count) : DEFAULT_RULES_COUNT
  return Math.max(0, Math.min(wanted, MAX_RULES_COUNT, Math.floor(limit) - 3))
}

/**
 * Render the report as the injected text.
 * @param {{ root?: string, violations?: object[], unchecked?: object[], facts?: string[], rules?: object }} report
 * @param {{ maxLines?: number, rulesCount?: number }} [options]
 */
export function renderReport(report = {}, { maxLines = MAX_LINES, rulesCount = DEFAULT_RULES_COUNT } = {}) {
  const limit = Number.isFinite(maxLines) && maxLines >= 4 ? Math.floor(maxLines) : MAX_LINES
  const root = typeof report.root === 'string' && report.root ? report.root : undefined
  const violations = Array.isArray(report.violations) ? report.violations : []
  const unchecked = Array.isArray(report.unchecked) ? report.unchecked : []
  const facts = Array.isArray(report.facts) ? report.facts : []

  // ★ 2026-11-02: the verdict line is the same yardstick as `isCleanReport()` in `run.js` — **合格**
  // must mean "0 违规 **and** 0 未核", otherwise a report that only says "could not check" would
  // claim to be a pass (3.3: 宁可说"没核到"，也不许说"通过了").
  const verdict = violations.length
    ? `${violations.length} 项违规`
    : unchecked.length
      ? `${unchecked.length} 项未核`
      : '合格'
  const head = `charter 工作区自检${root ? `（${root}）` : ''}：${verdict}`
  const body = [
    ...violations.map((item) => `✗ ${item.check}：${item.detail}`),
    ...unchecked.map((item) => `? ${item.check}：未核（${item.detail}）`),
  ]
  // When nothing is wrong, the positive facts are worth a line each (one per self-check item);
  // when something is wrong, the violations get the room instead.
  if (!violations.length) body.push(...facts.slice(0, MAX_FACTS).map((fact) => `✓ ${fact}`))

  // The feedback section is reserved **before** the body gets its room: it is the part the user
  // asked for (2026-10-19), so a noisy workspace may lose detail lines but never this section.
  // The remaining budget is: 1 head line + the body + the rules section (no digest line any more).
  const rulesLines = renderRulesSection(report.rules, rulesCount, limit)
  const room = Math.max(1, limit - rulesLines.length - 1)
  const overflow = body.length > room
  const shown = overflow ? body.slice(0, room - 1) : body

  const lines = [head, ...shown]
  if (overflow) lines.push(`…还有 ${body.length - shown.length} 行（超出 ${limit} 行上限，已截断）`)
  lines.push(...rulesLines)
  return lines.join('\n')
}
