/**
 * 第三方被版本门槛挡住的插件的「临时放行」（使用者 2026-12-22 定的方向）。
 *
 * 以前：只报告、不改任何声明 → 插件页直接没有这一项，功能全没了。
 * 现在：先做符号级判定（compat-probe.js），证据够的（symbols-ok）走**宿主原生的精确版本豁免**
 * （pluginManager.setVersionExemption(key, runtime, true, true)），只对当前这对 `包@版本 / DSH 版本`
 * 生效；放行记录写进 `<DSH_HOME>/guard-check/exemptions.json`，供 crash-guard 在崩溃后
 * **只关掉刚放行的这几个**，其余插件照常恢复。
 *
 * 硬边界：
 *   1. **不改任何第三方 manifest / 不放宽 engines**（宿主的 compatibility.json 是唯一授权）；
 *   2. 只放行**当前已选中**（在 dsh.profile.bundles 里的）插件——使用者主动关掉的不悄悄打开；
 *   3. 只在符号级判定为 `symbols-ok` 时自动放行；`no-dsh-imports` 判不出、缺导出的开了也失败 → 只报告；
 *   4. 豁免是**风险接受**不是安全证明：静态符号全在不代表运行时不会崩——配 crash-guard 隔离：
 *      上次放行后崩过并已被隔离（ledger 里 `quarantined: true`）的同一 `包@版本` 不再自动放行。
 */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import path from 'node:path'

/** 放行台账（guard-check 写，crash-guard 读并标隔离）。 */
export function exemptionsFile(dshHome) {
  return path.join(dshHome, 'guard-check', 'exemptions.json')
}

