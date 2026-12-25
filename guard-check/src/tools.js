// 一个工具：看状态 / 立刻跑一次 / 改设置。三件事都不需要界面。
// 回滚**不在这里做**：`git-backup` 备份的 `pnpm-lock.yaml` 已经把每个第三方包钉在
// 具体版本（`@michengai/dsh-im-connect@1.0.8` 这种），恢复时按清单重装就是回滚；
// 再存一份包字节属于重复造轮子（2026-11-03 使用者指出后退掉）。

import path from 'node:path'
import { normalizeSettings, readSettings, writeSettings, MODES, DEFAULTS } from './settings.js'
import { readState } from './state.js'
import { planRun } from './plan.js'
import { runOnce } from './runner.js'
import { readRuntimeVersion, readJson, readPluginManifest } from './compat.js'
import { readExemptions } from './exempt.js'
import { listVersionMismatches, setVersionMismatch, readActiveExemptions, probeVerdictsFor } from './managed.js'
import { preflightUpdate } from './preflight.js'

const FIELDS = [
  'mode', 'hour', 'weekday', 'archive', 'agentPreset', 'delaySeconds', 'waitMinutes',
  'autoUpdate', 'updateScope', 'staleDays', 'autoReplace', 'maxUpdates', 'maxReplacements', 'retryAfterDays',
  'autoAdaptCompat', 'maxAdapts', 'autoExemptCompat', 'maxExempts', 'repoPath', 'skipPackages',
]
const MODE_TEXT = { off: '关闭', boot: '每次开机', daily: '每日', weekly: '每周' }
const SCOPE_TEXT = { patch: '只补丁', minor: '补丁+次版本', any: '全部放行' }

function describe(settings, state, plan, now) {
  const lines = [
    `自检频率：${MODE_TEXT[settings.mode] ?? settings.mode}（${settings.mode}）`,
    settings.mode === 'daily' || settings.mode === 'weekly'
      ? `到点时间：${settings.hour}:00${settings.mode === 'weekly' ? `，星期 ${settings.weekday}` : ''}`
      : null,
    `检查后归档：${settings.archive ? '是' : '否'}`,
    `自动更新：${settings.autoUpdate ? '开' : '关'}（${SCOPE_TEXT[settings.updateScope] ?? settings.updateScope}；每轮最多 ${settings.maxUpdates} 个）`,
    `自建填补：${settings.autoReplace ? '开' : '关'}（损坏且作者 ${settings.staleDays} 天没发布才动手；每轮最多 ${settings.maxReplacements} 个）`,
    `版本适配：${settings.autoAdaptCompat ? '开' : '关'}（DSH 升版后把自己维护的插件 peer 范围并进当前版本，下次重启生效；每轮最多 ${settings.maxAdapts} 个）`,
    `第三方临时放行：${settings.autoExemptCompat ? '开' : '关'}（被版本门槛挡住、符号级判定 symbols-ok 且原本就在启用清单里的第三方，按宿主原生精确版本豁免临时放行；每轮最多 ${settings.maxExempts} 个；崩溃后由 crash-guard 隔离刚放行的那几个，已被隔离的不再自动放行）`,
    `版本不符合插件管理：${state.lastRunAt ? '自动移除版本已符合的（清理过期豁免）；' : ''}可在设置页「第三方自检 → 版本不一致插件管理」或 guard_check mismatch / mismatch_enable / mismatch_disable 手动启用或关闭`,
    `失败退避：同一个包失败后 ${settings.retryAfterDays} 天内不再碰`,
    settings.skipPackages.length ? `跳过名单：${settings.skipPackages.join('、')}` : null,
  ].filter(Boolean)
  lines.push('')
  lines.push(`现在该跑吗：${plan.due ? '该跑' : '不跑'}（${plan.reason}）`)
  if (state.lastRunAt) lines.push(`上次跑：${state.lastRunAt}${state.lastSessionId ? `（会话 ${state.lastSessionId}）` : ''}`)
  if (state.paused) lines.push(`⚠ 已暂停：${state.pausedReason}`)
  if (state.consecutiveFailures) lines.push(`连续失败：${state.consecutiveFailures} 次`)
  lines.push(`本机时间：${now.toISOString()}`)
  return lines.join('\n')
}

