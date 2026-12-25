/**
 * The one place that talks to Youdao Cloud Notes over HTTPS.
 *
 * Endpoints (verified against the web app and mirrored by two MIT reference
 * tools; the field names below are copied from their requests, nothing else):
 *
 *   path -> id      GET  /yws/api/personal/file?method=getByPath&path=...&entire=true&purge=false
 *   list a folder   GET  /yws/api/personal/file/{dirId}?method=listPageByParentId&all=true&...
 *   download body   POST /yws/api/personal/sync?method=download   (form-encoded)
 *   create / save   POST /yws/api/personal/sync?method=push       (form-encoded)
 *
 * Rules that hold for every call made from here:
 *   - `cstk` (the value of the `YNOTE_CSTK` cookie) goes on the query string *and*
 *     the form body, because the personal API expects both;
 *   - requests are **serial and spaced** (>= `requestIntervalMs`, default 300ms):
 *     the API is rate limited and the threshold is not published;
 *   - every request carries a deadline and refuses redirects;
 *   - every failure becomes a `YoudaoError` with a stable `code`, a diagnosable
 *     message, and a **truncated, redacted** excerpt - never the cookie.
 */
import { randomUUID } from 'node:crypto'
import { cstkOf } from './cookie.js'
import { entriesOf, joinPath, lastSegment, normalizePath } from './paths.js'
import { BODY_EXCERPT_LIMIT, redact, redactUrl, truncate } from './redact.js'
import { DEFAULT_REQUEST_INTERVAL_MS, MIN_REQUEST_INTERVAL_MS, clampTimeoutMs } from './settings.js'

/** API root. The personal API only exists on this host. */
export const BASE_URL = 'https://note.youdao.com'
export const FILE_API = '/yws/api/personal/file'
export const SYNC_API = '/yws/api/personal/sync'

/** Every personal-API call from the web app carries this. */
const WEB_QUERY = Object.freeze({ keyfrom: 'web' })

/** Stable failure codes; tests and callers match on these, not on message text. */
export const YoudaoErrorCodes = Object.freeze([
  'unconfigured',
  'auth-expired',
  'timeout',
  'network',
  'http-401',
  'http-403',
  'http-404',
  'http-4xx',
  'http-5xx',
  'invalid-json',
  'invalid-response',
])

export class YoudaoError extends Error {
  /**
   * @param {string} code one of {@link YoudaoErrorCodes}
   * @param {string} message redacted here, so no caller can forget
   * @param {{ status?: number, url?: string, hint?: string, secret?: string }} [details]
   */
  constructor(code, message, details = {}) {
    const secret = details.secret ?? ''
    super(redact(message, { secret }))
    this.name = 'YoudaoError'
    this.code = code
    this.status = details.status ?? null
    this.url = details.url ? redactUrl(details.url, { secret }) : null
    this.hint = details.hint ? redact(details.hint, { secret }) : null
  }
}

/** One-line "what to do about it" per code. Never names a credential value. */
export const HINTS = Object.freeze({
  'http-401': 'cookie 可能过期，请重新贴（youdao_auth_set）',
  'http-403': 'cookie 可能过期或权限不足，请重新贴一次（youdao_auth_set）',
  'http-404': '路径或 ID 不对，或者这条笔记已经被删',
  'http-4xx': '有道认为这次请求不合法，多半是路径/参数问题',
  'http-5xx': '有道服务端出错，稍后再试',
  'invalid-json': '对方返回的不是 JSON，可能被引到登录页了（cookie 过期？）',
  'auth-expired': 'cookie 可能过期，请重新贴（youdao_auth_set）',
  network: '检查网络/DNS；错误信息已脱敏，不含 cookie',
  timeout: '有道太慢或网络不通；可在 youdao_configure 里调大 timeoutMs',
})

/** HTTP status -> stable code. */
export function codeForStatus(status) {
  if (status === 401) return 'http-401'
  if (status === 403) return 'http-403'
  if (status === 404) return 'http-404'
  if (status >= 500) return 'http-5xx'
  return 'http-4xx'
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * A serial request gate with a minimum gap between requests.
 *
 * Two properties matter and both are tested: calls never overlap, and two
 * consecutive requests are at least `intervalOf()` milliseconds apart. `now` and
 * `sleep` are injectable so the suite can prove the gap without waiting.
 *
 * @param {{ intervalOf?: () => number, now?: () => number, sleep?: (ms: number) => Promise<unknown> }} [options]
 * @returns {(task: () => Promise<any>) => Promise<any>} schedule one task
 */
export function createThrottle(options = {}) {
  const { intervalOf, now = Date.now, sleep = defaultSleep } = options
  let lastAt = null
  let chain = Promise.resolve()
  return function schedule(task) {
    const run = chain.then(async () => {
      const interval = Math.max(0, Number(intervalOf?.()) || 0)
      if (lastAt !== null) {
        const wait = lastAt + interval - now()
        if (wait > 0) await sleep(wait)
      }
      lastAt = now()
      return task()
    })
    // The chain must survive a failed task, or one error would stall every
    // later request in this client.
    chain = run.then(() => undefined, () => undefined)
    return run
  }
}

// ------------------------------------------------------------------ helpers

/** Build an absolute API URL with query parameters (names kept, values encoded). */
export function apiUrl(pathname, params = {}) {
  const url = new URL(pathname, BASE_URL)
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    url.searchParams.set(key, String(value))
  }
  return url.toString()
}

