/**
 * 版本不一致插件管理（2026-12-22 使用者要求）：
 *
 *   「有没有地方管理这种版本不符合的插件？如果版本符合了就自动移除管理，不符合可以选择启用和关闭。」
 *
 * 口径：
 *   - **只管理「版本不符合当前 DSH 运行时」的插件**（`unmetRequirements(manifest, runtime)` 非空）。
 *     作者发了新版 / 升版后已满足要求 → 不再出现在管理列表里（对照 `cleanup.js` 的过期豁免自动撤销）。
 *   - 每一条都能**手动启用或关闭**：启用 = 宿主原生精确版本豁免（`setVersionExemption(..., acceptRisk=true)`，
 *     需要时先授权）+ `setBundleEnabled(name, true)`；关闭 = `setBundleEnabled(name, false)`，
 *     同时撤销该 `包@版本` 的豁免、清掉放行台账（关闭后不再占着豁免）。
 *   - 人工启用会清掉该 `包@版本` 的 `quarantined` 标记（等于「人工解禁」），并记进放行台账，
 *     崩溃后照旧由 crash-guard 隔离。
 *   - 不改任何第三方 manifest；所有写动作只走宿主原生 `pluginManager`。
 *   - 宿主没有 `pluginManager` 时返回明确失败，不假装成功。
 */
import path from 'node:path'
import { readExemptions, writeExemptions } from './exempt.js'
import { readJson, readPluginManifest, unmetRequirements, asarTargets, scanPluginImports } from './compat.js'
import { probeAgainstAsar } from './compat-probe.js'

/** 从 `包@版本` 拆包名和版本（scoped 包名里也有 @，从最后一个 @ 拆）。 */
export function splitKey(key) {
  if (typeof key !== 'string') return null
  const at = key.lastIndexOf('@')
  if (at <= 0 || at === key.length - 1) return null
  return { name: key.slice(0, at), version: key.slice(at + 1) }
}

function outcomeOf(answer) {
  return answer?.result ?? answer ?? {}
}
function errorOf(outcome, fallback) {
  return outcome?.error?.diagnostic ?? outcome?.error?.message ?? outcome?.error?.code ?? fallback
}

/**
 * 读出宿主当前生效的豁免：优先 `pluginManager.listVersionExemptions()`，否则直接读 profile 的
 * `compatibility.json`（与宿主同形：`{ "包@版本": ["运行时版本"] }`，坏文件当空）。
 */
export async function readActiveExemptions({ pm = null, profileDir } = {}) {
  try {
    if (pm && typeof pm.listVersionExemptions === 'function') {
      const listed = await pm.listVersionExemptions()
      if (listed && typeof listed.exemptions === 'object') return listed.exemptions
    }
  } catch {
    // 宿主读不到就退回读文件
  }
  const data = await readJson(path.join(profileDir, 'compatibility.json'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const out = {}
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) out[key] = value.filter((v) => typeof v === 'string')
  }
  return out
}

/**
 * 列出「版本不符合当前 DSH 运行时」的已装插件（管理列表）。纯读，不写任何东西。
 *
 * @param {object} input
 * @param {string} input.profileDir
 * @param {string} input.runtimeVersion
 * @param {Record<string, string[]>} [input.exemptions] 宿主当前生效的豁免
 * @param {object|null} [input.ledger] 放行台账（读 quarantined 标记）
 * @param {Map<string, string>|Record<string, string>} [input.probeVerdicts] 符号级判定结果（可选）
 * @returns {Promise<Array<object>>} 每行 `{ name, version, unmet, key, enabled, exempted, quarantined, probe, canEnable }`
 */
