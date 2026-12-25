/**
 * 版本符合后自动移除管理：撤销不再需要的精确版本豁免（并清掉放行台账里的旧条目）。
 *
 * 为什么需要：精确版本豁免只对 `包@版本 / DSH 运行时` 这一对生效；作者发了新版本、或
 * DSH 升版后这个版本自己就声明兼容了，旧豁免就过期了。继续留着会在 compatibility.json /
 * 台账里堆积陈旧记录，也会让「版本不一致插件管理」与现实对不上。
 *
 * 本文件不做「谁过期」的判断（那是 compat.js 用 unmetRequirements 算的）；这里只做撤销：
 *   1. 优先走宿主原生 pluginManager.setVersionExemption(key, runtime, false, true)；
 *      宿主不可用时退到文件级：从 profile 的 compatibility.json 删掉这个 key（写前留
 *      `compatibility.json.bak-guard-*` 备份），深处的 runtime 列表不逐个拆；
 *   2. 只有撤销成功（或宿主/文件里本来就没有）才删台账条目，避免「台账没了、豁免还在」。
 * 永不抛：每条结果进 revoked / errors。
 */
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

function stamp(now) {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

/** Windows 上刚写完的临时文件立刻 rename 覆盖已有文件，偶发 EPERM/EBUSY（杀软/索引器短暂占着目标）。
 *  只重试这三种、几次、短等；其余错误照抛。与其它模块的「有界重试」约定一致。 */
async function renameWithRetry(from, to, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY' && error?.code !== 'EACCES') throw error
      if (i === attempts - 1) throw error
      await new Promise((resolve) => setTimeout(resolve, 40 * (i + 1)))
    }
  }
}

/** 从 `包@版本` 拆出包名与版本（scoped 包名里也有 @，所以从最后一个 @ 拆）。 */
export function splitExemptionKey(key) {
  if (typeof key !== 'string') return null
  const at = key.lastIndexOf('@')
  if (at <= 0 || at === key.length - 1) return null
  return { name: key.slice(0, at), version: key.slice(at + 1) }
}

/**
 * 判断哪些豁免键已经过期（纯函数）：插件已卸载 / 装了别的版本 / 当前版本已经不需要豁免。
 *
 * @param {object} input
 * @param {Record<string, object|null>} input.manifests 当前各包 manifest（name -> manifest|null）
 * @param {Record<string, string[]>} input.exemptions 宿主当前生效的豁免（key -> runtime[]）
 * @param {{items?: Record<string, object>}} [input.ledger] 放行台账
 * @param {string} input.runtimeVersion 当前运行时版本
 * @param {(manifest: object, runtimeVersion: string) => Record<string, string>} input.unmetOf 宿主同口径的 unmet 判据
 * @returns {Array<{key: string, name: string, version: string, reason: string}>}
 */
export function findStaleExemptionKeys({ manifests = {}, exemptions = {}, ledger = null, runtimeVersion, unmetOf } = {}) {
  const keys = new Set([...Object.keys(exemptions ?? {}), ...Object.keys(ledger?.items ?? {})])
  const stale = []
  for (const key of keys) {
    const parts = splitExemptionKey(key)
    if (!parts) continue
    const manifest = manifests[parts.name] ?? null
    if (!manifest) {
      stale.push({ ...parts, key, reason: '插件已不在 profile 的依赖里（已卸载）' })
      continue
    }
    if (typeof manifest.version === 'string' && manifest.version !== parts.version) {
      stale.push({ ...parts, key, reason: `已装版本变成 ${manifest.version}（豁免是给旧版本 ${parts.version} 的）` })
      continue
    }
    const unmet = typeof unmetOf === 'function' ? unmetOf(manifest, runtimeVersion) : {}
    if (Object.keys(unmet).length === 0) {
      stale.push({ ...parts, key, reason: `当前版本已满足 DSH ${runtimeVersion} 的版本要求` })
    }
  }
  return stale
}

/**
 * 一轮里的过期豁免清理入口（给 compat.js 调用，免得它自己再堆编排代码）：
 * 先按 unmetOf 找出过期键 → 走 revokeStaleExemptions → 若宿主能刷新豁免表就刷新 `exemptions`（就地改）。
 * 永不抛：问题只进 errors。
 */