export function registerTools(ctx, { dshHome, patchSettings = {}, now = () => new Date(), profileDir = null } = {}) {
  const profileOf = () => profileDir ?? (typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.trim()
    ? process.env.DSH_PROFILE_DIR.trim()
    : path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop'))

  /** 版本不一致插件列表（读：只列 unmetRequirements 非空的已装插件）。 */
  async function readMisMatch() {
    const pdir = profileOf()
    const runtimeVersion = readRuntimeVersion()
    if (!runtimeVersion) return { ok: false, error: '读不到当前 DSH 版本' }
    const pkg = await readJson(path.join(pdir, 'package.json'))
    if (!pkg) return { ok: false, error: '读不到 profile 的 package.json' }
    const pm = ctx?.get?.('pluginManager') ?? null
    const exemptions = await readActiveExemptions({ pm, profileDir: pdir })
    const manifests = {}
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const m = await readPluginManifest(pdir, name)
      if (m) manifests[name] = m
    }
    const probeVerdicts = await probeVerdictsFor({ profileDir: pdir, manifests })
    const ledger = await readExemptions(dshHome)
    const items = await listVersionMismatches({ profileDir: pdir, runtimeVersion, exemptions, ledger, probeVerdicts })
    return { ok: true, runtimeVersion, items }
  }

  ctx.tools.register({
    name: 'guard_check',
    description:
      '插件自检 + 更新与填补 + 版本适配：status 看频率与上次结果；run 立刻跑一次（体检 → 版本适配 → 比对上游 → 预审后自动更新 / 损坏且无人维护则起会话自建 → 起总结会话并归档）；set 改设置（频率、自动更新范围、自建填补阈值、版本适配开关等）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'run', 'set', 'mismatch', 'mismatch_enable', 'mismatch_disable', 'preflight'],
          description: 'status 只读；run 立刻跑；set 改设置；mismatch 查看版本不一致的插件管理列表（只读）；mismatch_enable / mismatch_disable 手动启用或关闭一个版本不符合的插件（要 name，走宿主原生精确版本豁免 + bundle 开关）；preflight 给定 targetVersion 预检更新后哪些已装插件可能被版本门槛挡住（只读）',
        },
        name: { type: 'string', description: 'mismatch_enable / mismatch_disable 的插件包名' },
        targetVersion: { type: 'string', description: 'preflight 用的目标 DSH 版本（例如 0.3.1 或 0.4.0-rc.1）' },
        mode: { type: 'string', enum: [...MODES], description: 'off / boot（每次开机）/ daily / weekly' },
        hour: { type: 'number', description: '每日或每周几点（0-23，本地时间）' },
        weekday: { type: 'number', description: '每周模式的星期几（0=周日，1=周一…6=周六）' },
        archive: { type: 'boolean', description: '跑完是否自动归档会话' },
        agentPreset: { type: 'string', description: '新会话用的 agent 预设名（可选）' },
        delaySeconds: { type: 'number', description: '开机后等多久再跑（秒）' },
        waitMinutes: { type: 'number', description: '等会话跑完的上限（分钟）' },
        autoUpdate: { type: 'boolean', description: '有新版是否自动更新（更新前先下载预审）' },
        updateScope: { type: 'string', enum: ['patch', 'minor', 'any'], description: '允许自动升到哪一档' },
        staleDays: { type: 'number', description: '作者多少天没发布才算无人维护（1-90）' },
        autoReplace: { type: 'boolean', description: '损坏且无人维护时是否起会话自建填补' },
        maxUpdates: { type: 'number', description: '每轮最多更新几个包（1-10）' },
        maxReplacements: { type: 'number', description: '每轮最多起几个自建会话（1-3）' },
        retryAfterDays: { type: 'number', description: '某包失败后多少天内不再重试（1-30）' },
        autoAdaptCompat: { type: 'boolean', description: 'DSH 升版后是否自动把自己维护的（link: 本机源码）插件的 peer 范围并进当前运行时版本（下次重启生效）' },
        maxAdapts: { type: 'number', description: '每轮最多适配几个插件（1-20）' },
        autoExemptCompat: { type: 'boolean', description: 'DSH 升版后是否对第三方被版本门槛挡住的插件自动做宿主原生精确版本豁免临时放行（仅 symbols-ok 且原本就启用/在期望启用清单里的；崩了由 crash-guard 隔离）' },
        maxExempts: { type: 'number', description: '每轮最多临时放行几个第三方插件（1-20）' },
        repoPath: { type: 'string', description: '自建填补会话所在工作区路径（空=自动找含 deep-seek-harness-plug-in 的）' },
        skipPackages: { type: 'array', items: { type: 'string' }, description: '永不自动更新的包名（只报有新版本，不动手）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.text ?? '') }]
      },
    },
    async execute(args = {}) {
      const action = String(args.action ?? 'status')
      const disk = await readSettings(dshHome)
      let settings = normalizeSettings({ disk, patch: patchSettings })

      if (action === 'set') {
        const next = { ...disk }
        for (const field of FIELDS) {
          if (args[field] !== undefined) next[field] = args[field]
        }
        await writeSettings(dshHome, next)
        settings = normalizeSettings({ disk: next, patch: patchSettings })
        const state = await readState(dshHome)
        const plan = planRun({ settings, state, now: now() })
        return { text: `已保存设置。\n\n${describe(settings, state, plan, now())}` }
      }

      if (action === 'run') {
        const result = await runOnce({ ctx, dshHome, patchSettings, now, force: true })
        return {
          text: `手动自检：${result.ran ? '已跑' : '没跑'}（${result.reason}）\n${result.sessionId ? `会话：${result.sessionId}\n` : ''}${result.archived ? '已归档\n' : ''}${(result.notes ?? []).join('\n')}`,
        }
      }

      if (action === 'mismatch') {
        const res = await readMisMatch()
        if (!res.ok) return { text: `版本不一致插件管理：${res.error}` }
        const lines = [`版本不一致插件管理（当前 DSH ${res.runtimeVersion}）：${res.items.length} 个插件版本不符合`]
        for (const item of res.items) {
          lines.push(`- ${item.name}@${item.version ?? '?'}：${item.enabled ? '启用' : '关闭'}${item.exempted ? '（已临时放行/豁免生效）' : '（无豁免）'}${item.quarantined ? '（崩溃后被隔离）' : ''}；符号判定 ${item.probe}；${item.canEnable ? '可手动启用' : '缺导出/包，启用也会失败'}`)
        }
        if (!res.items.length) lines.push('没有版本不符合的已装插件（版本符合的自动不在列表里）。')
        lines.push('', '启用：guard_check(action="mismatch_enable", name="<包名>")；关闭：guard_check(action="mismatch_disable", name="<包名>")；设置页 → 第三方自检 → 版本不一致插件管理 同一套。')
        return { text: lines.join('\n') }
      }

      if (action === 'mismatch_enable' || action === 'mismatch_disable') {
        const name = typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) return { text: '缺少 name（插件包名）' }
        const runtimeVersion = readRuntimeVersion()
        if (!runtimeVersion) return { text: '读不到当前 DSH 版本，无法管理版本不一致插件' }
        const result = await setVersionMismatch({ ctx, dshHome, profileDir: profileOf(), runtimeVersion, name, enabled: action === 'mismatch_enable', now: now() })
        if (!result.ok) return { text: `${action === 'mismatch_enable' ? '启用' : '关闭'} ${name} 失败：${result.error ?? '未知原因'}` }
        const lines = [`${result.enabled ? '已启用' : '已关闭'} ${name}${result.key ? `（${result.key}）` : ''}`]
        if (result.enabled) lines.push(result.exempted ? `已走宿主原生精确版本豁免（${runtimeVersion}）；崩溃后由 crash-guard 只隔离它` : '当前没有版本门槛问题，无需豁免')
        if (result.revoked) lines.push('已撤销它的精确版本豁免并清掉放行台账条目')
        if (result.restartReason) lines.push(`宿主报告需重启生效（${result.restartReason}）`)
        for (const w of result.warnings ?? []) lines.push(`注意：${w}`)
        return { text: lines.join('\n') }
      }

      if (action === 'preflight') {
        const targetVersion = typeof args.targetVersion === 'string' ? args.targetVersion.trim() : ''
        if (!targetVersion) return { text: '缺少 targetVersion（目标 DSH 版本）' }
        const res = await preflightUpdate({ profileDir: profileOf(), targetVersion, currentVersion: readRuntimeVersion() })
        if (!res.ok) return { text: `更新前预检失败：${res.error}` }
        const enabled = res.rows.filter((r) => r.enabled)
        const disabled = res.rows.filter((r) => !r.enabled)
        const describeRow = (r) => {
          const head = `- ${r.name}@${r.version ?? '?'}${r.kind === 'link' ? '（本机 link 插件）' : ''}：`
          if (r.problem) return `${head}${r.message}`
          const unmet = Object.entries(r.unmet).map(([k, v]) => `${k} 当前声明 ${JSON.stringify(v)}，目标版本不满足`).join('；')
          return `${head}${unmet}${r.fix === 'adapt' ? '（更新后 guard-check 的版本适配可自动把新版本并进它的 peer 范围）' : ''}`
        }
        const lines = [`更新前预检（当前 DSH ${res.currentVersion ?? '未知'} → 目标 DSH ${res.targetVersion}）：已启用插件里 ${enabled.length} 个可能被版本门槛挡住`]
        for (const r of enabled) lines.push(describeRow(r))
        if (!enabled.length) lines.push('没有已启用插件会被版本门槛挡住（只查版本门槛；运行时 API 变化不在范围内）。')
        if (disabled.length) {
          lines.push('', `已关闭的插件（${disabled.length} 个，更新后仍保持关闭）：`)
          for (const r of disabled) lines.push(describeRow(r))
        }
        if (enabled.length) lines.push('', '已启用的第三方只看版本门槛就会被挡；预检不改任何东西。更新后可在「版本不一致插件管理」逐条决定启用或关闭，自己维护的 link 插件走版本适配。')
        return { text: lines.join('\n') }
      }

      const state = await readState(dshHome)
      return { text: describe(settings, state, planRun({ settings, state, now: now() }), now()) }
    },
  })
}

export { DEFAULTS }