/** 读台账；没有 / 坏了返回空台账（绝不抛）。 */
export async function readExemptions(dshHome) {
  try {
    const parsed = JSON.parse(await readFile(exemptionsFile(dshHome), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') return parsed
  } catch {
    // 没有台账就是还没放行过
  }
  return { version: 1, items: {} }
}

/** 原子写台账（同目录 tmp + rename）。Windows 上刚写的临时文件立刻覆盖已有文件偶发 EPERM/EBUSY：有界重试几次。 */
export async function writeExemptions(dshHome, ledger) {
  const file = exemptionsFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmp, file)
      return
    } catch (error) {
      if ((error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') || i >= 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 40 * (i + 1)))
    }
  }
}

/**
 * 规划这一轮哪些第三方可以自动放行（纯函数，好测）。
 *
 * 动作：
 *   - `grant`   ：需要授权精确版本豁免（bundle 已在启用清单里）
 *   - `already` ：豁免已生效且 bundle 已选中（沿用，不重复授权）
 *   - `skip`    ：不动，reason 写明原因
 *
 * @param {object} input
 * @param {Array<{name:string, kind:string, action:string}>} input.rows planCompat 的结果
 * @param {Array<{name:string, verdict:string}>} input.probes 符号级判定
 * @param {string[]} input.bundles profile 当前选中的 bundle 列表（dsh.profile.bundles）
 * @param {Record<string, object|null>} input.manifests 各包 manifest（取 version）
 * @param {Record<string, string[]>} [input.exemptions] 宿主当前已生效的豁免（listVersionExemptions 的 exemptions）
 * @param {{items?: Record<string, object>}} [input.ledger] 放行台账（读 quarantined 标记）
 * @param {string} input.runtimeVersion
 * @returns {Array<{name:string, version:string|null, key:string|null, action:'grant'|'already'|'skip', reason:string}>}
 */
export function planExemptions({
  rows = [],
  probes = [],
  bundles = [],
  manifests = {},
  exemptions = {},
  ledger = null,
  runtimeVersion,
} = {}) {
  const selected = new Set(Array.isArray(bundles) ? bundles : [])
  const probeOf = new Map((Array.isArray(probes) ? probes : []).map((p) => [p.name, p]))
  const items = ledger && typeof ledger.items === 'object' && ledger.items ? ledger.items : {}
  const out = []
  for (const row of rows) {
    if (!row || row.action !== 'report' || row.kind !== 'registry') continue
    const version = manifests?.[row.name]?.version ?? null
    const key = version ? `${row.name}@${version}` : null
    if (!selected.has(row.name)) {
      out.push({ name: row.name, version, key, action: 'skip', reason: '不在启用清单（dsh.profile.bundles）里：不自动打开使用者关掉的插件' })
      continue
    }
    if (!version || !key) {
      out.push({ name: row.name, version, key, action: 'skip', reason: '读不到已装版本号，不能写精确豁免' })
      continue
    }
    const record = items[key]
    if (record && record.quarantined === true) {
      out.push({ name: row.name, version, key, action: 'skip', reason: `上次放行后崩溃，已被 crash-guard 隔离（${record.quarantinedAt ?? '时间未知'}）：不再自动放行，等作者更新或人工解禁` })
      continue
    }
    const probe = probeOf.get(row.name)
    const verdict = probe?.verdict ?? 'no-probe'
    if (verdict === 'missing-symbols' || verdict === 'missing-packages') {
      out.push({ name: row.name, version, key, action: 'skip', reason: '0.3 已缺它用的导出/包：放行也会 import 失败，等作者或 vendor 自建' })
      continue
    }
    if (verdict !== 'symbols-ok') {
      out.push({ name: row.name, version, key, action: 'skip', reason: `静态符号判不出（${verdict}）：不自动放行；可在插件管理页人工接受风险` })
      continue
    }
    if (Array.isArray(exemptions?.[key]) && exemptions[key].includes(runtimeVersion)) {
      out.push({ name: row.name, version, key, action: 'already', reason: '精确版本豁免已生效（沿用，不重复授权）' })
      continue
    }
    out.push({ name: row.name, version, key, action: 'grant', reason: '符号齐全：按宿主原生精确版本豁免临时放行，崩了由 crash-guard 只关它' })
  }
  return out
}

/**
 * 执行放行：只走宿主原生 pluginManager.setVersionExemption
 * （acceptRisk=true 表示使用者已知情同意「临时使用、崩了回滚」的取舍）；每条结果都记账，失败的写进 failed。
 * 台账写入失败也不当成放行成功：沿用宿主已生效的豁免，但把 `writeErrors` 一并报出来。
 *
 * @param {object} input
 * @param {object|null} input.pm 宿主 pluginManager（软依赖）
 * @param {ReturnType<typeof planExemptions>} input.plan
 * @param {string} input.runtimeVersion
 * @param {string} input.dshHome
 * @param {Date} [input.now]
 * @param {{items: Record<string, object>}} [input.ledger] 已读出的台账（不传就现读）
 * @returns {Promise<{granted: object[], failed: object[], already: object[], skipped: object[], writeErrors?: object[]}>}
 */
export async function grantExemptions({ pm, plan = [], runtimeVersion, dshHome, now = new Date(), ledger: given }) {
  const writable = Boolean(dshHome)
  const ledger = given ?? (dshHome ? await readExemptions(dshHome) : { version: 1, items: {} })
  if (!ledger.items || typeof ledger.items !== 'object') ledger.items = {}
  const granted = []
  const failed = []
  const already = []
  const skipped = []
  const writeErrors = []

  const persist = async () => {
    if (!writable) return
    try {
      await writeExemptions(dshHome, ledger)
    } catch (error) {
      writeErrors.push({ error: String(error?.message ?? error) })
    }
  }
  const outcomeOf = (result) => result?.result ?? result ?? {}
  const errorOf = (outcome, fallback) => outcome?.error?.diagnostic ?? outcome?.error?.message ?? outcome?.error?.code ?? fallback
  const failedApp = (outcome) => outcome?.application === 'failed' || outcome?.application === 'cancelled'

  for (const item of plan) {
    if (item.action === 'skip') {
      skipped.push(item)
      continue
    }
    if (item.action === 'already') {
      already.push(item)
      continue
    }
    if (!pm || typeof pm.setVersionExemption !== 'function') {
      failed.push({ ...item, error: '宿主没有 pluginManager.setVersionExemption，未放行' })
      continue
    }
    let outcome
    try {
      const result = await pm.setVersionExemption(item.key, runtimeVersion, true, true)
      outcome = outcomeOf(result)
    } catch (error) {
      failed.push({ ...item, error: String(error?.message ?? error) })
      continue
    }
    if (failedApp(outcome)) {
      failed.push({ ...item, error: errorOf(outcome, '宿主未报告成功') })
      continue
    }
    ledger.items[item.key] = {
      name: item.name,
      version: item.version,
      runtime: runtimeVersion,
      grantedAt: now.toISOString(),
      verdict: 'symbols-ok',
      application: outcome?.application ?? null,
    }
    await persist()
    granted.push({ ...item, application: outcome?.application ?? null })
  }
  return { granted, failed, already, skipped, ...(writeErrors.length ? { writeErrors } : {}) }
}
