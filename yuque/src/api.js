/**
 * The Yuque API v2 surface this plugin uses, plus the small amount of policy
 * that belongs to it:
 *
 *   - **one request at a time, with a gap** - Yuque does not publish an exact
 *     rate-limit threshold, so every call goes through a serial queue that
 *     keeps `requestIntervalMs` (>=300ms) between requests. "We do not know the
 *     limit" is answered with "never be bursty", not with a retry storm.
 *   - **null, never undefined** for a field Yuque did not send: the host rejects
 *     a tool result that is not lossless JSON, and a dropped key round-trips to
 *     a different object (plugin spec 6).
 *   - **search degradation is explicit** - when the server-side search endpoint
 *     is absent (404) or forbidden (403) the caller is told `mode: 'local'`
 *     instead of being quietly handed a worse answer.
 *
 * Endpoints (official OpenAPI v2):
 *   GET    /user
 *   GET    /users/:login/repos?offset=&limit=
 *   GET    /repos/:namespace/docs?offset=&limit=
 *   GET    /repos/:namespace/docs/:id_or_slug
 *   POST   /repos/:namespace/docs              { title, slug?, public?, body, format: 'markdown' }
 *   PUT    /repos/:namespace/docs/:id          { title?, slug?, body? }
 *   DELETE /repos/:namespace/docs/:id
 *   GET    /search?q=&type=doc                 (not available on every plan)
 */
import { YuqueError, encodeNamespace, encodeSegment, yuqueRequest } from './http.js'
import { DEFAULT_REQUEST_INTERVAL_MS } from './settings.js'

/** Largest page Yuque serves for a list endpoint. */
export const MAX_PAGE_SIZE = 100

/** How many knowledge bases a local fallback scan will open at most. */
export const MAX_LOCAL_REPOS = 5

/** How many documents a local fallback scan will open (body read) at most. */
export const MAX_LOCAL_BODY_DOCS = 10

/** How much of a body the local fallback inspects, per the documented rule. */
export const LOCAL_BODY_CHARS = 2_000

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * Serial scheduler: nothing overlaps, and consecutive requests are separated by
 * at least `intervalMs`. Exported because "did we stay serial" is worth a test.
 *
 * @param {number} intervalMs
 * @returns {<T>(task: () => Promise<T>) => Promise<T>}
 */
export function createSerialScheduler(intervalMs = DEFAULT_REQUEST_INTERVAL_MS) {
  const gap = Number.isFinite(intervalMs) ? Math.max(0, Math.round(intervalMs)) : 0
  let tail = Promise.resolve()
  let lastAt = 0
  return function schedule(task) {
    const run = tail.then(async () => {
      if (lastAt && gap > 0) {
        const wait = gap - (Date.now() - lastAt)
        if (wait > 0) await sleep(wait)
      }
      try {
        return await task()
      } finally {
        lastAt = Date.now()
      }
    })
    // The queue must not inherit a rejection, or one failure stops everything.
    tail = run.then(() => {}, () => {})
    return run
  }
}

// ------------------------------------------------------------------ mapping

const str = (value) => (typeof value === 'string' ? value : value === null || value === undefined ? null : String(value))

function num(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * `public` arrives as `true/false` on some endpoints and `1/0` on others; the
 * tool surface promises a boolean (or null when the field is absent).
 */
function bool(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'true' || text === '1') return true
    if (text === 'false' || text === '0') return false
  }
  return null
}

/** A list payload may be `{data: [...]}` or a bare array. */
function listOf(parsed) {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.data)) return parsed.data
  return null
}

