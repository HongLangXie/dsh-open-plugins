/**
 * The search provider itself: DeepSeek's own server-side `web_search` tool, run
 * on the account's flash model.
 *
 * Why this exists instead of the shipped `@deepseek-ai/dsh-web-search-deepseek`:
 * that provider answers `ready()` from the *chat route* — it only trusts the
 * DeepSeek account token when the conversation itself runs on the
 * `deepseek-account` route, and otherwise demands a separate `DEEPSEEK_API_KEY`.
 * A deployment whose chat runs through a gateway therefore gets `web_search`
 * withdrawn. This provider resolves the same account token directly through
 * `ctx.deepseekAccount`, so the chat route is irrelevant.
 */

/** The id this provider registers under; `web.searchProvider` names it. */
export const PROVIDER_ID = 'deepseek-account-flash'

/** Defaults live here, never in the profile (插件规范 第七节). */
export const DEFAULTS = {
  baseURL: 'https://api.deepseek.com/anthropic/v1',
  model: 'deepseek-flash',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  apiVersion: '2023-06-01',
  maxUses: 5,
  maxTokens: 4096,
  timeoutMs: 30_000,
  // 后端回退顺序：先让模型真正联网（只有官方 API 有），失败再退到订阅里的检索接口。
  backends: ['native', 'commandcode'],
  commandcodeBaseURL: 'https://api.commandcode.ai',
  commandcodeKeyEnv: 'COMMANDCODE_API_KEY',
}

/** The server tool DeepSeek executes; the protocol name is fixed by Anthropic compatibility. */
const WEB_SEARCH_TOOL = 'web_search_20250305'

/** The instruction DeepSeek expects around a helper search turn. */
export function searchInstruction(query) {
  return `Perform a web search for the query: ${query}`
}

/**
 * Project the loader config onto the options this provider actually reads.
 * @param config - the profile's config object; may be undefined.
 * @returns resolved options with every default applied.
 */
export function resolveOptions(config) {
  const number = (value, fallback) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const text = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
  const list = (value, fallback) => {
    if (!Array.isArray(value)) return fallback
    const kept = value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    return kept.length > 0 ? kept : fallback
  }
  return {
    baseURL: text(config?.baseURL, DEFAULTS.baseURL),
    model: text(config?.model, DEFAULTS.model),
    apiKeyEnv: text(config?.apiKeyEnv, DEFAULTS.apiKeyEnv),
    apiKey: text(config?.apiKey, ''),
    apiVersion: text(config?.apiVersion, DEFAULTS.apiVersion),
    maxUses: number(config?.maxUses, DEFAULTS.maxUses),
    maxTokens: number(config?.maxTokens, DEFAULTS.maxTokens),
    timeoutMs: number(config?.timeoutMs, DEFAULTS.timeoutMs),
    backends: list(config?.backends, DEFAULTS.backends),
    commandcodeBaseURL: text(config?.commandcodeBaseURL, DEFAULTS.commandcodeBaseURL),
    commandcodeKeyEnv: text(config?.commandcodeKeyEnv, DEFAULTS.commandcodeKeyEnv),
  }
}

/**
 * The Messages endpoint: the base URL with `/messages` appended.
 * @param baseURL - Anthropic-compatible base URL.
 * @returns an absolute URL string.
 */
export function messagesEndpoint(baseURL) {
  return `${baseURL.replace(/\/+$/, '')}/messages`
}

/**
 * A URL is usable only when it parses and speaks http(s).
 * @param value - candidate URL.
 * @returns whether it can be requested.
 */
