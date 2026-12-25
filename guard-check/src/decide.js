/**
 * The decision layer: given what the upstream says and how healthy the local copy is,
 * decide one action per package.
 *
 * Pure functions only — no fs, no network, no clock. Every rule here is a sentence the
 * report can quote back to the user, and the whole thing is testable with plain objects.
 *
 * Actions:
 *   update      — a newer upstream version exists and is inside the allowed range
 *   replace     — the local copy is broken and the author has published nothing for
 *                 `staleDays`, so waiting is pointless: hand it to a build-a-replacement session
 *   wait-author — broken, but upstream published recently; give the author time
 *   wait-retry  — the last attempt on this package failed recently; do not hammer it
 *   report      — needs a human (major bump blocked, local tarball, unknown upstream)
 *   ok          — nothing to do
 */
import { parseSemver, compareSemver, daysBetween } from './upstream.js'

export const SCOPES = Object.freeze(['patch', 'minor', 'any'])
export const DEFAULTS = Object.freeze({
  autoUpdate: true,
  updateScope: 'minor',
  staleDays: 7,
  retryAfterDays: 7,
  maxUpdates: 3,
  autoReplace: true,
  maxReplacements: 1,
  skipPackages: [],
})

/** Does the gap from `installed` to `latest` fit inside the allowed scope? */
export function updateAllowed(installed, latest, scope = DEFAULTS.updateScope) {
  const from = parseSemver(installed)
  const to = parseSemver(latest)
  // Non-semver tags (dates, "v2-latest") cannot be range-checked: only 'any' accepts them.
  if (!from || !to) return scope === 'any'
  if (to.major !== from.major) return scope === 'any'
  // 0.x rules are stricter on purpose: semver says a 0.x minor bump may break, so only
  // `any` allows it (0.46 → 0.69 is not a "minor" update in practice).
  if (from.major === 0 && to.minor !== from.minor) return scope === 'any'
  if (to.minor !== from.minor) return scope === 'minor' || scope === 'any'
  return true
}

/** `health` is `{ ok, problems, structural, missing }` from the probe pass; absent = not checked. */
export function isBroken(health) {
  return Boolean(health) && health.ok === false
}

/** Only an incomplete package on disk may be replaced. A closed port is not a dead project. */
export function isStructurallyBroken(health) {
  return isBroken(health) && health.structural === true
}

/** Was this package recorded as replaced within the cooldown window? */
export function replacedRecently(entry, now, days = DEFAULTS.retryAfterDays) {
  const at = Date.parse(String(entry?.replacedAt ?? ''))
  const current = now instanceof Date ? now.getTime() : Date.parse(String(now ?? ''))
  if (!Number.isFinite(at) || !Number.isFinite(current)) return false
  return (current - at) / 86_400_000 < days
}

/** Recent failed attempt → back off, so one broken package cannot burn a run every hour.
 *  A `rejected` attempt (pre-review refused) backs off the same way: re-downloading and
 *  re-reviewing the same refused version every minute helps nobody. */
export function inCooldown(entry, now, retryAfterDays = DEFAULTS.retryAfterDays) {
  if (!entry || (entry.lastResult !== 'failed' && entry.lastResult !== 'rejected')) return false
  const days = daysBetween(entry.lastAttemptAt, now)
  return days !== null && days < retryAfterDays
}

/**
 * How long has the author been silent? Uses the publish time of the newest upstream
 * version. Unknown upstream (no row) counts as "silent": there is nobody to wait for.
 */
export function authorSilenceDays(row, now) {
  if (!row || row.daysSincePublish === null || row.daysSincePublish === undefined) return null
  const days = Number(row.daysSincePublish)
  return Number.isFinite(days) ? days : null
}

/**
 * @param {{row: object, health?: object, actions?: object, settings?: object,
 *          now?: Date, counters?: object}} input
 * @returns {{name: string, action: string, reason: string, target?: string, version?: string}}
 */
