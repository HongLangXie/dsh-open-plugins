/**
 * Upstream resolution for third-party plugins: "is there a newer version than the one
 * installed, when was it published, and where does its source live?"
 *
 * Everything here is pure or injected (fetch is a parameter), so the decision layer can be
 * tested without touching the network. Network failures never throw out of `resolveUpstream`:
 * they come back as `error` on the row, and an unknown row is never treated as "up to date".
 *
 * Two upstream shapes are supported:
 *   - npm registry (`https://registry.npmjs.org/<name>`) — dist-tags.latest + time[latest]
 *   - GitHub (`github:owner/repo`, or the `repository` field of an npm package) — default
 *     branch pushed_at + the `version` field of package.json on that branch
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** Where a dependency spec points at. Only npm / github may be auto-updated. */
export const KIND = Object.freeze({
  OWN_LOCAL: 'own-local',
  TARBALL: 'file-tarball',
  GITHUB: 'github',
  NPM: 'npm',
  GIT: 'git',
  URL: 'url',
  UNKNOWN: 'unknown',
})

/** Kinds whose source code can be fetched for a vendor-and-fix session. */
export const FETCHABLE = new Set([KIND.GITHUB, KIND.NPM, KIND.GIT])

/** Per-request budget. A registry that does not answer in 8s is "unknown", not "current". */
export const UPSTREAM_TIMEOUT_MS = 8000

/** A dependency spec that is the user's own code lives on disk; it is never "outdated". */
const LOCAL_DIR = /^(?:link|workspace|portal):/i

/** Pull `version` out of the package.json inside a local tarball is out of scope: the tgz
 * bytes are not parsed here, so a tarball row simply has no upstream. */