export function isUsableURL(value) {
  if (typeof value !== 'string') return false
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/**
 * The Messages request body: one user turn, the server tool, thinking off.
 * @param options - resolved options.
 * @param query - the caller's query.
 * @returns a JSON-serializable request body.
 */
export function buildRequestBody(options, query) {
  return {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: [{ role: 'user', content: searchInstruction(query) }],
    tools: [{ type: WEB_SEARCH_TOOL, name: 'web_search', max_uses: options.maxUses }],
    thinking: { type: 'disabled' },
  }
}

/**
 * Read one result entry into the seam's source shape.
 * @param item - one `web_search_result` entry.
 * @returns a source, or null when it carries no usable URL.
 */
export function toSource(item) {
  if (item === null || typeof item !== 'object') return null
  const url = typeof item.url === 'string' ? item.url.trim() : ''
  if (!isUsableURL(url)) return null
  const source = { url }
  if (typeof item.title === 'string' && item.title.trim() !== '') source.title = item.title.trim()
  if (typeof item.snippet === 'string' && item.snippet.trim() !== '') source.snippet = item.snippet.trim()
  if (typeof item.page_age === 'string' && item.page_age.trim() !== '') source.publishedAt = item.page_age.trim()
  return source
}

/** A provider failure the tool layer can report verbatim. */
function fail(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

/**
 * Turn a Messages response into the seam's search result.
 *
 * Only the structured `web_search_tool_result` block is trusted — the model's
 * prose is never mined for URLs. A search block that reports an error, or a
 * response with no search block at all, is a failure rather than an empty hit
 * list, so a broken search cannot masquerade as "nothing found".
 *
 * @param payload - the parsed Messages response.
 * @returns `{ sources }`, de-duplicated by URL in the service's own order.
 */
export function parseSearchResponse(payload) {
  const blocks = Array.isArray(payload?.content) ? payload.content : []
  const seen = new Set()
  const sources = []
  let sawSearchBlock = false

  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'web_search_tool_result') continue
    sawSearchBlock = true
    const content = block.content
    if (content && !Array.isArray(content) && content.type === 'web_search_tool_result_error') {
      const code = typeof content.error_code === 'string' ? content.error_code : 'unknown'
      throw fail('WEB_PROVIDER_ERROR', `DeepSeek web search reported ${code}`)
    }
    if (!Array.isArray(content)) continue
    for (const item of content) {
      const source = toSource(item)
      if (source === null || seen.has(source.url)) continue
      seen.add(source.url)
      sources.push(source)
    }
  }

  if (!sawSearchBlock) {
    throw fail('WEB_PROVIDER_ERROR', 'DeepSeek returned no web_search_tool_result block')
  }
  return { sources }
}

/**
 * One abort signal that fires on the caller's cancel or on our own timeout.
 * @param signal - the caller's signal, when it gave one.
 * @param timeoutMs - our own upper bound.
 * @returns the combined signal.
 */
function opsSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/**
 * Build the provider the web seam registers.
 *
 * @param deps - `{ options, account, fetchImpl?, env? }`. `options` is a
 *   function so live config is read on every call, never snapshotted;
 *   `account` is `ctx.deepseekAccount` (host-only token resolver).
 * @returns a `SearchProvider` for `ctx.web.registerSearchProvider`.
 */
