/**
 * web-search-deepseek-account — host half.
 *
 * Registers one web-search provider that can be served by more than one backend,
 * in a configured order:
 *
 *   - `native` — DeepSeek's own server-side `web_search` on `deepseek-flash`
 *     (the only place that capability exists; see the design doc).
 *   - `commandcode` — a purchased Command Code subscription's `/alpha/web-search`
 *     retrieval API.
 *
 * The plugin never silently swaps one for the other: the fallback order is the
 * deployment's configuration, and when every backend fails the error lists each
 * backend's own reason.
 *
 * 规范见仓库 docs/设计/插件规范.md：零依赖、免构建、注册必须可逆。
 */

import { makeProvider as makeNativeProvider, messagesEndpoint, resolveOptions } from './src/provider.js'
import { SEARCH_PROVIDER_ID, makeCommandCodeBackend, makeMultiBackendProvider } from './src/backends.js'

export const name = 'web-search-deepseek-account'

// `web` is the seam this plugin plugs into; `tools` is where its probe lives.
export const inject = ['web', 'tools']

/** Shown instead of an empty string wherever a value does not exist yet. */
const UNSET = '(未设置)'

/**
 * The search provider id this plugin's own `ctx.web` currently names.
 *
 * Read-only on purpose: the seam's config exposes `get` but **no `set`**, so a
 * plugin cannot change the selection — it is decided by the profile's patch
 * layer and rebuilt when the host restarts.
 *
 * @param web - the `ctx.web` service.
 * @returns the configured id, or undefined when nothing is configured.
 */
export function configuredSearchProvider(web) {
  try {
    return web.config?.searchProvider?.get?.()
  } catch {
    return undefined
  }
}

export function apply(ctx, config) {
  const options = () => resolveOptions(config)

  /**
   * The account service is a **soft** dependency: without it the native backend
   * can still fall back to `DEEPSEEK_API_KEY`.
   */
  const account = {
    async resolveToken(url) {
      const service = ctx.get('deepseekAccount')
      if (service === undefined || typeof service.resolveToken !== 'function') return undefined
      return await service.resolveToken(url)
    },
  }

  /**
   * Credential resolution goes through the host's store when it is mounted, and
   * the process environment otherwise — the same precedence the rest of the
   * harness uses.
   */
  const resolveValue = async (ref) => {
    const service = ctx.get('credentials')
    if (service !== undefined && typeof service.resolve === 'function') {
      const hit = await service.resolve(ref)
      if (hit !== undefined && typeof hit.value === 'string' && hit.value !== '') return hit.value
      return undefined
    }
    const value = process.env[ref]
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  const backends = () => {
    const resolved = options()
    const made = []
    for (const id of resolved.backends) {
      if (id === 'native') {
        made.push({ ...makeNativeProvider({ options, account }), id: 'native', kind: 'native' })
      } else if (id === 'commandcode') {
        made.push(makeCommandCodeBackend({
          apiBase: () => resolved.commandcodeBaseURL,
          keyEnv: () => resolved.commandcodeKeyEnv,
          resolveValue,
        }))
      }
    }
    return made
  }

  ctx.web.registerSearchProvider(makeMultiBackendProvider({ id: SEARCH_PROVIDER_ID, backends }))

  ctx.tools.register({
    name: 'web_search_deepseek_status',
    description:
      '查看本插件的联网搜索配置：提供方 id、后端回退顺序、每条后端能不能用、凭据在不在。只读、不发网络请求。'
      + '注意：它读的是**本插件所在上下文**的配置；真正被 web_search 使用的可能是会话里更早组合出来的那份，'
      + '两者不一致时（状态显示本插件、web_search 却报别的提供方）需要重启宿主让各层按最新配置重建。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          provider: { type: 'string' },
          configured: { type: 'string' },
          writable: { type: 'boolean' },
          order: { type: 'string' },
          backends: { type: 'string' },
          model: { type: 'string' },
          endpoint: { type: 'string' },
          ready: { type: 'boolean' },
          accountService: { type: 'boolean' },
        },
        required: ['provider', 'configured', 'writable', 'order', 'backends', 'model', 'endpoint', 'ready', 'accountService'],
        additionalProperties: false,
      },
      render(args, value) {
        return [
          {
            type: 'text',
            text: [
              `提供方：${value?.provider}`,
              `本上下文配置指向：${value?.configured}`,
              `配置可写：${value?.writable ? '是' : '否（seam 只给 get）'}`,
              `后端顺序：${value?.order}`,
              `各后端：${value?.backends}`,
              `原生搜索模型：${value?.model}`,
              `原生搜索端点：${value?.endpoint}`,
              `有可用凭据：${value?.ready ? '是' : '否'}`,
              `账号服务：${value?.accountService ? '在' : '不在'}`,
            ].join('\n'),
          },
        ]
      },
    },
    async execute() {
      const resolved = options()
      const provider = makeMultiBackendProvider({ id: SEARCH_PROVIDER_ID, backends })
      const list = backends()
      const detail = []
      for (const backend of list) {
        let available = false
        let ready = false
        try {
          available = backend.available() === true
        } catch {
          available = false
        }
        try {
          ready = typeof backend.ready === 'function' ? (await backend.ready(undefined)) === true : true
        } catch {
          ready = false
        }
        detail.push(`${backend.id}[可用=${available ? '是' : '否'},凭据=${ready ? '有' : '无'}]`)
      }
      let ready = false
      try {
        ready = (await provider.ready(undefined)) === true
      } catch {
        ready = false
      }
      const configured = configuredSearchProvider(ctx.web)
      return {
        provider: SEARCH_PROVIDER_ID,
        configured: typeof configured === 'string' ? configured : UNSET,
        writable: typeof ctx.web.config?.searchProvider?.set === 'function',
        order: resolved.backends.join(' → ') || UNSET,
        backends: detail.join('；') || UNSET,
        model: resolved.model,
        endpoint: messagesEndpoint(resolved.baseURL),
        ready,
        accountService: ctx.get('deepseekAccount') !== undefined,
      }
    },
  })
}