export function specKind(spec) {
  const text = String(spec ?? '').trim()
  if (!text) return KIND.UNKNOWN
  if (LOCAL_DIR.test(text)) return KIND.OWN_LOCAL
  if (/^file:/i.test(text)) return /\.(?:tgz|tar\.gz|tar)(?:$|[?#])/i.test(text) ? KIND.TARBALL : KIND.OWN_LOCAL
  if (/^(?:github:|git\+https?:\/\/github\.com\/)/i.test(text)) return KIND.GITHUB
  if (/^git\+/i.test(text)) return KIND.GIT
  if (/^https?:\/\//i.test(text)) return KIND.URL
  return KIND.NPM
}

/** `github:owner/repo#ref` / `git+https://github.com/owner/repo.git` → `{owner, repo, ref}`. */
export function parseGithubSpec(spec) {
  const text = String(spec ?? '').trim()
  const short = /^github:([^/#]+)\/([^/#]+?)(?:\.git)?(?:#(.+))?$/i.exec(text)
  if (short) return { owner: short[1], repo: short[2], ref: short[3] || null }
  const full = /^git\+https?:\/\/github\.com\/([^/]+)\/([^/#]+?)(?:\.git)?(?:#(.+))?$/i.exec(text)
  if (full) return { owner: full[1], repo: full[2], ref: full[3] || null }
  return null
}

/** `https://github.com/owner/repo(.git)` / `git+https://…` → `owner/repo`, else null. */
export function repoFromUrl(url) {
  if (typeof url !== 'string') return null
  const match = /github\.com[/:]([^/\s]+)\/([^/\s#]+?)(?:\.git)?(?:[/#]|$)/i.exec(url)
  if (!match) return null
  return `${match[1]}/${match[2]}`
}

/** Semver with optional prerelease; build metadata is ignored. */
export function parseSemver(text) {
  if (typeof text !== 'string') return null
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(text)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ?? '',
  }
}

/** Numeric compare, then prerelease rules: a prerelease sorts below its release. */
export function compareSemver(a, b) {
  const left = typeof a === 'string' ? parseSemver(a) : a
  const right = typeof b === 'string' ? parseSemver(b) : b
  if (!left || !right) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre < right.pre ? -1 : 1
}

/**
 * `true` when `latest` is strictly newer than `installed`.
 * An unparsable pair falls back to string inequality: we would rather look once too often
 * than silently miss a version the author only tags in a non-semver way.
 */
export function isOutdated(installed, latest) {
  if (!installed || !latest) return false
  const compared = compareSemver(installed, latest)
  if (compared === null) return String(installed).trim() !== String(latest).trim()
  return compared < 0
}

/** Whole days from `from` (ISO string) to `now`; null when the date is unusable. */
export function daysBetween(from, now) {
  const then = Date.parse(String(from ?? ''))
  const current = now instanceof Date ? now.getTime() : Date.parse(String(now ?? ''))
  if (!Number.isFinite(then) || !Number.isFinite(current)) return null
  // A publish time in the future (clock skew, timezone bug) is 0 days old, never negative.
  return Math.max(0, Math.floor((current - then) / 86_400_000))
}

/** Version actually on disk (node_modules/<name>/package.json), not what the spec asks for. */
export function installedVersion(profileDir, name) {
  const manifest = path.join(profileDir, 'node_modules', name, 'package.json')
  if (!existsSync(manifest)) return null
  try {
    return JSON.parse(readFileSync(manifest, 'utf8'))?.version ?? null
  } catch {
    return null
  }
}

/** Node's global fetch, wrapped so a missing implementation is a clear error, not a crash. */
function defaultFetch() {
  return typeof fetch === 'function' ? fetch : null
}

async function getJson(url, { fetchImpl = defaultFetch(), timeoutMs = UPSTREAM_TIMEOUT_MS, headers = {} } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('no fetch implementation')
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'dsh-plugin-guard-check', ...headers },
    signal,
  })
  if (!response?.ok) throw new Error(`HTTP ${response?.status ?? '?'} ${url}`)
  return await response.json()
}

/** npm registry metadata for one package name. */
export async function npmMeta(name, options = {}) {
  const doc = await getJson(`https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, '@')}`, options)
  const latest = doc?.['dist-tags']?.latest ?? null
  const time = doc?.time ?? {}
  const version = latest && doc?.versions?.[latest] ? doc.versions[latest] : null
  return {
    latest,
    publishedAt: (latest && time[latest]) || null,
    repository: version?.repository?.url ?? doc?.repository?.url ?? null,
    homepage: version?.homepage ?? doc?.homepage ?? null,
    license: version?.license ?? doc?.license ?? null,
    deprecated: typeof version?.deprecated === 'string' ? version.deprecated : null,
    // The pre-install review downloads this tarball; it is the only way to see the code
    // before it runs.
    tarball: version?.dist?.tarball ?? null,
  }
}

/**
 * Metadata of one exact version (not necessarily `latest`): the host may cap the newest
 * installable version at one that still supports the running DSH, and the review needs
 * that version's tarball, not the newest one's.
 */
export async function npmVersionMeta(name, version, options = {}) {
  const doc = await getJson(
    `https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, '@')}/${encodeURIComponent(version)}`,
    options,
  )
  return {
    version: doc?.version ?? version,
    publishedAt: null,
    tarball: doc?.dist?.tarball ?? null,
    license: doc?.license ?? null,
    repository: doc?.repository?.url ?? null,
    deprecated: typeof doc?.deprecated === 'string' ? doc.deprecated : null,
  }
}

/** GitHub metadata: default-branch push time plus the version declared in package.json. */export async function githubMeta(repo, options = {}) {
  const { owner, repo: name, ref } = typeof repo === 'string'
    ? (() => {
        const [o, r] = String(repo).split('/')
        return { owner: o, repo: r, ref: options.ref ?? null }
      })()
    : repo
  if (!owner || !name) throw new Error(`bad github repo: ${repo}`)
  const base = `https://api.github.com/repos/${owner}/${name}`
  const headers = options.token ? { authorization: `Bearer ${options.token}` } : {}
  const meta = await getJson(base, { ...options, headers: { ...headers, ...(options.headers ?? {}) } })
  const branch = ref || meta?.default_branch || 'main'
  let version = null
  let versionError = null
  try {
    const file = await getJson(`${base}/contents/package.json?ref=${encodeURIComponent(branch)}`, {
      ...options,
      headers: { ...headers, ...(options.headers ?? {}) },
    })
    const text = Buffer.from(String(file?.content ?? ''), 'base64').toString('utf8')
    version = JSON.parse(text)?.version ?? null
  } catch (error) {
    versionError = String(error?.message ?? error)
  }
  return {
    version,
    versionError,
    branch,
    latestCommitAt: meta?.pushed_at ?? null,
    homepage: meta?.html_url ?? null,
    license: meta?.license?.spdx_id ?? null,
    description: meta?.description ?? null,
    archived: Boolean(meta?.archived),
  }
}

/**
 * Resolve one dependency row against its upstream.
 *
 * @param {{name: string, spec: string, profileDir: string, now: Date,
 *          fetchImpl?: Function, token?: string, timeoutMs?: number}} input
 * @returns {Promise<object>} row with { name, kind, installedVersion, latestVersion,
 *          publishedAt, daysSincePublish, outdated, upstream, license, error }
 */
export async function resolveUpstream({ name, spec, profileDir, now = new Date(), ...options } = {}) {
  const kind = specKind(spec)
  const installed = installedVersion(profileDir, name)
  const base = {
    name,
    spec,
    kind,
    installedVersion: installed,
    latestVersion: null,
    publishedAt: null,
    daysSincePublish: null,
    outdated: false,
    upstream: null,
    license: null,
    repository: null,
    error: null,
  }
  if (kind === KIND.OWN_LOCAL || kind === KIND.TARBALL) {
    return { ...base, error: kind === KIND.TARBALL ? '本地压缩包，没有可查询的上游' : '本地代码，不参与上游比对' }
  }
  try {
    let meta
    if (kind === KIND.GITHUB) {
      const parsed = parseGithubSpec(spec)
      meta = await githubMeta(parsed, { ...options, ref: parsed?.ref })
      meta.latest = meta.version
      meta.publishedAt = meta.latestCommitAt
    } else if (kind === KIND.NPM) {
      meta = await npmMeta(name, options)
      if (!meta.repository && meta.homepage) meta.repository = repoFromUrl(meta.homepage)
    } else {
      return { ...base, error: `暂不支持 ${kind} 来源` }
    }
    return {
      ...base,
      installedVersion: installed,
      latestVersion: meta.latest ?? null,
      publishedAt: meta.publishedAt ?? null,
      daysSincePublish: daysBetween(meta.publishedAt, now),
      outdated: isOutdated(installed, meta.latest),
      upstream: kind === KIND.GITHUB ? `https://github.com/${parseGithubSpec(spec)?.owner}/${parseGithubSpec(spec)?.repo}` : `https://www.npmjs.com/package/${name}`,
      repository: repoFromUrl(meta.repository) ? meta.repository : (meta.homepage ?? null),
      license: meta.license ?? null,
      error: meta.versionError ?? null,
      deprecated: meta.deprecated ?? null,
    }
  } catch (error) {
    return { ...base, error: String(error?.message ?? error) }
  }
}

/** Resolve every third-party dependency in parallel; a failed row stays a row. */
export async function resolveAll({ deps, profileDir, now = new Date(), concurrency = 4, ...options } = {}) {
  const rows = []
  const queue = [...(deps ?? [])]
  async function worker() {
    for (;;) {
      const item = queue.shift()
      if (!item) return
      rows.push(await resolveUpstream({ ...item, profileDir, now, ...options }))
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length || 1)) }, worker))
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return rows
}

/** Counts used by the report header. */
export function summarize(rows) {
  const list = Array.isArray(rows) ? rows : []
  return {
    total: list.length,
    outdated: list.filter((r) => r.outdated).length,
    unknown: list.filter((r) => r.error && !r.outdated).length,
    current: list.filter((r) => !r.outdated && !r.error).length,
  }
}