export function makeProvider(deps) {
  const env = deps.env ?? process.env
  const doFetch = deps.fetchImpl ?? fetch

  /** Account token for this endpoint, or undefined when the account cannot speak for it. */
  async function accountToken(endpoint) {
    if (!deps.account || typeof deps.account.resolveToken !== 'function') return undefined
    const token = await deps.account.resolveToken(endpoint)
    return typeof token === 'string' && token !== '' ? token : undefined
  }

  /** Literal/env API key, used only when the account cannot answer for this endpoint. */
  function apiKey(options) {
    if (typeof options.apiKey === 'string' && options.apiKey !== '') return options.apiKey
    const value = env[options.apiKeyEnv]
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  /** Resolve the credential the next request will carry. */
  async function credential(endpoint, options) {
    const token = await accountToken(endpoint)
    if (token !== undefined) return { kind: 'account', token }
    const key = apiKey(options)
    if (key !== undefined) return { kind: 'api-key', token: key }
    return undefined
  }

  function headersFor(options, resolved) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      'anthropic-version': options.apiVersion,
    }
    if (resolved.kind === 'account') headers['x-dsh-auth-token'] = resolved.token
    else {
      headers['x-api-key'] = resolved.token
      headers.authorization = `Bearer ${resolved.token}`
    }
    return headers
  }

  return {
    id: PROVIDER_ID,

    /**
     * A cheap local answer: a valid endpoint and a model name. Credentials are
     * deliberately out of it — the seam turns an unavailable-but-configured
     * provider into a hard selection error, while `search()` can name exactly
     * what is missing.
     */
    available() {
      const options = deps.options()
      return isUsableURL(messagesEndpoint(options.baseURL)) && typeof options.model === 'string' && options.model !== ''
    },

    /**
     * Whether a request on this route could authenticate. No network: the
     * account token comes from a local credential record.
     * @param _llmProvider - the chat route; deliberately irrelevant here.
     */
    async ready(_llmProvider) {
      try {
        const options = deps.options()
        const endpoint = messagesEndpoint(options.baseURL)
        return (await credential(endpoint, options)) !== undefined
      } catch {
        return false
      }
    },

    async search(request, signal) {
      const query = typeof request?.query === 'string' ? request.query.trim() : ''
      if (query === '') throw fail('WEB_PROVIDER_ERROR', 'web search needs a non-empty query')

      const options = deps.options()
      const endpoint = messagesEndpoint(options.baseURL)
      if (!isUsableURL(endpoint)) {
        throw fail('WEB_PROVIDER_ERROR', `web search endpoint is not a usable URL: ${JSON.stringify(options.baseURL)}`)
      }

      const resolved = await credential(endpoint, options)
      if (resolved === undefined) {
        throw fail(
          'WEB_PROVIDER_CREDENTIAL_MISSING',
          `no DeepSeek credential for ${endpoint}: sign in to the DeepSeek account or set ${options.apiKeyEnv}`,
        )
      }

      const operation = opsSignal(signal, options.timeoutMs)
      const init = {
        method: 'POST',
        headers: headersFor(options, resolved),
        body: JSON.stringify(buildRequestBody(options, query)),
        signal: operation,
        redirect: 'manual',
      }
      // One retry, transport failures only: a TLS reset or a dropped socket is
      // routinely transient on this network, while an HTTP status is an answer
      // and must not be repeated. `redirect: 'manual'` above keeps the retry
      // from ever following a redirect.
      let response
      for (let attempt = 0; ; attempt += 1) {
        try {
          response = await doFetch(endpoint, init)
          break
        } catch (error) {
          if (operation.reason?.name === 'TimeoutError') {
            throw fail('WEB_PROVIDER_ERROR', `web search timed out after ${options.timeoutMs}ms [${endpoint}]`)
          }
          if (signal?.aborted) throw fail('WEB_ABORTED', 'web search aborted')
          const cause = error?.cause?.message ? ` (${error.cause.message})` : ''
          const detail = error instanceof Error ? `${error.message}${cause}` : String(error)
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs ?? 300))
            continue
          }
          throw fail(
            'WEB_PROVIDER_ERROR',
            `web search request failed after a retry: ${detail} [${endpoint}]`
            + ' — 传输层没连上（TCP 通但 TLS 被重置、或 DNS/网络出不去时要先修网络，不是插件问题）',
          )
        }
      }

      if (!response.ok) {
        let detail = ''
        try {
          const body = await response.json()
          const message = body?.error?.message ?? body?.message
          if (typeof message === 'string' && message !== '') detail = `: ${message}`
        } catch {
          /* a non-JSON error body still leaves the status */
        }
        throw fail('WEB_PROVIDER_ERROR', `DeepSeek web search failed (HTTP ${response.status})${detail} [${endpoint}]`)
      }

      let payload
      try {
        payload = await response.json()
      } catch {
        throw fail('WEB_PROVIDER_ERROR', 'DeepSeek web search returned an unparseable body')
      }
      return parseSearchResponse(payload)
    },
  }
}
