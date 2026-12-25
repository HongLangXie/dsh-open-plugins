/**
 * 使用者反馈规矩 — the rules the user has had to repeat, read out of the repo itself
 * (design: `docs/设计/charter强制规范.md` 第 3.5 节; truth source: `docs/设计/使用者反馈规矩.md`).
 *
 * Why the list is a file in the repo and not a constant in this code (requirement recorded 2026-10-19:
 * the plugin's content should be updatable without the user having to repeat reminders). A constant can only be changed by
 * editing plugin code and re-releasing it; a file in the repo travels with the version, shows up in
 * a diff, and can be reviewed.
 *
 * Bounded and harmless (原则 7):
 *   - at most `MAX_RULES_SCAN` lines are looked at and at most `MAX_RULES_CANDIDATES` locations are
 *     probed; every rule is cut to `MAX_RULE_CHARS` and the caller only keeps the first `count`;
 *   - **nothing here throws**: a missing / empty / unreadable list becomes a `status`, never a
 *     violation and never a failed injection (需求第 3 条).
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** Where the truth source lives, relative to a repo directory (the label shown in the report). */
export const RULES_RELATIVE = 'docs/设计/使用者反馈规矩.md'
/** How many rules are injected by default. */
export const DEFAULT_RULES_COUNT = 3
/** Hard cap on the configured count: the injected text has a line budget too. */
export const MAX_RULES_COUNT = 8
/** One rule = one line, and one line must stay short (the doc says ≤40 chars). */
export const MAX_RULE_CHARS = 40
/** How many lines of the file are looked at (a runaway file cannot cost unbounded work). */
export const MAX_RULES_SCAN = 400
/** How many directories are probed for the file before giving up. */
export const MAX_RULES_CANDIDATES = 5

/**
 * `- x` / `* x` / `+ x` / `1. x` / `2、x` / `3) x` — the only lines that count as rules.
 *
 * `-`/`*`/`+`/`1.` need whitespace after the marker (`-A` and `1.5` are not list items); the
 * unambiguous Chinese/ASCII delimiters `、` `)` `）` do not.
 */
const RULE_MARKER = /^(?:[-*+]\s+|\d{1,3}[、)）]\s*|\d{1,3}\.\s+)(.*)$/

/**
 * One raw line → the rule text, or `''` when the line is not a rule.
 * Headings, quotes, tables and fences are deliberately not rules: the doc's own prose must never
 * leak into the injected list.
 */
export function stripRuleMarker(raw) {
  const line = String(raw ?? '').trim()
  if (!line || /^[#>|`]/.test(line)) return ''
  const match = RULE_MARKER.exec(line)
  if (!match) return ''
  const body = match[1].trim()
  if (!body || /^[#>|`]/.test(body)) return ''
  // Collapse internal whitespace: the injected text is one line per rule.
  return body.replace(/\s+/g, ' ')
}

/** Cut one rule to `maxChars` (the ellipsis is part of the budget). */
function cut(text, maxChars) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_RULE_CHARS
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Parse the list file.
 * @param {string} text
 * @param {{ limit?: number, maxChars?: number, scan?: number }} [options]
 * @returns {{ items: string[], total: number }} `items` is already limited; `total` counts all items found
 */
export function parseFeedbackRules(text, { limit = MAX_RULES_COUNT, maxChars = MAX_RULE_CHARS, scan = MAX_RULES_SCAN } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).slice(0, Math.max(1, Math.floor(scan)))
  const all = []
  for (const line of lines) {
    const rule = stripRuleMarker(line)
    if (rule) all.push(cut(rule, maxChars))
  }
  const wanted = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
  return { items: all.slice(0, wanted), total: all.length }
}

/** Clamp a configured count into `0..MAX_RULES_COUNT` (`0` = the section is switched off). */
export function clampRulesCount(value, fallback = DEFAULT_RULES_COUNT) {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(Math.floor(value), MAX_RULES_COUNT))
}

/** `readFile` with the BOM stripped (PowerShell writes one; it would eat the first rule's marker). */
async function readRulesText(file) {
  const text = await readFile(file, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Which file to read: the configured one, else the first repo (sorted, bounded) that actually has
 * the truth source. When none of them has it the first candidate is returned anyway — reporting
 * "清单读不到" is more useful than going silent.
 *
 * @param {{ root?: string, repos?: string[], file?: string, exists?: Function }} input
 * @returns {Promise<string|undefined>}
 */
export async function resolveRulesFile({ root, repos = [], file, exists } = {}) {
  const explicit = typeof file === 'string' && file.trim() ? file.trim() : ''
  if (explicit) return path.isAbsolute(explicit) ? explicit : path.resolve(root ?? process.cwd(), explicit)

  const dirs = (Array.isArray(repos) ? repos : []).filter((dir) => typeof dir === 'string' && dir)
  const bases = (dirs.length ? [...dirs].sort() : (root ? [root] : [])).slice(0, MAX_RULES_CANDIDATES)
  if (!bases.length) return undefined
  const candidates = bases.map((dir) => path.join(dir, ...RULES_RELATIVE.split('/')))
  if (typeof exists !== 'function') return candidates[0]
  for (const candidate of candidates) {
    try {
      if (await exists(candidate)) return candidate
    } catch {
      // An unreadable candidate is simply not a match; the next one gets a turn.
    }
  }
  return candidates[0]
}

/**
 * Load the list, once per self-check. **Never throws.** The result travels on the report as
 * `report.rules` and is rendered as one title line (+ N item lines) by `src/report.js`.
 *
 * @param {{ root?: string, repos?: string[], file?: string, count?: number, read?: Function, exists?: Function }} input
 * @returns {Promise<{ status: string, items: string[], total: number, label: string, file?: string, detail?: string }>}
 */
export async function loadFeedbackRules({ root, repos = [], file, count = DEFAULT_RULES_COUNT, read = readRulesText, exists } = {}) {
  const label = typeof file === 'string' && file.trim() ? file.trim() : RULES_RELATIVE
  const wanted = clampRulesCount(count)
  // `rulesCount: 0` = the user switched the section off: no IO at all.
  if (wanted === 0) return { status: 'off', items: [], total: 0, label }

  let target
  try {
    target = await resolveRulesFile({ root, repos, file, exists })
  } catch (error) {
    return { status: 'unchecked', items: [], total: 0, label, detail: oneLine(error) }
  }
  if (!target) return { status: 'unchecked', items: [], total: 0, label, detail: '找不到仓库目录' }

  let text
  try {
    text = await read(target)
  } catch (error) {
    const missing = String(error?.code ?? '') === 'ENOENT'
    return {
      status: missing ? 'missing' : 'unchecked',
      items: [],
      total: 0,
      label,
      file: target,
      detail: missing ? '清单不存在' : oneLine(error),
    }
  }

  const { items, total } = parseFeedbackRules(text, { limit: wanted })
  if (!items.length) return { status: 'empty', items: [], total: 0, label, file: target }
  return { status: 'ok', items, total, label, file: target, count: wanted }
}

function oneLine(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim()
}