/** New note id: `WEB` + 32 hex characters (uuid without dashes). */
export function newFileId() {
  return `WEB${randomUUID().replace(/-/g, '')}`
}

/** Transaction id for a push; any unique string is accepted. */
export function newTransactionId() {
  return randomUUID().replace(/-/g, '')
}

/** Flatten a response body into one short line for an error message. */
function excerpt(text, secret) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return truncate(redact(flat, { secret, limit: BODY_EXCERPT_LIMIT + 100 }), BODY_EXCERPT_LIMIT)
}

/**
 * Recognise the `{ "error": ..., "success": false }` envelope Youdao answers
 * with when a personal-API call is rejected with HTTP 200.
 * Deliberately conservative: a long body is note content, not an envelope.
 * @param {unknown} text
 */
export function apiFailureOf(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('{') || trimmed.length > 4000) return null
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.success === false) return parsed
  const error = parsed.error
  if (error === undefined || error === null || error === '' || error === 0 || error === '0') return null
  if (typeof error === 'object' && Object.keys(error).length === 0) return null
  return parsed
}

/** Human sentence for a failure envelope, without dumping the whole body. */
export function describeApiFailure(parsed) {
  if (!parsed || typeof parsed !== 'object') return '未知错误'
  const error = parsed.error
  if (typeof error === 'string') return truncate(error, 120)
  if (error && typeof error === 'object') {
    const code = error.code ?? error.errorCode ?? ''
    const message = error.message ?? error.msg ?? ''
    const text = [code, message].filter(Boolean).join(' ')
    if (text) return truncate(text, 120)
  }
  if (typeof parsed.message === 'string' && parsed.message) return truncate(parsed.message, 120)
  return '接口返回 success=false'
}

/**
 * Create a client bound to one stored cookie.
 *
 * @param {object} options
 * @param {string} options.secret normalised `k=v; k=v` cookie header
 * @param {object} [options.settings] merged settings (timeout/interval)
 * @param {typeof fetch} [options.fetchImpl] injected by the suite
 * @param {Function} [options.throttle] shared gate, so the gap spans tool calls
 * @param {{ lastError?: object|null, lastOkAt?: string|null }} [options.state] diagnostics sink
 * @param {() => number} [options.now]
 */
