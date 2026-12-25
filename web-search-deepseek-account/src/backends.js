/**
 * 搜索后端：把"谁去执行这次搜索"做成可替换的列表。
 *
 * 两种类型，事实依据见 docs/设计/web-search-deepseek-account.md 第三节：
 *
 *   - `native`：DeepSeek 官方的 Anthropic 兼容面 + 服务端 `web_search` 工具，
 *     由模型真正联网（只有官方 API 提供这个能力）。
 *   - `commandcode`：Command Code 订阅里的**独立检索接口** `/alpha/web-search`，
 *     不过模型、走你的套餐额度。第三方网关（opendesign 等）没有这类接口。
 *
 * 顺序由配置 `backends` 决定；前一个失败才试下一个，全部失败时把每条的失败原因
 * 一起抛出来 —— 不允许"悄悄换成别的东西"。
 */

import { PROVIDER_ID as NATIVE_ID, messagesEndpoint } from './provider.js'

/** 本插件在 `web.searchProvider` 里注册的 id。 */
export const SEARCH_PROVIDER_ID = 'deepseek-flash-search'

/** Command Code 的检索路由，挂在 API 根上（不是聊天基址）。 */
export const COMMANDCODE_SEARCH_ROUTE = '/alpha/web-search'

/** 厂商接受的结果条数区间；要多了会 400。 */
export const COMMANDCODE_MIN_RESULTS = 1
export const COMMANDCODE_MAX_RESULTS = 10

/**
 * 把请求的结果条数夹进厂商接受的范围。
 * @param value - 调用方要的条数。
 * @returns 合法条数。
 */
export function clampResults(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 5
  return Math.max(COMMANDCODE_MIN_RESULTS, Math.min(COMMANDCODE_MAX_RESULTS, Math.round(value)))
}

/**
 * 把 `/alpha/web-search` 的响应体映射成 seam 的 sources。
 * @param payload - 解析后的响应体。
 * @returns 去重后的来源列表（保持服务端排序）。
 */
export function mapCommandCodePayload(payload) {
  const results = Array.isArray(payload?.results) ? payload.results : []
  const seen = new Set()
  const sources = []
  for (const item of results) {
    if (item === null || typeof item !== 'object') continue
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    if (url === '' || seen.has(url)) continue
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) continue
    } catch {
      continue
    }
    seen.add(url)
    const source = { url }
    if (typeof item.title === 'string' && item.title.trim() !== '') source.title = item.title.trim()
    if (typeof item.snippet === 'string' && item.snippet.trim() !== '') source.snippet = item.snippet.trim()
    sources.push(source)
  }
  return { sources }
}

/**
 * 一个搜索后端：`available()` 只做本地判断，`ready()` 只回答凭据在不在，
 * 两者都不发网络请求（seam 的契约）。
 *
 * @param options - `{ id, kind }` 加上该后端自己的配置。
 * @returns `{ id, kind, available(), ready(), search() }`。
 */
export function backendIdentity(id, kind) {
  return { id, kind }
}

/**
 * 组装命令式的检索后端（Command Code）。
 *
 * @param deps - `{ apiBase, keyEnv, resolveValue, fetchImpl? }`，每个都是函数，
 *   保证读的是调用当下的配置而不是注册时的快照。
 * @returns 后端对象。
 */
export function makeCommandCodeBackend(deps) {
  const doFetch = deps.fetchImpl ?? fetch

  async function apiKey() {
    const ref = deps.keyEnv()
    const hit = await deps.resolveValue(ref)
    if (typeof hit === 'string' && hit !== '') return hit
    return undefined
  }

  return {
    ...backendIdentity('commandcode', 'commandcode'),

    available() {
      const base = deps.apiBase()
      if (typeof base !== 'string') return false
      try {
        return ['http:', 'https:'].includes(new URL(base).protocol)
      } catch {
        return false
      }
    },

    async ready() {
      try {
        return (await apiKey()) !== undefined
      } catch {
        return false
      }
    },

    async search(request, signal) {
      const query = typeof request?.query === 'string' ? request.query.trim() : ''
      if (query === '') throw new Error('commandcode: web search needs a non-empty query')
      const base = deps.apiBase()
      const endpoint = `${String(base).replace(/\/+$/, '')}${COMMANDCODE_SEARCH_ROUTE}`
      const key = await apiKey()
      if (key === undefined) {
        throw new Error(`commandcode: no credential for ${deps.keyEnv()}`)
      }
      const response = await doFetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ query, numResults: clampResults(request?.maxResults) }),
        ...(signal ? { signal } : {}),
        redirect: 'manual',
      })
      if (!response.ok) {
        let detail = ''
        try {
          const body = await response.json()
          if (typeof body?.error?.message === 'string') detail = `: ${body.error.message}`
          else if (typeof body?.error === 'string') detail = `: ${body.error}`
        } catch {
          /* 非 JSON 的错误体仍然留下状态码 */
        }
        throw new Error(`commandcode: HTTP ${response.status}${detail}`)
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error('commandcode: unparseable body')
      }
      if (payload?.error !== undefined || !Array.isArray(payload?.results)) {
        throw new Error('commandcode: response has no results array')
      }
      return mapCommandCodePayload(payload)
    },
  }
}

/**
 * 把若干后端按顺序合成一个 search provider。
 *
 * @param deps - `{ backends: () => Array<backend>, options: () => resolved }`。
 * @returns `{ id, available, ready, search }`，可直接交给 `ctx.web.registerSearchProvider`。
 */
export function makeMultiBackendProvider(deps) {
  /** @returns 当前配置里、且本地可用的后端，按顺序。 */
  const usable = () => {
    let backends = []
    try {
      backends = deps.backends() ?? []
    } catch {
      backends = []
    }
    return backends.filter((backend) => {
      try {
        return backend.available() === true
      } catch {
        return false
      }
    })
  }

  return {
    id: deps.id ?? NATIVE_ID,

    available() {
      return usable().length > 0
    },

    async ready(llmProvider) {
      for (const backend of usable()) {
        if (typeof backend.ready !== 'function') return true
        try {
          if ((await backend.ready(llmProvider)) === true) return true
        } catch {
          /* 读凭据失败按"这条不成"处理，接着看下一条 */
        }
      }
      return false
    },

    async search(request, signal) {
      const candidates = usable()
      if (candidates.length === 0) throw new Error('no usable search backend is configured')
      const failures = []
      for (const backend of candidates) {
        try {
          return await backend.search(request, signal)
        } catch (error) {
          failures.push(`${backend.id}: ${error instanceof Error ? error.message : String(error)}`)
          if (signal?.aborted) break
        }
      }
      throw new Error(`every search backend failed — ${failures.join(' | ')}`)
    },
  }
}

export { messagesEndpoint }