export async function listVersionMismatches({ profileDir, runtimeVersion, exemptions = {}, ledger = null, probeVerdicts = null } = {}) {
  const pkg = await readJson(path.join(profileDir, 'package.json'))
  if (!pkg || !runtimeVersion) return []
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const items = ledger && typeof ledger.items === 'object' && ledger.items ? ledger.items : {}
  const verdicts = probeVerdicts instanceof Map ? probeVerdicts : new Map(Object.entries(probeVerdicts ?? {}))
  const rows = []
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    const manifest = await readPluginManifest(profileDir, name)
    if (!manifest) continue
    const unmet = unmetRequirements(manifest, runtimeVersion)
    if (Object.keys(unmet).length === 0) continue // 版本符合 → 自动不在管理列表里
    const version = typeof manifest.version === 'string' ? manifest.version : null
    const key = version ? `${name}@${version}` : null
    const record = key ? items[key] : null
    const probe = verdicts.get(name) ?? 'unknown'
    rows.push({
      name,
      version,
      key,
      unmet,
      enabled: bundles.includes(name),
      exempted: Boolean(key && Array.isArray(exemptions[key]) && exemptions[key].includes(runtimeVersion)),
      quarantined: record?.quarantined === true,
      probe,
      canEnable: probe !== 'missing-symbols' && probe !== 'missing-packages',
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 按包名给出符号级判定（给管理列表用）：与 `runCompatPhase` 同一套 `scanPluginImports` + `probeAgainstAsar`，
 * 区别是这里做「全部已装插件」（不限于 planCompat 判为 report 的那些——已放行/已豁免的不再是 report 了，
 * 但也应该显示它们的符号判定）。读不到 DSH 安装包时每个都是 `no-install-index`，不编造。
 */
export async function probeVerdictsFor({ profileDir, manifests = {} } = {}) {
  const names = Object.keys(manifests).filter((n) => manifests[n])
  const out = {}
  if (!names.length) return out
  let asarPath = null
  try {
    asarPath = asarTargets()[0]?.asarPath ?? null
  } catch {
    asarPath = null
  }
  let plugins = []
  for (const name of names) {
    const dir = path.join(profileDir, 'node_modules', name)
    let imports = new Map()
    try {
      imports = scanPluginImports(dir).imports
    } catch {
      imports = new Map()
    }
    plugins.push({ name, imports })
  }
  let results = null
  if (asarPath) {
    try {
      results = probeAgainstAsar({ asarPath, plugins })
    } catch {
      results = null
    }
  }
  for (const r of results ?? []) out[r.name] = r.verdict
  for (const name of names) if (!out[name]) out[name] = 'no-install-index'
  return out
}

/**
 * 启用 / 关闭一个版本不符合的插件。只走宿主原生 `pluginManager.setVersionExemption` / `setBundleEnabled`。
 * 不抛：所有失败变成 `{ok:false, error}`。
 *
 * @param {object} input
 * @param {object|null} input.ctx 插件 ctx（取 pluginManager）
 * @param {string} input.dshHome
 * @param {string} input.profileDir
 * @param {string} input.runtimeVersion
 * @param {string} input.name 插件包名
 * @param {boolean} input.enabled true=启用，false=关闭
 * @param {string|null} [input.probe] 符号级判定（记进台账，可选）
 * @param {Date} [input.now]
 * @returns {Promise<{ok: boolean, name: string, enabled?: boolean, key?: string|null, exempted?: boolean, application?: string|null, warnings?: string[], error?: string}>}
 */
export async function setVersionMismatch({ ctx = null, dshHome, profileDir, runtimeVersion, name, enabled, probe = null, now = new Date() } = {}) {
  const pm = typeof ctx?.get === 'function' ? ctx.get('pluginManager') ?? null : null
  if (!pm || typeof pm.setBundleEnabled !== 'function') {
    return { ok: false, name, error: '宿主没有 pluginManager.setBundleEnabled，无法修改启用状态' }
  }
  const manifest = await readPluginManifest(profileDir, name)
  if (!manifest) return { ok: false, name, error: '读不到这个插件的 manifest' }
  const version = typeof manifest.version === 'string' ? manifest.version : null
  const key = version ? `${name}@${version}` : null
  const unmet = unmetRequirements(manifest, runtimeVersion)
  const ledger = await readExemptions(dshHome)
  if (!ledger.items || typeof ledger.items !== 'object') ledger.items = {}
  const warnings = []

  if (enabled) {
    let exemptionOutcome = null
    if (key && Object.keys(unmet).length > 0) {
      const active = await readActiveExemptions({ pm, profileDir })
      if (!(Array.isArray(active[key]) && active[key].includes(runtimeVersion))) {
        if (typeof pm.setVersionExemption !== 'function') {
          return { ok: false, name, error: '宿主没有 pluginManager.setVersionExemption，不能给版本不一致的插件授权豁免' }
        }
        try {
          exemptionOutcome = outcomeOf(await pm.setVersionExemption(key, runtimeVersion, true, true))
        } catch (error) {
          return { ok: false, name, error: String(error?.message ?? error) }
        }
        if (exemptionOutcome?.application === 'failed' || exemptionOutcome?.application === 'cancelled') {
          return { ok: false, name, error: errorOf(exemptionOutcome, '宿主未授权豁免') }
        }
      }
      // 人工启用 = 人工解禁：清掉隔离标记，重新记一笔放行事实（崩溃后照旧可被隔离）
      ledger.items[key] = {
        name,
        version,
        runtime: runtimeVersion,
        grantedAt: now.toISOString(),
        verdict: probe ?? 'manual',
        application: exemptionOutcome?.application ?? 'applied',
        manual: true,
      }
    }
    let outcome
    try {
      outcome = outcomeOf(await pm.setBundleEnabled(name, true))
    } catch (error) {
      if (key) { delete ledger.items[key]; await writeExemptions(dshHome, ledger).catch(() => {}) }
      return { ok: false, name, error: String(error?.message ?? error) }
    }
    if (outcome?.application === 'failed' || outcome?.application === 'cancelled') {
      // 启用没成功：不留下「已放行」的假台账；已授权的豁免也撤回去，避免残留。
      if (key) {
        delete ledger.items[key]
        if (exemptionOutcome && typeof pm.setVersionExemption === 'function') {
          await pm.setVersionExemption(key, runtimeVersion, false, true).catch(() => {})
        }
        await writeExemptions(dshHome, ledger).catch(() => {})
      }
      return { ok: false, name, error: errorOf(outcome, '宿主未启用该插件') }
    }
    if (key && Object.keys(unmet).length > 0) await writeExemptions(dshHome, ledger).catch((error) => warnings.push(`写放行台账失败：${String(error?.message ?? error)}`))
    return { ok: true, name, enabled: true, key, exempted: Object.keys(unmet).length > 0, application: outcome?.application ?? null, restartReason: outcome?.restartReason ?? null, warnings }
  }

  // 关闭：先停用 bundle，成功后再撤销豁免并清台账条目（避免豁免先没、bundle 还在加载的窗口）
  let outcome
  try {
    outcome = outcomeOf(await pm.setBundleEnabled(name, false))
  } catch (error) {
    return { ok: false, name, error: String(error?.message ?? error) }
  }
  if (outcome?.application === 'failed' || outcome?.application === 'cancelled') {
    return { ok: false, name, error: errorOf(outcome, '宿主未停用该插件') }
  }
  let revoked = false
  if (key) {
    const active = await readActiveExemptions({ pm, profileDir })
    if (Array.isArray(active[key]) && active[key].includes(runtimeVersion) && typeof pm.setVersionExemption === 'function') {
      try {
        const revokeOutcome = outcomeOf(await pm.setVersionExemption(key, runtimeVersion, false, true))
        if (revokeOutcome?.application === 'failed' || revokeOutcome?.application === 'cancelled') {
          warnings.push(`bundle 已关闭，但撤销豁免失败：${errorOf(revokeOutcome, '宿主未报告成功')}`)
        } else revoked = true
      } catch (error) {
        warnings.push(`bundle 已关闭，但撤销豁免异常：${String(error?.message ?? error)}`)
      }
    }
    if (ledger.items[key] && !warnings.length) delete ledger.items[key]
    await writeExemptions(dshHome, ledger).catch((error) => warnings.push(`写放行台账失败：${String(error?.message ?? error)}`))
  }
  return { ok: true, name, enabled: false, key, revoked, application: outcome?.application ?? null, restartReason: outcome?.restartReason ?? null, warnings }
}