export function createClient(options = {}) {
  const {
    secret = '',
    settings = {},
    fetchImpl = globalThis.fetch,
    throttle,
    state,
    now = () => Date.now(),
  } = options
  const cstk = cstkOf(secret)
  const schedule = throttle ?? createThrottle({
    intervalOf: () => clampInterval(settings.requestIntervalMs),
  })

  function fail(code, message, details = {}) {
    return new YoudaoError(code, message, { ...details, secret })
  }

  function noteError(error, what) {
    if (!state || typeof state !== 'object') return error
    state.lastError = {
      at: new Date(now()).toISOString(),
      what,
      code: typeof error?.code === 'string' ? error.code : 'error',
      message: redact(error?.message ?? error, { secret }),
    }
    return error
  }

  function noteOk() {
    if (state && typeof state === 'object') state.lastOkAt = new Date(now()).toISOString()
  }

  async function guarded(what, task) {
    try {
      const out = await task()
      noteOk()
      return out
    } catch (error) {
      throw noteError(error, what)
    }
  }

  if (!cstk) {
    // Fail on the first call instead of sending a request without `cstk`.
    throw fail('unconfigured', 'youdao: 还没贴 cookie（缺 YNOTE_CSTK）')
  }
  if (typeof fetchImpl !== 'function') {
    throw fail('network', 'youdao: 当前运行时没有 fetch 可用（需要 Node 20+）')
  }

  /**
   * One HTTP exchange, behind the rate gate. Returns the response plus its text.
   */
  function send(input) {
    const { method = 'GET', url, form, what = '请求', timeoutMs } = input
    return schedule(async () => {
      const deadline = clampTimeoutMs(timeoutMs ?? settings.timeoutMs)
      const init = {
        method,
        headers: {
          Accept: 'application/json, text/plain, */*',
          // The session travels in the Cookie header, exactly like the web app.
          Cookie: secret,
          'User-Agent': 'Mozilla/5.0 (compatible; dsh-plugin-youdao/0.1)',
        },
        // Refuse redirects: a 302 to the login page must not be read as data.
        redirect: 'error',
        signal: AbortSignal.timeout(deadline),
      }
      if (form !== undefined) {
        init.body = new URLSearchParams(form).toString()
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8'
      }
      let response
      try {
        response = await fetchImpl(url, init)
      } catch (error) {
        const name = String(error?.name ?? '')
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw fail('timeout', `youdao: ${what}超时（${deadline}ms 上限已到）`, {
            url, hint: HINTS.timeout,
          })
        }
        throw fail('network', `youdao: ${what}连不上：${error?.message ?? error}`, {
          url, hint: HINTS.network,
        })
      }
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        throw fail('network', `youdao: 读${what}响应失败：${error?.message ?? error}`, { url })
      }
      return { url, what, status: response.status, ok: response.ok === true, text }
    })
  }

  /** Convert a non-2xx answer into one diagnosable error. */
  function httpError(result) {
    const code = codeForStatus(result.status)
    const detail = excerpt(result.text, secret)
    const suffix = detail ? `：${detail}` : ''
    return fail(code, `youdao: ${result.what}失败（HTTP ${result.status}）${suffix}`, {
      status: result.status, url: result.url, hint: HINTS[code],
    })
  }

  /** A login page (HTML) where JSON was expected means the session is gone. */
  function looksLikeLoginPage(text) {
    const head = String(text ?? '').trimStart().slice(0, 200).toLowerCase()
    return head.startsWith('<!doctype') || head.startsWith('<html') || head.includes('<title>login')
  }

  /** GET/POST expecting JSON. */
  async function jsonCall(input) {
    const result = await send(input)
    if (!result.ok) throw httpError(result)
    const trimmed = result.text.trim()
    if (!trimmed) {
      throw fail('invalid-response', `youdao: ${result.what}返回了空响应`, { status: result.status, url: result.url })
    }
    try {
      return JSON.parse(trimmed)
    } catch {
      if (looksLikeLoginPage(trimmed)) {
        throw fail('auth-expired', `youdao: ${result.what}被引到了登录页（HTML 而不是 JSON）`, {
          status: result.status, url: result.url, hint: HINTS['auth-expired'],
        })
      }
      throw fail('invalid-json', `youdao: ${result.what}返回的不是 JSON（HTTP ${result.status}）：${excerpt(trimmed, secret)}`, {
        status: result.status, url: result.url, hint: HINTS['invalid-json'],
      })
    }
  }

  /** POST expecting a text body (note content) or a JSON envelope. */
  async function textCall(input) {
    const result = await send(input)
    if (!result.ok) throw httpError(result)
    return result
  }

  /**
   * `getByPath`: resolve a human path to the entries at/behind it.
   * @param {string} entryPath
   */
  function getByPath(entryPath, timeoutMs) {
    const path = normalizePath(entryPath)
    return guarded('按路径定位', async () => {
      const url = apiUrl(FILE_API, {
        method: 'getByPath', ...WEB_QUERY, cstk, path, entire: 'true', purge: 'false',
      })
      return entriesOf(await jsonCall({ url, what: `按路径定位 ${path}`, timeoutMs }))
    })
  }

  /**
   * Resolve one path to `{ id, name, isDir }`.
   * @param {string} entryPath
   */
  function resolvePath(entryPath, timeoutMs) {
    const path = normalizePath(entryPath)
    return guarded('解析路径', async () => {
      const entries = await getByPath(path, timeoutMs)
      const wanted = lastSegment(path)
      const entry = (wanted && entries.find((item) => item.name === wanted)) || entries[0] || null
      if (!entry) {
        throw fail('invalid-response', `youdao: 没在「${path}」找到对应条目（路径写错了，或那里是空的）`)
      }
      return { id: entry.id, name: entry.name, isDir: entry.isDir, path }
    })
  }

  /**
   * List one folder.
   * @param {string} dirId
   */
  function listChildren(dirId, timeoutMs) {
    return guarded('列目录', async () => {
      const url = apiUrl(`${FILE_API}/${encodeURIComponent(dirId)}`, {
        all: 'true', f: 'true', len: '9999', sort: '1', isReverse: 'false',
        method: 'listPageByParentId', ...WEB_QUERY, cstk,
      })
      const json = await jsonCall({ url, what: '列目录', timeoutMs })
      const entries = entriesOf(json)
      const count = Number(json?.count)
      return { count: Number.isFinite(count) ? count : entries.length, entries }
    })
  }

  /**
   * Download a note body. The answer is the content itself, not a JSON envelope
   * (except when the call was rejected - that case is detected).
   * @param {string} fileId
   */
  function download(fileId, timeoutMs) {
    return guarded('读正文', async () => {
      const url = apiUrl(SYNC_API, {
        method: 'download', _appName: 'ynote', _platform: 'web', ...WEB_QUERY, cstk,
      })
      const result = await textCall({
        url,
        method: 'POST',
        what: '读正文',
        timeoutMs,
        form: {
          fileId, version: '-1', convert: 'true', editorType: '1', read: 'true', cstk,
        },
      })
      const failure = apiFailureOf(result.text)
      if (failure) {
        throw fail('invalid-response', `youdao: 读正文被拒绝：${describeApiFailure(failure)}`, { url })
      }
      if (looksLikeLoginPage(result.text)) {
        throw fail('auth-expired', 'youdao: 读正文拿到的是登录页（HTML）', {
          url, hint: HINTS['auth-expired'],
        })
      }
      return { body: result.text, url: result.url }
    })
  }

  /**
   * Create or overwrite a note (`method=push`).
   * @param {object} fields fileId / parentId / name / domain / bodyString / createTime / modifyTime / reqFrom
   */
  function push(fields, timeoutMs) {
    const action = fields?.reqFrom === 'create' ? '新建笔记' : '保存笔记'
    return guarded(action, async () => {
      const url = apiUrl(SYNC_API, { method: 'push', cstk })
      const nowMs = now()
      const result = await textCall({
        url,
        method: 'POST',
        what: action,
        timeoutMs,
        form: {
          fileId: fields?.fileId ?? '',
          parentId: fields?.parentId ?? '',
          name: fields?.name ?? '',
          domain: String(fields?.domain ?? 1),
          rootVersion: '-1',
          createTime: String(fields?.createTime ?? nowMs),
          modifyTime: String(fields?.modifyTime ?? nowMs),
          bodyString: fields?.bodyString ?? '',
          transactionId: fields?.transactionId ?? newTransactionId(),
          transactionTime: String(fields?.transactionTime ?? nowMs),
          cstk,
          req_from: fields?.reqFrom ?? 'save',
          tags: '',
          resources: '',
        },
      })
      const failure = apiFailureOf(result.text)
      if (failure) {
        throw fail('invalid-response', `youdao: ${action}被拒绝：${describeApiFailure(failure)}`, { url })
      }
      return { ok: true, body: result.text }
    })
  }

  /**
   * Find an entry by id, walking the tree breadth-first under hard bounds.
   *
   * Needed because `push` wants the parent id and the name, and the personal API
   * offers no "metadata by id" call. Bounded on purpose: a wrong id must cost a
   * few requests, not a full tree scan.
   * @param {string} fileId
   * @returns {Promise<{ id: string, name: string, isDir: boolean, path: string, parentId: string } | null>}
   */
  function locateById(fileId, options = {}) {
    const { maxDirs = 24, maxDepth = 3, timeoutMs } = options
    return guarded('按 ID 定位', async () => {
      const root = await resolvePath('/', timeoutMs)
      if (root.id === fileId) {
        return { id: fileId, name: root.name, isDir: true, path: '/', parentId: root.id }
      }
      const queue = [{ id: root.id, path: '/', depth: 0 }]
      let visited = 0
      while (queue.length && visited < maxDirs) {
        const dir = queue.shift()
        visited += 1
        const listed = await listChildren(dir.id, timeoutMs)
        for (const entry of listed.entries) {
          const childPath = joinPath(dir.path, entry.name)
          if (entry.id === fileId) {
            return {
              id: entry.id, name: entry.name, isDir: entry.isDir, path: childPath, parentId: dir.id,
            }
          }
          if (entry.isDir && dir.depth + 1 <= maxDepth) {
            queue.push({ id: entry.id, path: childPath, depth: dir.depth + 1 })
          }
        }
      }
      return null
    })
  }

  return {
    cstk,
    getByPath,
    resolvePath,
    listChildren,
    download,
    push,
    locateById,
    /** Mask any string with this client's secret (tools' error wrapper uses it). */
    redact: (value, limit) => redact(value, { secret, limit }),
  }
}

function clampInterval(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_REQUEST_INTERVAL_MS
  return Math.max(MIN_REQUEST_INTERVAL_MS, Math.round(ms))
}