/** A single-object payload is `{data: {...}}`. */
function dataOf(parsed) {
  if (parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object') return parsed.data
  return parsed && typeof parsed === 'object' ? parsed : null
}

/** @param {any} raw one node of `GET /users/:login/repos` */
export function mapRepo(raw) {
  const node = raw && typeof raw === 'object' ? raw : {}
  return {
    id: num(node.id),
    name: str(node.name) ?? '',
    namespace: str(node.namespace) ?? '',
    description: str(node.description) ?? '',
    docCount: num(node.docs_count ?? node.items_count),
    public: bool(node.public),
    updatedAt: str(node.updated_at ?? node.updatedAt),
  }
}

/** @param {any} raw one node of `GET /repos/:namespace/docs` */
export function mapDocSummary(raw) {
  const node = raw && typeof raw === 'object' ? raw : {}
  return {
    id: num(node.id),
    slug: str(node.slug) ?? '',
    title: str(node.title) ?? '',
    updatedAt: str(node.updated_at ?? node.updatedAt),
    public: bool(node.public),
    wordCount: num(node.word_count ?? node.wordCount),
  }
}

/** @param {any} raw one node of `GET /repos/:namespace/docs/:id` */
export function mapDocFull(raw) {
  const node = raw && typeof raw === 'object' ? raw : {}
  return {
    id: num(node.id),
    slug: str(node.slug) ?? '',
    title: str(node.title) ?? '',
    body: str(node.body) ?? '',
    updatedAt: str(node.updated_at ?? node.updatedAt),
    wordCount: num(node.word_count ?? node.wordCount),
  }
}

/**
 * Cut a body to `maxChars`. Truncation is announced, never silent: a caller that
 * gets a short body must be able to tell it apart from a short document.
 * @param {unknown} body
 * @param {number} maxChars
 */
export function truncateBody(body, maxChars) {
  const text = typeof body === 'string' ? body : String(body ?? '')
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.round(maxChars) : 20_000
  if (text.length <= limit) return { body: text, truncated: false, totalChars: text.length }
  return { body: text.slice(0, limit), truncated: true, totalChars: text.length }
}

/**
 * A window of text around the first case-insensitive hit, so a search result is
 * obviously *why* it matched.
 * @param {unknown} haystack
 * @param {string} needle
 * @param {number} [width] characters on each side
 */
export function snippetAround(haystack, needle, width = 60) {
  const text = typeof haystack === 'string' ? haystack : String(haystack ?? '')
  const query = typeof needle === 'string' ? needle : ''
  if (!text) return ''
  if (!query) return text.slice(0, width * 2)
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return text.slice(0, width * 2)
  const start = Math.max(0, at - width)
  const end = Math.min(text.length, at + query.length + width)
  const head = start > 0 ? '…' : ''
  const tail = end < text.length ? '…' : ''
  return `${head}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${tail}`
}

/**
 * Best-effort namespace from a Yuque document URL
 * (`https://www.yuque.com/login/repo/slug`). The search endpoint is not part of
 * the officially documented surface, so its payload is read defensively.
 * @param {unknown} url
 */
export function namespaceFromUrl(url) {
  const text = typeof url === 'string' ? url : ''
  if (!text) return ''
  try {
    const parts = new URL(text).pathname.split('/').filter(Boolean)
    return parts.length >= 2 ? `${decodeURIComponent(parts[0])}/${decodeURIComponent(parts[1])}` : ''
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------- api

/**
 * Build the API facade for one credential + one settings snapshot.
 *
 * @param {object} options
 * @param {string} options.token personal access token (never returned by anything here)
 * @param {number} [options.timeoutMs]
 * @param {number} [options.requestIntervalMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.apiBase]
 */
export function createApi(options = {}) {
  const token = typeof options.token === 'string' ? options.token : ''
  const timeoutMs = options.timeoutMs
  const fetchImpl = options.fetchImpl
  const apiBase = options.apiBase
  const schedule = createSerialScheduler(options.requestIntervalMs ?? DEFAULT_REQUEST_INTERVAL_MS)

  /** One request, serialised and spaced. */
  function request({ method = 'GET', path, body, what, timeout }) {
    return schedule(() => yuqueRequest({
      apiBase, token, method, path, body, timeoutMs: timeout ?? timeoutMs, fetchImpl, what,
    }))
  }

  function requireNamespace(namespace, what) {
    const encoded = encodeNamespace(namespace)
    if (!encoded) {
      throw new YuqueError(
        'invalid-response',
        `yuque: ${what}需要 namespace（形如 login/repo-name，例如 example/mynotes）`,
      )
    }
    return encoded
  }

  /** `GET /user`, memoised so one tool call never asks twice. */
  let mePromise = null
  function whoami() {
    if (!mePromise) {
      mePromise = request({ path: '/user', what: '读取当前用户（GET /user）' })
        .then((parsed) => {
          const node = dataOf(parsed) ?? {}
          return {
            id: num(node.id),
            login: str(node.login) ?? '',
            name: str(node.name) ?? '',
            avatarUrl: str(node.avatar_url ?? node.avatarUrl),
          }
        })
        .catch((error) => {
          // Do not cache a failure: the next call deserves a fresh attempt.
          mePromise = null
          throw error
        })
    }
    return mePromise
  }

  /** `GET /users/:login/repos` - one page. */
  async function listRepos({ login, offset = 0, limit = 20 } = {}) {
    const user = login || (await whoami()).login
    if (!user) throw new YuqueError('invalid-response', 'yuque: 读知识库列表需要 login，但 /user 没有返回 login')
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.round(Number(limit) || 20)))
    const parsed = await request({
      path: `/users/${encodeSegment(user)}/repos?offset=${Math.max(0, Math.round(Number(offset) || 0))}&limit=${pageSize}`,
      what: `读知识库列表（${user}）`,
    })
    const list = listOf(parsed)
    if (list === null) {
      throw new YuqueError('invalid-response', 'yuque: 知识库列表的返回形状不是预期（既不是数组也没有 data 数组）')
    }
    return list.map(mapRepo).filter((repo) => repo.namespace)
  }

  /** `GET /repos/:namespace/docs` - one page. */
  async function listDocs({ namespace, offset = 0, limit = 30 } = {}) {
    const ns = requireNamespace(namespace, '列文档')
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.round(Number(limit) || 30)))
    const parsed = await request({
      path: `/repos/${ns}/docs?offset=${Math.max(0, Math.round(Number(offset) || 0))}&limit=${pageSize}`,
      what: `读文档列表（${namespace}）`,
    })
    const list = listOf(parsed)
    if (list === null) {
      throw new YuqueError('invalid-response', `yuque: 文档列表的返回形状不是预期（namespace=${namespace}）`)
    }
    return list.map(mapDocSummary)
  }

  /** `GET /repos/:namespace/docs/:idOrSlug` - full document, markdown body. */
  async function getDoc({ namespace, idOrSlug } = {}) {
    const ns = requireNamespace(namespace, '读文档')
    const key = str(idOrSlug) ?? ''
    if (!key) throw new YuqueError('invalid-response', 'yuque: 读文档需要 slug 或 id')
    const parsed = await request({
      path: `/repos/${ns}/docs/${encodeSegment(key)}`,
      what: `读文档（${namespace}/${key}）`,
    })
    const node = dataOf(parsed)
    if (!node) throw new YuqueError('invalid-response', `yuque: 文档详情返回为空（${namespace}/${key}）`)
    return mapDocFull(node)
  }

  /** `POST /repos/:namespace/docs` - create, always markdown. */
  async function createDoc({ namespace, title, body = '', slug, isPublic, timeout } = {}) {
    const ns = requireNamespace(namespace, '新建文档')
    const payload = { title: String(title ?? ''), body: String(body ?? ''), format: 'markdown' }
    const cleanSlug = str(slug)?.trim()
    if (cleanSlug) payload.slug = cleanSlug
    if (typeof isPublic === 'boolean') payload.public = isPublic
    const parsed = await request({
      method: 'POST', path: `/repos/${ns}/docs`, body: payload, timeout,
      what: `新建文档（${namespace}）`,
    })
    const node = dataOf(parsed)
    if (!node) throw new YuqueError('invalid-response', 'yuque: 新建返回为空，无法确认文档 id')
    return mapDocFull(node)
  }

  /** `PUT /repos/:namespace/docs/:id` - update the fields that were given. */
  async function updateDoc({ namespace, id, title, body, slug, timeout } = {}) {
    const ns = requireNamespace(namespace, '更新文档')
    const key = str(id) ?? ''
    if (!key) throw new YuqueError('invalid-response', 'yuque: 更新文档需要 id（数字 id，slug 也可以）')
    const payload = {}
    if (typeof title === 'string') payload.title = title
    if (typeof body === 'string') payload.body = body
    if (typeof slug === 'string' && slug.trim()) payload.slug = slug.trim()
    if (!Object.keys(payload).length) {
      throw new YuqueError('invalid-response', 'yuque: 更新文档至少要给 title / body / slug 之一')
    }
    const parsed = await request({
      method: 'PUT', path: `/repos/${ns}/docs/${encodeSegment(key)}`, body: payload, timeout,
      what: `更新文档（${namespace}/${key}）`,
    })
    const node = dataOf(parsed)
    return node ? mapDocFull(node) : null
  }

  /** `DELETE /repos/:namespace/docs/:id` */
  async function deleteDoc({ namespace, id, timeout } = {}) {
    const ns = requireNamespace(namespace, '删除文档')
    const key = str(id) ?? ''
    if (!key) throw new YuqueError('invalid-response', 'yuque: 删除文档需要 id')
    await request({
      method: 'DELETE', path: `/repos/${ns}/docs/${encodeSegment(key)}`, timeout,
      what: `删除文档（${namespace}/${key}）`,
    })
    return { ok: true, id: key }
  }

  /**
   * `GET /search?q=&type=doc` - **unofficial**: it exists on some accounts and
   * not others. A parseable list is a `server` answer (possibly empty); an
   * error or an unusable shape is reported to the caller as "unavailable" so it
   * can decide to degrade. Nothing is swallowed silently here.
   *
   * @returns {Promise<{available: boolean, items: any[], reason: string|null}>}
   */
  async function searchServer({ q, limit = 20 } = {}) {
    const query = String(q ?? '').trim()
    if (!query) throw new YuqueError('invalid-response', 'yuque: 搜索需要 q')
    let parsed
    try {
      parsed = await request({
        path: `/search?q=${encodeURIComponent(query)}&type=doc`,
        what: `服务端搜索（q=${query}）`,
      })
    } catch (error) {
      const code = error instanceof YuqueError ? error.code : 'unknown'
      // 404 = endpoint absent on this plan; 403 = this token may not use it.
      // 401 / 429 / 5xx / network are real failures and must stay failures.
      if (code === 'http-404' || code === 'http-403') {
        return { available: false, items: [], reason: `${code}：${error.message}` }
      }
      throw error
    }

    const nodes = Array.isArray(parsed) ? parsed
      : Array.isArray(parsed?.data) ? parsed.data
        : Array.isArray(parsed?.data?.items) ? parsed.data.items
          : null
    if (nodes === null) {
      return { available: false, items: [], reason: '返回形状不是文档列表（可能不是文档级搜索）' }
    }

    const items = []
    for (const raw of nodes) {
      const node = raw && typeof raw === 'object' ? raw : {}
      const namespace = str(node.namespace ?? node.book?.namespace) ?? namespaceFromUrl(node.url)
      const slug = str(node.slug ?? node.doc?.slug) ?? ''
      const title = str(node.title ?? node.doc?.title) ?? ''
      const id = num(node.id ?? node.doc?.id)
      const highlight = str(node.highlight ?? node.description ?? node.summary) ?? ''
      if (!namespace && !slug && !title) continue
      items.push({
        namespace: namespace || '',
        id,
        slug,
        title,
        snippet: snippetAround(highlight || title, query),
      })
      if (items.length >= Math.min(50, Math.max(1, Math.round(Number(limit) || 20)))) break
    }
    return { available: true, items, reason: null }
  }

  /**
   * The documented degradation: when server search is unavailable, walk the
   * requested (or default, or first few) knowledge bases, filter on title, and
   * for a bounded number of documents also match the first
   * {@link LOCAL_BODY_CHARS} characters of the body.
   *
   * Bounded on purpose - "search everything" is a request storm, and the caller
   * is told exactly how much was scanned.
   *
   * @returns {Promise<{items: any[], scannedRepos: number, scannedDocs: number, truncated: boolean}>}
   */
  async function searchLocal({ q, namespace, limit = 20, defaultNamespace = '' } = {}) {
    const query = String(q ?? '').trim()
    if (!query) throw new YuqueError('invalid-response', 'yuque: 搜索需要 q')
    const wanted = Math.min(50, Math.max(1, Math.round(Number(limit) || 20)))

    let namespaces = []
    if (namespace) {
      namespaces = [namespace]
    } else if (defaultNamespace) {
      namespaces = [defaultNamespace]
    } else {
      const repos = await listRepos({ limit: MAX_LOCAL_REPOS })
      namespaces = repos.map((repo) => repo.namespace).slice(0, MAX_LOCAL_REPOS)
    }

    const items = []
    let scannedRepos = 0
    let scannedDocs = 0
    let bodyBudget = MAX_LOCAL_BODY_DOCS
    let truncated = false

    for (const ns of namespaces) {
      if (!ns) continue
      if (items.length >= wanted) { truncated = true; break }
      scannedRepos += 1
      const docs = await listDocs({ namespace: ns, limit: MAX_PAGE_SIZE })
      for (const doc of docs) {
        if (items.length >= wanted) { truncated = true; break }
        const titleHit = doc.title.toLowerCase().includes(query.toLowerCase())
        if (titleHit) {
          items.push({
            namespace: ns, id: doc.id, slug: doc.slug, title: doc.title, snippet: snippetAround(doc.title, query),
          })
          continue
        }
        if (bodyBudget <= 0) continue
        bodyBudget -= 1
        const full = await getDoc({ namespace: ns, idOrSlug: doc.slug || String(doc.id ?? '') })
        scannedDocs += 1
        const head = full.body.slice(0, LOCAL_BODY_CHARS)
        if (head.toLowerCase().includes(query.toLowerCase())) {
          items.push({
            namespace: ns, id: full.id ?? doc.id, slug: full.slug, title: full.title,
            snippet: snippetAround(head, query),
          })
        }
      }
    }
    return { items, scannedRepos, scannedDocs, truncated }
  }

  return { request, whoami, listRepos, listDocs, getDoc, createDoc, updateDoc, deleteDoc, searchServer, searchLocal }
}
