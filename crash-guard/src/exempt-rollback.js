/**
 * 被 guard-check 临时放行的第三方插件：**崩溃后只隔离刚放行的那几个**（2026-12-22 起）。
 *
 * 背景：DSH 升版后第三方插件被版本门槛挡住，guard-check 用宿主原生精确版本豁免临时放行，
 * 放行记录写在 `<DSH_HOME>/guard-check/exemptions.json`（每个 `包@版本` 一条）。
 * 如果放行之后崩了，使用者要的是：**只关掉有问题的那几个、再重启恢复其余**，而不是所有插件一起被禁。
 *
 * 判据（纯函数 `planQuarantine`）：
 *   - 只在真有崩溃证据时动手（`crashEvidence`）；正常重启不动；
 *   - 只处理 guard-check 自己放行的记录（`external !== true`）；
 *   - 已经隔离过的（`quarantined === true`）不再重复处理；
 *   - 只看「最近」的放行：放行时间距现在不超过 `windowMs`（默认 6 小时），
 *     缺时间戳时退回「最近 windowMs 内有崩溃日志」；很久以前放行、一直正常的插件不该被后来无关的崩溃连坐。
 *     崩溃日志晚于放行时间（`crashLogMtimes` 有交集）只作为加强理由写进报告，不是门槛。
 *
 * 动作（`quarantine`）：对要隔离的每一条
 *   1. 撤销宿主精确版本豁免（`pluginManager.setVersionExemption(key, runtime, false, true)`）；
 *   2. 停用该 bundle（`pluginManager.setBundleEnabled(name, false)`）；
 *   3. 台账标记 `quarantined: true` + `quarantinedAt`（guard-check 看到后不再自动放行同一 `包@版本`）。
 * 宿主没有 pluginManager（或调用失败）时退回**文件级**：从 `compatibility.json` 摘掉该运行时、
 * 从 `package.json` 的 `dsh.profile.bundles` 摘掉该 bundle——写前各自留一份 `.bak-guard-*` 备份。
 * 永不抛；每条结果写进返回值。
 */
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 放行后多久以内发生的崩溃归因到它（默认 6 小时）。 */
export const QUARANTINE_WINDOW_MS = 6 * 60 * 60 * 1000

/** guard-check 写的放行台账路径（crash-guard 直接读文件，不跨插件 import）。 */
export function exemptionsLedgerPath(home) {
  return path.join(home, 'guard-check', 'exemptions.json')
}

/** 从 `包@版本` 里拆出 bundle 包名（scoped 包名里也有 @，所以从最后一个 @ 拆）。 */
export function bundleNameOf(key, record = {}) {
  if (typeof record.name === 'string' && record.name.trim()) return record.name.trim()
  if (typeof key !== 'string') return null
  const at = key.lastIndexOf('@')
  if (at <= 0) return null
  return key.slice(0, at)
}

