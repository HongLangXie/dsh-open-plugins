/**
 * GitHub REST adaptation: the request shape per capability, and the **trimmed**
 * shape each tool hands back.
 *
 * Two rules decide everything here:
 *   1. **Trim hard.** A raw GitHub repo object is 100+ keys and several KB;
 *      pasting it into a session is how a tool call becomes unreadable. Each
 *      view below is the short list someone actually asked for.
 *   2. **Missing means `null`, never `undefined`.** An `undefined` property
 *      makes the host reject the whole tool result as "not lossless JSON"
 *      (plugin spec 6). Every view is built field by field for that reason.
 */
import { GitHubError } from './http.js'
import { BODY_EXCERPT_LIMIT, truncate } from './redact.js'

/** Upper bound for any list this plugin returns. */
export const MAX_LIMIT = 100
export const DEFAULT_LIMIT = 20
export const DEFAULT_RUNS_LIMIT = 10
export const MAX_RUNS_LIMIT = 50

/**
 * Clamp `limit` into `[1, max]`; anything unusable falls back to `fallback`.
 * @param {unknown} value
 * @param {number} [fallback]
 * @param {number} [max]
 */
export function clampLimit(value, fallback = DEFAULT_LIMIT, max = MAX_LIMIT) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 1) return fallback
  return Math.min(max, Math.round(number))
}

/**
 * `owner/name` - and forgiving about what people paste: a full GitHub URL, a
 * trailing slash, a trailing `.git`. Anything else is refused **before** a
 * request exists, with the expected form in the message.
 * @param {unknown} value
 * @returns {{ owner: string, name: string }}
 */
export function parseRepoRef(value) {
  let text = String(value ?? '').trim()
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text)
  if (!match) {
    throw new GitHubError(
      'invalid-argument',
      `github: repo 参数要写成 owner/name（例如 deepseek-ai/deepseek-harness），当前是 "${truncate(text, 80)}"`,
    )
  }
  return { owner: match[1], name: match[2] }
}

const asText = (value) => (typeof value === 'string' && value.trim() !== '' ? value : null)
const asNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const asBool = (value, fallback = false) => (typeof value === 'boolean' ? value : fallback)
const asArray = (value) => (Array.isArray(value) ? value : [])