export async function cleanupExpiredExemptions({ pm = null, dshHome, profileDir, manifests = {}, exemptions = {}, ledger = null, runtimeVersion, unmetOf, now = new Date() } = {}) {
  const result = { revoked: [], errors: [] }
  try {
    const stale = findStaleExemptionKeys({ manifests, exemptions, ledger, runtimeVersion, unmetOf })
    if (!stale.length) return result
    const done = await revokeStaleExemptions({ pm, dshHome, profileDir, exemptions, stale, ledger, now })
    result.revoked = done.revoked
    result.errors = done.errors
    if (done.errors.length === 0 && pm && typeof pm.listVersionExemptions === 'function') {
      try {
        const refreshed = await pm.listVersionExemptions()
        if (refreshed && typeof refreshed.exemptions === 'object') {
          // 先拷一份：调用方可能传的就是宿主那个对象本身（测试里的 fake 就是这样），先删再抄会把自己清空。
          const next = { ...refreshed.exemptions }
          for (const k of Object.keys(exemptions)) delete exemptions[k]
          Object.assign(exemptions, next)
        }
      } catch {
        // 读不到刷新后的豁免清单就按未撤销的旧表做本轮判断，下一轮再清
      }
    }
  } catch (error) {
    result.errors = [...result.errors, String(error?.message ?? error)]
  }
  return result
}

async function readJson(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * 撤销过期豁免并清台账条目。**永不抛**。
 *
 * @param {object} input
 * @param {object|null} [input.pm] pluginManager（软依赖）
 * @param {string} input.dshHome
 * @param {string} input.profileDir
 * @param {Record<string, string[]>} [input.exemptions] 宿主当前生效的豁免
 * @param {Array<{key: string, name?: string, version?: string, reason?: string}>} input.stale 需要撤销的键
 * @param {{items: Record<string, object>}} [input.ledger] 放行台账（就地修改并写回）
 * @param {Date} [input.now]
 * @returns {Promise<{revoked: object[], errors: string[]}>}
 */
export async function revokeStaleExemptions({ pm = null, dshHome, profileDir, exemptions = {}, stale = [], ledger = null, now = new Date() } = {}) {
  const revoked = []
  const errors = []
  if (!Array.isArray(stale) || stale.length === 0) return { revoked, errors }
  const items = ledger && typeof ledger.items === 'object' && ledger.items ? ledger.items : null
  let ledgerChanged = false
  for (const entry of stale) {
    const key = typeof entry === 'string' ? entry : entry?.key
    if (typeof key !== 'string' || !key) continue
    const clear = []
    const runtimes = Array.isArray(exemptions?.[key]) ? exemptions[key] : []
    const ledgerRuntime = items?.[key]?.runtime
    const targets = [...new Set([...runtimes, ...(typeof ledgerRuntime === 'string' && ledgerRuntime ? [ledgerRuntime] : [])])]
    if (pm && typeof pm.setVersionExemption === 'function') {
      for (const rt of targets) {
        try {
          const answer = await pm.setVersionExemption(key, rt, false, true)
          const outcome = answer?.result ?? answer ?? {}
          if (outcome?.application === 'failed' || outcome?.application === 'cancelled') {
            errors.push(`撤销豁免 ${key} / ${rt} 失败：${outcome?.error?.message ?? outcome?.error?.code ?? outcome?.application}`)
          } else {
            clear.push(rt)
          }
        } catch (error) {
          errors.push(`撤销豁免 ${key} / ${rt} 异常：${String(error?.message ?? error)}`)
        }
      }
    } else {
      try {
        const file = path.join(profileDir, 'compatibility.json')
        const data = await readJson(file)
        if (data && Object.prototype.hasOwnProperty.call(data, key)) {
          await copyFile(file, `${file}.bak-guard-${stamp(now)}`).catch(() => {})
          delete data[key]
          const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
          await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
          await renameWithRetry(tmp, file)
          clear.push('file')
        }
      } catch (error) {
        errors.push(`撤销豁免 ${key}（文件级）失败：${String(error?.message ?? error)}`)
      }
    }
    // 宿主豁免列表、台账都有记录却一个都没撤掉 → 不算成功，台账留着免得丢失放行事实。
    const nothingToUndo = targets.length === 0
    if (clear.length || nothingToUndo) {
      if (items && Object.prototype.hasOwnProperty.call(items, key)) {
        delete items[key]
        ledgerChanged = true
      }
      revoked.push({ key, name: entry?.name ?? null, version: entry?.version ?? null, reason: entry?.reason ?? null, runtimes: clear })
    }
  }
  if (ledgerChanged && dshHome && ledger && items) {
    try {
      const file = path.join(dshHome, 'guard-check', 'exemptions.json')
      const { mkdir } = await import('node:fs/promises')
      await mkdir(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      await writeFile(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
      await renameWithRetry(tmp, file)
    } catch (error) {
      errors.push(`写放行台账失败：${String(error?.message ?? error)}`)
    }
  }
  return { revoked, errors }
}