export function decide({ row, health, actions = {}, settings = {}, now = new Date(), counters = {} } = {}) {
  const opts = { ...DEFAULTS, ...settings }
  const name = row?.name ?? '?'
  const entry = actions?.packages?.[name]
  const done = counters.updates ?? 0
  const replaced = counters.replacements ?? 0
  const silentFor = authorSilenceDays(row, now)

  if (!row) return { name, action: 'report', reason: '没有上游信息' }
  if (row.kind === 'own-local') return { name, action: 'ok', reason: '自己的插件，不参与上游比对' }
  if ((opts.skipPackages ?? []).includes(name)) {
    return { name, action: 'report', reason: `在跳过名单里（${row.outdated ? `有新版本 ${row.latestVersion}，` : ''}不自动更新）` }
  }

  // 1) Outdated. A non-registry source cannot go through the host's upgrade channel at all,
  // and the user's rule is "install it, delete it, or rebuild it" — never leave it parked.
  if (row.outdated && row.kind !== 'npm' && row.kind !== 'own-local') {
    return {
      name,
      action: 'dispose',
      reason: `${row.kind} 源（${row.installedVersion ?? '?'} → ${row.latestVersion ?? '?'}）不能走宿主升级通道：删掉重装或自己重做`,
      version: row.latestVersion ?? null,
    }
  }
  // 2) Outdated: an update is always tried first — a new version may also fix the breakage.
  if (row.outdated) {
    // The host already said this package cannot be updated (not a registry install, or no
    // version compatible with the running DSH). Downloading npm's latest and installing it
    // would only fail and burn the 7-day cooldown.
    if (row.hostRefusal) return { name, action: 'report', reason: `宿主不允许更新：${row.hostRefusal}` }
    if (!updateAllowed(row.installedVersion, row.latestVersion, opts.updateScope)) {
      return {
        name,
        action: 'report',
        reason: `新版本 ${row.latestVersion} 超出允许范围（updateScope=${opts.updateScope}），需人工决定`,
        version: row.latestVersion,
      }
    }
    if (!opts.autoUpdate) return { name, action: 'report', reason: `有新版 ${row.latestVersion}，但自动更新已关闭`, version: row.latestVersion }
    if (inCooldown(entry, now, opts.retryAfterDays)) {
      return { name, action: 'wait-retry', reason: `上次更新失败，${opts.retryAfterDays} 天内不再重试（${entry.lastError ?? ''}）` }
    }
    if (done >= opts.maxUpdates) return { name, action: 'wait-retry', reason: `本轮更新名额已满（${opts.maxUpdates}）` }
    return { name, action: 'update', reason: `${row.installedVersion ?? '?'} → ${row.latestVersion}`, version: row.latestVersion }
  }

  // 2) Not outdated. Only breakage can trigger a replacement.
  if (!isBroken(health)) {
    if (row.error) return { name, action: 'report', reason: `上游未知：${row.error}` }
    return { name, action: 'ok', reason: '已是最新，探针正常' }
  }
  const problems = (health?.problems ?? []).join('；')
  // An absent package is one `pnpm install` away from working; never hand that to a session
  // that would vendor upstream code instead.
  if (health?.missing) {
    return { name, action: 'report', reason: `包目录不存在（${problems}）——先把它装回来，不要自建` }
  }
  if (!isStructurallyBroken(health)) {
    return { name, action: 'report', reason: `运行时探针失败（${problems}），结构完好，不自动自建` }
  }
  if (row.kind === 'file-tarball' || row.kind === 'url') {
    return { name, action: 'report', reason: `本地交付物且已损坏（${problems}），没有可拉取的上游` }
  }
  // A replacement that did not fix things must not be re-issued every run.
  if (replacedRecently(entry, now, opts.retryAfterDays)) {
    return { name, action: 'wait-retry', reason: `${opts.retryAfterDays} 天内已经起过自建会话，先不重复派` }
  }
  if (!opts.autoReplace) return { name, action: 'report', reason: `已损坏（${problems}），自建填补已关闭` }
  if (inCooldown(entry, now, opts.retryAfterDays)) {
    return { name, action: 'wait-retry', reason: `上次处置失败，${opts.retryAfterDays} 天内不再重试` }
  }
  if (silentFor !== null && silentFor < opts.staleDays) {
    return { name, action: 'wait-author', reason: `已损坏（${problems}），但作者 ${silentFor} 天前刚发布过，先等更新` }
  }
  if (replaced >= opts.maxReplacements) return { name, action: 'wait-retry', reason: `本轮自建名额已满（${opts.maxReplacements}）` }
  return {
    name,
    action: 'replace',
    reason: silentFor === null
      ? `已损坏（${problems}），且查不到上游发布时间`
      : `已损坏（${problems}），作者已 ${silentFor} 天没有发布（≥ ${opts.staleDays} 天）`,
  }
}

/** Order: broken packages first (they are unusable), then by name — deterministic reports. */
export function orderRows(rows, health) {
  return [...(rows ?? [])].sort((a, b) => {
    const brokenA = isBroken(health?.[a.name]) ? 0 : 1
    const brokenB = isBroken(health?.[b.name]) ? 0 : 1
    if (brokenA !== brokenB) return brokenA - brokenB
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  })
}

/**
 * Decide for every row, applying the per-run budgets in order.
 * @returns {{plans: object[], counts: object}}
 */
export function decideAll({ rows, health, actions = {}, settings = {}, now = new Date() } = {}) {
  const counters = { updates: 0, replacements: 0 }
  const plans = []
  for (const row of orderRows(rows, health)) {
    const plan = decide({ row, health: health?.[row.name], actions, settings, now, counters })
    if (plan.action === 'update') counters.updates += 1
    if (plan.action === 'replace') counters.replacements += 1
    plans.push(plan)
  }
  return {
    plans,
    counts: {
      ...counters,
      ok: plans.filter((p) => p.action === 'ok').length,
      report: plans.filter((p) => p.action === 'report').length,
      wait: plans.filter((p) => p.action.startsWith('wait')).length,
    },
  }
}

/** Compact one-line rendering used by the report. */
export function describePlan(plan) {
  const label = {
    update: '更新',
    replace: '自建填补',
    dispose: '删或重做',
    'wait-author': '等作者',
    'wait-retry': '退避中',
    report: '待人工',
    ok: '正常',
  }[plan.action] ?? plan.action
  return `${label}：${plan.reason}`
}

export { compareSemver }
