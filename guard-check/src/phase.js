/**
 * The update-and-replace phase that runs after the health check.
 *
 * Order matters: health check first (what is broken), then upstream (what exists), then the
 * decisions, then the actions — and every action is bounded by `settings` (per-run caps,
 * per-package cooldown). Nothing in here throws out: a failed step becomes a line in the
 * report, because a broken registry must not break the whole self-check.
 */
import { resolveAll, isOutdated, summarize } from './upstream.js'
import { decideAll } from './decide.js'
import { readActions, writeActions, recordAction, describeAction } from './actions.js'
import { service, listBundles, latestCompatible } from './host.js'
import { updateOne } from './update.js'
import { licenseGate, replacementPrompt, startReplacement } from './replace.js'

const pad = (value, width) => String(value ?? '').padEnd(width)

/** Host-authoritative newest installable version; npm `latest` is only the fallback. */
export async function pinHostVersions({ pm, rows }) {
  if (!pm || typeof pm.listVersions !== 'function') return rows
  for (const row of rows) {
    if (row.kind !== 'npm') continue
    if (!row.outdated) continue
    const latest = await latestCompatible(pm, row.name)
    if (latest.status === 'ok') {
      row.npmLatest = row.latestVersion
      row.latestVersion = latest.version
      row.outdated = isOutdated(row.installedVersion, row.latestVersion)
      row.hostChecked = true
    } else {
      row.hostRefusal = latest.reason
    }
  }
  return rows
}

/** Workspace that holds the plugin repository, for a replacement session. */
export function pickReplacementWorkspace(items, wanted = '') {
  const list = Array.isArray(items) ? items : []
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase()
  const wantedNorm = norm(wanted)
  if (wantedNorm) {
    const hit = list.find((w) => norm(w.path) === wantedNorm)
    if (hit) return hit
  }
  const repo = list.find((w) => /deep-seek-harness-plug-in/.test(norm(w.path)))
  return repo ?? list[0] ?? null
}

/**
 * @returns {Promise<{text: string, applied: object[], failed: object[], replaced: object[],
 *   skipped: object[], rows: object[]}>}
 */
export async function runUpdatePhase({ ctx, dshHome, profileDir, built, settings = {}, now = new Date(), workspaces = [], fetchImpl = fetch }) {
  const empty = { text: '', applied: [], failed: [], replaced: [], skipped: [], rows: [] }
  if (!settings.autoUpdate && !settings.autoReplace) return empty
  const pm = service(ctx, 'pluginManager')
  const deps = built.deps ?? []
  if (!deps.length) return empty

  const actions = await readActions(dshHome)
  const rows = await resolveAll({ deps, profileDir, now, fetchImpl })
  await pinHostVersions({ pm, rows })
  const { plans } = decideAll({ rows, health: built.health, actions, settings, now })
  const byName = new Map(rows.map((row) => [row.name, row]))
  const bundles = await listBundles(pm)
  const baseline = built.baseline ?? {}

  let ledger = actions
  const applied = []
  const failed = []
  const replaced = []
  const skipped = []

  for (const plan of plans) {
    if (plan.action === 'update') {
      const row = byName.get(plan.name)
      // Compare the new version against what is installed right now (not against the last
      // run): "did this update start talking to somebody new?" is a question about the diff
      // between old and new bytes. `null` means "no baseline" — the review then records the
      // host list without blocking, instead of calling every host new.
      const previous = built.observations?.[plan.name] ?? baseline[plan.name] ?? null
      const result = await updateOne({
        pm,
        name: plan.name,
        version: plan.version,
        from: row?.installedVersion ?? '',
        profileDir,
        currentHosts: Array.isArray(previous?.hosts) ? previous.hosts : null,
        currentBytes: typeof previous?.bytes === 'number' ? previous.bytes : null,
        allowedHosts: Array.isArray(settings.allowedHosts?.[plan.name]) ? settings.allowedHosts[plan.name] : [],
        enabled: bundles?.get?.(plan.name)?.enabled ?? true,
        fetchImpl,
      })
      ledger = recordAction(ledger, {
        name: plan.name,
        action: 'update',
        result: result.ok ? 'ok' : 'failed',
        now,
        error: result.error,
        from: result.from,
        to: plan.version,
      })
      const line = {
        name: plan.name,
        from: result.from,
        to: plan.version,
        stage: result.stage,
        error: result.error ?? null,
        review: result.review ?? null,
        application: result.application ?? null,
      }
      if (result.ok) applied.push(line)
      else failed.push(line)
      continue
    }
    if (plan.action === 'replace') {
      const row = byName.get(plan.name)
      const gate = licenseGate(row?.license)
      if (!gate.ok) {
        skipped.push({ name: plan.name, reason: `许可证闸门未过：${gate.reason}` })
        ledger = recordAction(ledger, { name: plan.name, action: 'replace', result: 'rejected', now, error: gate.reason })
        continue
      }
      const workspace = pickReplacementWorkspace(workspaces, settings.repoPath)
      if (!workspace) {
        // Record it too, otherwise every tick repeats the same line and nothing backs off.
        skipped.push({ name: plan.name, reason: '没有可用工作区，起不了自建会话' })
        ledger = recordAction(ledger, { name: plan.name, action: 'replace', result: 'failed', now, error: '没有可用工作区' })
        continue
      }
      const stamp = now.toISOString().slice(0, 16).replace('T', ' ')
      const prompt = replacementPrompt({
        name: plan.name,
        installedVersion: row?.installedVersion ?? null,
        availableVersion: row?.latestVersion ?? null,
        upstream: row?.upstream ?? null,
        license: row?.license ?? null,
        broken: built.health?.[plan.name]?.problems ?? [],
        repoPath: workspace.path ?? null,
        silentDays: row?.daysSincePublish ?? null,
      })
      const started = await startReplacement({
        ctx,
        workspace,
        prompt,
        title: `插件自建填补 ${plan.name} ${stamp}`,
        agentPreset: settings.agentPreset,
      })
      if (started.error) {
        failed.push({ name: plan.name, stage: 'replace', error: started.error })
        ledger = recordAction(ledger, { name: plan.name, action: 'replace', result: 'failed', now, error: started.error })
      } else {
        replaced.push({ name: plan.name, sessionId: started.sessionId, workspace: workspace.title ?? workspace.path })
        ledger = recordAction(ledger, { name: plan.name, action: 'replace', result: 'ok', now })
      }
      continue
    }
    if (plan.action === 'report' || plan.action.startsWith('wait')) {
      skipped.push({ name: plan.name, reason: plan.reason, action: plan.action })
    }
  }

  // A file on disk is not the same as a bundle the host can still list: after an HMR swap the
  // bundle row carries an `error` when its declared rows cannot be resolved.
  if (applied.length && pm && typeof pm.listBundles === 'function') {
    const after = await listBundles(pm).catch(() => null)
    if (after) {
      for (const item of applied.slice()) {
        const row = after.get(item.name)
        const problem = !row ? '装完在插件列表里找不到' : (row.error ? `装完插件列表带错误：${row.error.code ?? row.error.message ?? 'unknown'}` : null)
        if (!problem) continue
        applied.splice(applied.indexOf(item), 1)
        failed.push({ ...item, stage: 'bundle-list', error: problem })
      }
    }
  }

  // A failed write means the cooldown is not persisted — say so instead of swallowing it,
  // otherwise the next run may redo the same update.
  try {
    await writeActions(dshHome, ledger)
  } catch (error) {
    failed.push({ name: '(处置台账)', stage: 'actions-write', error: String(error?.message ?? error) })
  }
  return { text: renderSection({ rows, plans, applied, failed, replaced, skipped }), applied, failed, replaced, skipped, rows }
}

