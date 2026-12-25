/**
 * Executing an update: review the target tarball first, then let the host install it,
 * then verify — and put the old version back if the new one does not work.
 *
 * Why the review comes first: an installed package executes on the next load, so
 * "check after install" is already too late for the first load. Downloading the tarball
 * and reading it costs one HTTP request and catches the two things that matter most here:
 * a missing entry/patch (the package cannot work) and a new outbound host (it started
 * talking to somebody new).
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { npmVersionMeta } from './upstream.js'
import { resolveEntry } from './check.js'
import { readTarGz } from './tarball.js'
import { reviewCandidate } from './review.js'
import { applyUpdate, rollback } from './host.js'

/** A tarball bigger than this is not a plugin we are going to auto-install.
 * 128 MiB, not 32: engine-bundling plugins (dsh-bash-native ships ~49 MB of bash) are lean
 * and legitimate; the point of the cap is memory, not distrust. */
export const MAX_TARBALL_BYTES = 128 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 20_000

/** Download a tarball with a hard size ceiling; throws with a readable reason. */
export async function fetchTarball(url, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_TARBALL_BYTES } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('没有 fetch 实现')
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error(`tarball 地址不可用：${url ?? '空'}`)
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
  const response = await fetchImpl(url, { signal, redirect: 'follow' })
  if (!response?.ok) throw new Error(`下载失败 HTTP ${response?.status ?? '?'}`)
  const declared = Number(response.headers?.get?.('content-length') ?? 0)
  if (declared > maxBytes) throw new Error(`tarball 声明 ${Math.round(declared / 1048576)} MB，超过上限 ${Math.round(maxBytes / 1048576)} MB`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.byteLength > maxBytes) throw new Error(`tarball ${Math.round(buffer.byteLength / 1048576)} MB，超过上限`)
  return buffer
}

/** Version / entry / patch actually present on disk after an install. */
export function verifyInstalled({ profileDir, name, version }) {
  const dir = path.join(profileDir, 'node_modules', name)
  const manifestPath = path.join(dir, 'package.json')
  if (!existsSync(manifestPath)) return { ok: false, error: '装完包目录不存在' }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, error: `装完 package.json 读不出：${String(error?.message ?? error)}` }
  }
  if (version && manifest.version !== version) {
    return { ok: false, error: `装完版本是 ${manifest.version ?? '?'}，不是要装的 ${version}` }
  }
  // Same entry resolution as the health check (check.js), so a package that passes here
  // cannot be reported as "entry missing" one minute later.
  const entry = resolveEntry(manifest)
  if (!existsSync(path.join(dir, entry))) {
    return { ok: false, error: `装完入口 ${entry} 不存在` }
  }
  const patch = manifest?.dsh?.bundle?.patch
  if (typeof patch === 'string' && !existsSync(path.join(dir, patch))) {
    return { ok: false, error: `装完 bundle patch ${patch} 不存在` }
  }
  return { ok: true, version: manifest.version ?? null }
}

/**
 * Review a target version without installing anything (used by the dry-run path and by
 * the update itself). Never throws: a failure to even fetch becomes `{ ok:false }`.
 */
export async function reviewVersion({ name, version, profileDir, currentHosts = [], currentBytes = null, allowedHosts = [], fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  let meta
  try {
    meta = await npmVersionMeta(name, version, { fetchImpl, timeoutMs })
  } catch (error) {
    return { ok: false, stage: 'meta', error: `查 ${name}@${version} 失败：${String(error?.message ?? error)}` }
  }
  if (!meta.tarball) return { ok: false, stage: 'meta', error: `${name}@${version} 没有 tarball 地址（不是 registry 包？）` }
  let buffer
  try {
    buffer = await fetchTarball(meta.tarball, { fetchImpl, timeoutMs })
  } catch (error) {
    return { ok: false, stage: 'download', error: String(error?.message ?? error) }
  }
  let archive
  try {
    archive = readTarGz(buffer)
  } catch (error) {
    return { ok: false, stage: 'extract', error: `解包失败：${String(error?.message ?? error)}` }
  }
  const review = reviewCandidate({ archive, currentHosts, currentBytes, allowedHosts })
  return { ok: review.ok, stage: 'review', review, tarball: meta.tarball, license: meta.license ?? null, publishedAt: meta.publishedAt ?? null }
}

/**
 * One complete update attempt: review → host install → verify → (on failure) rollback.
 *
 * @param {{pm: object, name: string, version: string, from: string, profileDir: string,
 *          currentHosts?: string[], currentBytes?: number|null, enabled?: boolean,
 *          fetchImpl?: Function, timeoutMs?: number}} input
 * @returns {Promise<{ok: boolean, name: string, from: string, version: string,
 *   stage: string, error: string|null, review?: object, rollback?: object}>}
 */
export async function updateOne({ pm, name, version, from, profileDir, currentHosts = [], currentBytes = null, allowedHosts = [], enabled = true, fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS }) {
  const base = { name, from, version, stage: 'review', error: null }
  const reviewed = await reviewVersion({ name, version, profileDir, currentHosts, currentBytes, allowedHosts, fetchImpl, timeoutMs })
  if (!reviewed.ok) {
    return { ...base, ok: false, stage: reviewed.stage, review: reviewed.review ?? null, error: reviewed.error ?? (reviewed.review?.problems ?? []).join('；') }
  }
  const applied = await applyUpdate(pm, name, version, { requestId: `guard-check-update-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` })
  if (!applied.ok) {
    return { ...base, ok: false, stage: 'install', review: reviewed.review, error: applied.error }
  }
  const verified = verifyInstalled({ profileDir, name, version })
  if (verified.ok) {
    // `restart-required` still means "installed"; it only means the running host has not
    // reloaded it yet, which the report must say instead of pretending it is live.
    return { ...base, ok: true, stage: 'done', review: reviewed.review, verified, application: applied.application ?? null }
  }
  // Without a usable previous version there is nothing to put back; installing "name@null"
  // would be worse than leaving the new version in place and saying so.
  if (typeof from !== 'string' || !/^\d+\.\d+\.\d+/.test(from)) {
    return {
      ...base,
      ok: false,
      stage: 'verify',
      review: reviewed.review,
      error: `${verified.error}；没有可信的旧版本号（${from || '空'}），未自动回滚，需人工处理`,
    }
  }
  const restored = await rollback(pm, name, from, enabled)
  if (restored.ok) {
    // A rollback is only "done" when the old version is really back: `removeBundle` +
    // `installBundle` is two steps, and the package is absent between them.
    const back = verifyInstalled({ profileDir, name, version: from })
    if (back.ok) {
      return { ...base, ok: false, stage: 'verify', review: reviewed.review, error: `${verified.error}；已回滚到 ${from}`, rollback: { ok: true } }
    }
    return {
      ...base,
      ok: false,
      stage: 'verify',
      review: reviewed.review,
      error: `${verified.error}；回滚后旧版仍不可用（${back.error}），**该包可能已从 profile 移除**，需立刻重装 ${name}@${from}`,
      rollback: { ok: false, error: back.error },
    }
  }
  return {
    ...base,
    ok: false,
    stage: 'verify',
    review: reviewed.review,
    error: `${verified.error}；回滚失败（${restored.error}），**该包可能已从 profile 移除**，需立刻重装 ${name}@${from}`,
    rollback: restored,
  }
}