/** Label names only - a label object carries colour/description noise. */
export function labelsOf(labels) {
  const out = []
  for (const label of asArray(labels)) {
    const name = typeof label === 'string' ? label : asText(label?.name)
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** `rate` from the HTTP layer -> the three numbers a caller can use. */
export function rateView(rate) {
  return {
    limit: rate?.limit ?? null,
    remaining: rate?.remaining ?? null,
    resetAt: Number.isFinite(rate?.resetAtMs) ? new Date(rate.resetAtMs).toISOString() : null,
  }
}

/** The short list shape for `github_repos`. */
export function repoSummary(item) {
  return {
    fullName: asText(item?.full_name),
    owner: asText(item?.owner?.login),
    name: asText(item?.name),
    private: asBool(item?.private),
    archived: asBool(item?.archived),
    description: asText(item?.description) ?? null,
    defaultBranch: asText(item?.default_branch) ?? null,
    language: asText(item?.language) ?? null,
    stars: asNumber(item?.stargazers_count),
    forks: asNumber(item?.forks_count),
    openIssues: asNumber(item?.open_issues_count),
    pushedAt: asText(item?.pushed_at) ?? null,
    updatedAt: asText(item?.updated_at) ?? null,
    htmlUrl: asText(item?.html_url) ?? null,
  }
}

/** Summary + the extra fields only a single-repo read is worth paying for. */
export function repoDetail(item) {
  return {
    ...repoSummary(item),
    visibility: asText(item?.visibility) ?? null,
    topics: asArray(item?.topics).filter((topic) => typeof topic === 'string'),
    sizeKb: asNumber(item?.size),
    watchers: asNumber(item?.subscribers_count),
    forksOpen: asNumber(item?.forks_count),
    hasIssues: typeof item?.has_issues === 'boolean' ? item.has_issues : null,
    createdAt: asText(item?.created_at) ?? null,
    license: asText(item?.license?.spdx_id) ?? asText(item?.license?.name) ?? null,
  }
}

/** One issue row. `body` is truncated here, so a list cannot flood a session. */
export function issueView(item) {
  const body = typeof item?.body === 'string' && item.body.trim() !== '' ? truncate(item.body, BODY_EXCERPT_LIMIT) : null
  return {
    number: asNumber(item?.number),
    title: asText(item?.title),
    state: asText(item?.state),
    isPullRequest: Boolean(item?.pull_request),
    author: asText(item?.user?.login) ?? null,
    labels: labelsOf(item?.labels),
    comments: asNumber(item?.comments),
    createdAt: asText(item?.created_at) ?? null,
    updatedAt: asText(item?.updated_at) ?? null,
    htmlUrl: asText(item?.html_url) ?? null,
    body,
  }
}

/** One pull-request row. */
export function pullView(item) {
  return {
    number: asNumber(item?.number),
    title: asText(item?.title),
    state: asText(item?.state),
    draft: asBool(item?.draft),
    author: asText(item?.user?.login) ?? null,
    head: asText(item?.head?.ref) ?? null,
    base: asText(item?.base?.ref) ?? null,
    mergedAt: asText(item?.merged_at) ?? null,
    createdAt: asText(item?.created_at) ?? null,
    updatedAt: asText(item?.updated_at) ?? null,
    htmlUrl: asText(item?.html_url) ?? null,
  }
}

/** One workflow-run row. */
export function runView(item) {
  return {
    id: asNumber(item?.id),
    name: asText(item?.name),
    title: asText(item?.display_title) ?? null,
    branch: asText(item?.head_branch) ?? null,
    event: asText(item?.event) ?? null,
    status: asText(item?.status) ?? null,
    conclusion: asText(item?.conclusion) ?? null,
    attempt: asNumber(item?.run_attempt),
    createdAt: asText(item?.created_at) ?? null,
    updatedAt: asText(item?.updated_at) ?? null,
    htmlUrl: asText(item?.html_url) ?? null,
  }
}

const enc = (value) => encodeURIComponent(String(value))

/**
 * Bind the API functions to one account's request builder.
 * @param {{ request: (options: object) => Promise<{ data: any, status: number, rate: object }> }} deps
 */
export function createApi({ request }) {
  const repoPath = (owner, name) => `/repos/${enc(owner)}/${enc(name)}`

  return {
    /** `GET /user` - who this token belongs to, plus the quota. */
    async user(timeoutMs) {
      const { data, rate } = await request({ path: '/user', timeoutMs, what: '读取当前账户' })
      return {
        login: asText(data?.login),
        name: asText(data?.name) ?? null,
        htmlUrl: asText(data?.html_url) ?? null,
        publicRepos: asNumber(data?.public_repos),
        privateRepos: asNumber(data?.total_private_repos ?? data?.owned_private_repos),
        followers: asNumber(data?.followers),
        rate: rateView(rate),
      }
    },

    /** `GET /user/repos` or `GET /orgs/{org}/repos`, newest-updated first. */
    async repos({ org, limit, visibility, timeoutMs }) {
      const query = { per_page: limit, sort: 'updated' }
      // `visibility` is a /user/repos filter only; for an org we filter locally
      // rather than pretend the server applied it.
      if (!org && visibility) query.visibility = visibility
      const path = org ? `/orgs/${enc(org)}/repos` : '/user/repos'
      const { data, rate } = await request({
        path, query, timeoutMs, what: org ? `列出组织 ${org} 的仓库` : '列出当前账户的仓库',
      })
      const items = asArray(data).map(repoSummary)
      const visible = org && visibility
        ? items.filter((item) => (visibility === 'private' ? item.private : !item.private))
        : items
      return { org: org ?? null, items: visible, rate: rateView(rate) }
    },

    /** `GET /repos/{owner}/{repo}` */
    async repo({ owner, name, timeoutMs }) {
      const { data, rate } = await request({
        path: repoPath(owner, name), timeoutMs, what: `读取仓库 ${owner}/${name}`,
      })
      return { ...repoDetail(data), rate: rateView(rate) }
    },

    /**
     * `GET /repos/{owner}/{repo}/issues`.
     *
     * GitHub's issues endpoint **includes pull requests** (they are issues with
     * a `pull_request` field). They are dropped here: a caller asking for issues
     * and getting PRs has been misled, and the count difference is reported.
     */
    async issues({ owner, name, state, limit, labels, timeoutMs }) {
      const query = { state, per_page: limit, sort: 'updated', direction: 'desc' }
      if (labels?.length) query.labels = labels.join(',')
      const { data, rate } = await request({
        path: `${repoPath(owner, name)}/issues`, query, timeoutMs, what: `列出 ${owner}/${name} 的 issue`,
      })
      const raw = asArray(data)
      const issues = raw.filter((item) => !item?.pull_request)
      return {
        items: issues.map(issueView),
        fetched: raw.length,
        filteredPullRequests: raw.length - issues.length,
        rate: rateView(rate),
      }
    },

    /** `GET /repos/{owner}/{repo}/pulls` */
    async pulls({ owner, name, state, limit, timeoutMs }) {
      const query = { state, per_page: limit, sort: 'updated', direction: 'desc' }
      const { data, rate } = await request({
        path: `${repoPath(owner, name)}/pulls`, query, timeoutMs, what: `列出 ${owner}/${name} 的 PR`,
      })
      return { items: asArray(data).map(pullView), rate: rateView(rate) }
    },

    /** `GET /repos/{owner}/{repo}/actions/runs` */
    async runs({ owner, name, branch, limit, timeoutMs }) {
      const query = { per_page: limit }
      if (branch) query.branch = branch
      const { data, rate } = await request({
        path: `${repoPath(owner, name)}/actions/runs`, query, timeoutMs, what: `读取 ${owner}/${name} 的 Actions 运行`,
      })
      return { items: asArray(data?.workflow_runs).map(runView), total: asNumber(data?.total_count), rate: rateView(rate) }
    },

    /** `POST /repos/{owner}/{repo}/issues` */
    async createIssue({ owner, name, title, body, labels, timeoutMs }) {
      const payload = { title }
      if (body) payload.body = body
      if (labels?.length) payload.labels = labels
      const { data, rate } = await request({
        method: 'POST', path: `${repoPath(owner, name)}/issues`, body: payload,
        timeoutMs, what: `在 ${owner}/${name} 开 issue`,
      })
      const number = asNumber(data?.number)
      if (number === null) throw new GitHubError('invalid-response', 'github: 创建成功但没拿到 issue number')
      return {
        number,
        title: asText(data?.title) ?? title,
        url: asText(data?.html_url) ?? null,
        state: asText(data?.state) ?? null,
        rate: rateView(rate),
      }
    },

    /** `POST /repos/{owner}/{repo}/issues/{number}/comments` */
    async comment({ owner, name, number, body, timeoutMs }) {
      const { data, rate } = await request({
        method: 'POST', path: `${repoPath(owner, name)}/issues/${enc(number)}/comments`,
        body: { body }, timeoutMs, what: `给 ${owner}/${name}#${number} 加评论`,
      })
      const id = asNumber(data?.id)
      if (id === null) throw new GitHubError('invalid-response', 'github: 评论创建成功但没拿到评论 id')
      return { id, url: asText(data?.html_url) ?? null, createdAt: asText(data?.created_at) ?? null, rate: rateView(rate) }
    },
  }
}