/** Human report for the update phase; also what the summary session sees. */
export function renderSection({ rows, plans, applied, failed, replaced, skipped }) {
  const counts = summarize(rows)
  const lines = ['', `上游比对：${counts.total} 个第三方包，${counts.outdated} 个有新版，${counts.unknown} 个查不到上游`]
  for (const row of rows) {
    if (row.kind === 'own-local') continue
    const version = row.installedVersion ?? '缺失'
    const latest = row.latestVersion ?? '?'
    const age = row.daysSincePublish === null || row.daysSincePublish === undefined ? '发布时间未知' : `${row.daysSincePublish} 天前发布`
    const plan = plans.find((p) => p.name === row.name)
    const tag = plan?.action === 'update' ? `→ 更新到 ${latest}` : plan?.action === 'replace' ? '→ 自建填补' : plan?.action ? `→ ${plan.action}` : ''
    lines.push(`${pad(row.name, 44)} ${pad(version, 12)} ${pad(latest, 12)} ${pad(age, 16)} ${tag}`)
  }
  if (applied.length) {
    lines.push('', `已自动更新 ${applied.length} 个：`)
    for (const item of applied) {
      const hosts = item.review?.newHosts?.length ? `，新增域名 ${item.review.newHosts.join(',')}` : '，无新增外呼域名'
      const restart = item.application === 'restart-required' ? '，**需重启宿主才生效**' : ''
      lines.push(`  ${item.name} ${item.from} → ${item.to}（预审通过：${item.review?.files ?? '?'} 文件${hosts}${restart}）`)
    }
  }
  if (failed.length) {
    lines.push('', `更新失败 ${failed.length} 个：`)
    for (const item of failed) lines.push(`  ${item.name}：${item.stage}：${item.error}`)
  }
  if (replaced.length) {
    lines.push('', `已起自建会话 ${replaced.length} 个：`)
    for (const item of replaced) lines.push(`  ${item.name}（会话 ${item.sessionId}，工作区 ${item.workspace}）`)
  }
  if (skipped.length) {
    lines.push('', `未动手 ${skipped.length} 个：`)
    for (const item of skipped) lines.push(`  ${item.name}：${item.reason}`)
  }
  lines.push('', '说明：更新前会下载目标版本解包预审（入口/patch/新增外呼域名/体积），预审不过不装；装完复核失败会自动回滚。')
  return lines.join('\n')
}

export { describeAction }