/** 读放行台账；没有 / 坏了返回空台账（永不抛）。 */
export async function readExemptionLedger(home) {
  try {
    const parsed = JSON.parse(await readFile(exemptionsLedgerPath(home), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') return parsed
  } catch {
    // 没有台账 = 没有放行记录
  }
  return { version: 1, items: {} }
}

/** 原子写放行台账。Windows 上刚写完的临时文件立刻 rename 覆盖已有文件偶发 EPERM/EBUSY：有界重试几次。 */
export async function writeExemptionLedger(home, ledger) {
  const file = exemptionsLedgerPath(home)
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
 * 纯函数：这一轮崩溃后该隔离哪些放行记录。
 *
 * @param {object} input
 * @param {{items?: Record<string, object>}} input.ledger 放行台账
 * @param {boolean} input.crashEvidence 有没有崩溃证据（recentCrash || crashSinceSnapshot）
 * @param {number[]} [input.crashLogMtimes] 崩溃日志的 mtime（毫秒）；给了就用「日志晚于放行时间」判最近
 * @param {number} [input.now] 当前毫秒时间
 * @param {number} [input.windowMs] 归因窗口
 * @returns {{ key: string, name: string, version: string|null, runtime: string|null, grantedAt: string|null, reason: string }[]}
 */
export function planQuarantine({ ledger = null, crashEvidence = false, crashLogMtimes = [], now = Date.now(), windowMs = QUARANTINE_WINDOW_MS } = {}) {
  if (!crashEvidence) return []
  const items = ledger && typeof ledger.items === 'object' && ledger.items ? ledger.items : {}
  const logs = (Array.isArray(crashLogMtimes) ? crashLogMtimes : []).filter((n) => Number.isFinite(n))
  const out = []
  for (const [key, record] of Object.entries(items)) {
    if (!record || typeof record !== 'object') continue
    if (record.quarantined === true) continue
    if (record.external === true) continue
    const name = bundleNameOf(key, record)
    if (!name) continue
    const grantedMs = Date.parse(record.grantedAt ?? '')
    const hasGranted = Number.isFinite(grantedMs)
    let reason = null
    if (hasGranted) {
      // 只归因「最近」的放行：放行后一直正常、超过窗口很久的插件，不该被后来无关的崩溃连坐。
      if (now - grantedMs >= 0 && now - grantedMs <= windowMs) {
        const crashedAfterGrant = logs.some((mtime) => mtime >= grantedMs)
        reason = crashedAfterGrant
          ? `放行后 ${Math.round((now - grantedMs) / 60000)} 分钟内发生崩溃、崩溃日志晚于放行时间（归因窗口 ${Math.round(windowMs / 60000)} 分钟）`
          : `放行后 ${Math.round((now - grantedMs) / 60000)} 分钟内仍有崩溃证据（归因窗口 ${Math.round(windowMs / 60000)} 分钟）`
      }
    } else if (logs.some((mtime) => now - mtime >= 0 && now - mtime <= windowMs)) {
      reason = '放行记录缺时间戳，但最近有崩溃日志'
    }
    if (!reason) continue
    out.push({
      key,
      name,
      version: record.version ?? null,
      runtime: record.runtime ?? null,
      grantedAt: record.grantedAt ?? null,
      reason,
    })
  }
  return out
}

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function atomicWriteJson(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

async function backupFile(file, stamp) {
  try {
    const bak = `${file}.bak-guard-${stamp}`
    await copyFile(file, bak)
    return bak
  } catch {
    return null
  }
}

/** 文件级撤销豁免：从 `compatibility.json` 去掉该 key 的当前 runtime；没有其它 runtime 就删 key。 */
async function revokeExemptionFile(profileDir, key, runtime, stamp) {
  const file = path.join(profileDir, 'compatibility.json')
  const data = await readJsonOrNull(file)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { changed: false, error: null }
  const versions = Array.isArray(data[key]) ? data[key] : []
  if (!runtime || !versions.includes(runtime)) return { changed: false, error: null }
  try {
    await backupFile(file, stamp)
    const left = versions.filter((v) => v !== runtime)
    if (left.length) data[key] = left
    else delete data[key]
    await atomicWriteJson(file, data)
    return { changed: true, error: null }
  } catch (error) {
    return { changed: false, error: String(error?.message ?? error) }
  }
}

/** 文件级停用 bundle：从 `package.json` 的 `dsh.profile.bundles` 去掉该包名（写前备份）。 */
async function disableBundleFile(profileDir, name, stamp) {
  const file = path.join(profileDir, 'package.json')
  const pkg = await readJsonOrNull(file)
  if (!pkg) return { changed: false, error: '读不到 profile 的 package.json' }
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  if (!bundles.includes(name)) return { changed: false, error: null }
  try {
    await backupFile(file, stamp)
    const next = {
      ...pkg,
      dsh: { ...(pkg.dsh ?? {}), profile: { ...(pkg.dsh?.profile ?? {}), bundles: bundles.filter((item) => item !== name) } },
    }
    await atomicWriteJson(file, next)
    return { changed: true, error: null }
  } catch (error) {
    return { changed: false, error: String(error?.message ?? error) }
  }
}

/**
 * 执行隔离：撤销豁免 + 停用 bundle + 台账标 quarantined。**永不抛**。
 *
 * @param {object} input
 * @param {string} input.home `$DSH_HOME`
 * @param {string} input.profile profile 名（文件级兜底用）
 * @param {object|null} [input.pm] 宿主 pluginManager（软依赖）
 * @param {ReturnType<typeof planQuarantine>} input.plan
 * @param {Date} [input.now]
 * @returns {Promise<{quarantined: object[], actions: string[], errors: string[], ledger: object|null}>}
 */
export async function quarantineExemptions({ home, profile = 'desktop', pm = null, plan = [], now = new Date() } = {}) {
  const result = { quarantined: [], actions: [], errors: [], ledger: null }
  if (!Array.isArray(plan) || plan.length === 0) return result
  const ledger = await readExemptionLedger(home)
  result.ledger = ledger
  const profileDir = path.join(home, 'profiles', profile)
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  for (const item of plan) {
    const notes = []
    let ok = true

    // 1) 撤销精确版本豁免
    if (item.runtime) {
      if (pm && typeof pm.setVersionExemption === 'function') {
        try {
          const answer = await pm.setVersionExemption(item.key, item.runtime, false, true)
          const outcome = answer?.result ?? answer ?? {}
          if (outcome?.application === 'failed' || outcome?.application === 'cancelled') {
            ok = false
            result.errors.push(`撤销豁免 ${item.key} 失败：${outcome?.error?.message ?? outcome?.error?.code ?? outcome?.application}`)
          } else notes.push('已撤销精确版本豁免')
        } catch (error) {
          ok = false
          result.errors.push(`撤销豁免 ${item.key} 异常：${String(error?.message ?? error)}`)
        }
      } else {
        const fileResult = await revokeExemptionFile(profileDir, item.key, item.runtime, stamp)
        if (fileResult.changed) notes.push('已从 compatibility.json 摘掉该运行时')
        else if (fileResult.error) { ok = false; result.errors.push(`撤销豁免 ${item.key} 失败：${fileResult.error}`) }
      }
    }

    // 2) 停用该 bundle（只关这一个，不动别的插件）
    if (pm && typeof pm.setBundleEnabled === 'function') {
      try {
        const answer = await pm.setBundleEnabled(item.name, false)
        const outcome = answer?.result ?? answer ?? {}
        if (outcome?.application === 'failed' || outcome?.application === 'cancelled') {
          ok = false
          result.errors.push(`停用 ${item.name} 失败：${outcome?.error?.message ?? outcome?.error?.code ?? outcome?.application}`)
        } else notes.push(`已停用 bundle ${item.name}`)
      } catch (error) {
        ok = false
        result.errors.push(`停用 ${item.name} 异常：${String(error?.message ?? error)}`)
      }
    } else {
      const fileResult = await disableBundleFile(profileDir, item.name, stamp)
      if (fileResult.changed) notes.push(`已从 dsh.profile.bundles 摘掉 ${item.name}`)
      else if (fileResult.error) { ok = false; result.errors.push(`停用 ${item.name} 失败：${fileResult.error}`) }
    }

    // 3) 台账标记（无论宿主调用是否全成功都标，避免下一轮重复/再自动放行；error 留痕）
    const previous = ledger.items[item.key] && typeof ledger.items[item.key] === 'object' ? ledger.items[item.key] : {}
    ledger.items[item.key] = {
      ...previous,
      name: item.name,
      version: item.version ?? previous.version ?? null,
      runtime: item.runtime ?? previous.runtime ?? null,
      quarantined: true,
      quarantinedAt: now.toISOString(),
      quarantineReason: item.reason,
      ...(ok ? {} : { quarantineError: result.errors.slice(-2).join('；') }),
    }
    result.quarantined.push({ ...item, actions: notes })
    result.actions.push(`隔离 ${item.key}：${notes.join('，') || item.reason}${ok ? '' : '（有失败，见错误）'}`)
  }
  try {
    await writeExemptionLedger(home, ledger)
  } catch (error) {
    result.errors.push(`写放行台账失败：${String(error?.message ?? error)}`)
  }
  return result
}

/** 读崩溃日志的 mtime（毫秒），供 planQuarantine 判「放行后崩过」。只读该目录，永不抛。 */
export async function crashLogMtimes(env = process.env) {
  const appData = env.APPDATA
  if (!appData) return []
  const dir = path.join(appData, '@deepseek-ai', 'dsh-desktop', 'logs')
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !/^crash-.*\.log$/i.test(entry.name)) continue
    try {
      out.push((await stat(path.join(dir, entry.name))).mtimeMs)
    } catch {
      // 读不到就跳过
    }
  }
  return out
}
