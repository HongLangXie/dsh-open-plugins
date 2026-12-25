/**
 * The content-facing read tools (plus `yuque_configure`).
 *
 * The twelve tools are split across four files so no file approaches the
 * 600-line limit:
 *   tools-token.js  - yuque_token_set / yuque_token_status / yuque_whoami
 *   tools.js        - yuque_repos / yuque_docs / yuque_doc_get / yuque_search /
 *                     yuque_configure
 *   tools-write.js  - yuque_doc_create / yuque_doc_update / yuque_doc_delete
 *   tools-import.js - yuque_import_dir (bounded, resumable batch import)
 *
 * Output objects use `null` for missing values, never `undefined` - an
 * `undefined` property makes the host reject the whole tool result as "not
 * lossless JSON" (plugin spec 6). `output.schema` fields that may be null are
 * description-only (`nullable()`), never a `type` array.
 */
import { API_BASE } from './http.js'
import { truncateBody } from './api.js'
import { buildRuntime, requireReady } from './runtime.js'
import { fail, nullable, text } from './tooling.js'
import {
  DEFAULT_MAX_READ_CHARS, DEFAULT_REQUEST_INTERVAL_MS, DEFAULT_TIMEOUT_MS,
  MAX_MAX_READ_CHARS, MAX_REQUEST_INTERVAL_MS, MAX_TIMEOUT_MS,
  MIN_REQUEST_INTERVAL_MS, MIN_TIMEOUT_MS, clampMaxCharsForCall, clampMaxReadChars,
  clampRequestIntervalMs,
  clampTimeoutMs, mergeConfig, normalizeNamespace, readSettingsFile, readToken,
  resolveDshHome, writeSettingsFile,
} from './settings.js'
import { TOKEN_TOOL_NAMES, registerTokenTools } from './tools-token.js'
import { WRITE_TOOL_NAMES, registerWriteTools } from './tools-write.js'
import { IMPORT_TOOL_NAMES, registerImportTools } from './tools-import.js'

/** Content reads + configuration. */
export const READ_TOOL_NAMES = Object.freeze([
  'yuque_repos', 'yuque_docs', 'yuque_doc_get', 'yuque_search', 'yuque_configure',
])

/** Every tool this plugin registers, in registration order. */
export const ALL_TOOL_NAMES = Object.freeze([
  ...TOKEN_TOOL_NAMES, ...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES, ...IMPORT_TOOL_NAMES,
])

/** Bounded default for every request this plugin makes. */
export const DEFAULT_TOOL_TIMEOUT_MS = DEFAULT_TIMEOUT_MS
export const MAX_LIMIT = 200
export const DEFAULT_DOCS_LIMIT = 30
export const DEFAULT_REPOS_LIMIT = 20
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 50
/** How many list pages one call will walk before it stops and says so. */
export const MAX_LIST_PAGES = 3

/** Clamp a user-supplied page size into `[1, max]`. */
export function clampLimit(value, fallback, max) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(max, Math.round(number))
}

function matches(haystack, needle) {
  return String(haystack ?? '').toLowerCase().includes(needle)
}

/** A document matches `q` on its title **or** its slug (both are visible). */
function docMatches(doc, query) {
  return matches(doc.title, query) || matches(doc.slug, query)
}

function registerRepos(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_repos',
    description: '列出当前账号的知识库（语雀里叫"知识库/仓库"）。返回 namespace（形如 login/repo-name，'
      + '这是后续所有文档操作的关键标识）。q 在本地按名称/namespace/描述过滤。只读。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '可选：按名称 / namespace / 描述做子串过滤（不区分大小写）' },
        limit: { type: 'number', description: `返回条数，默认 ${DEFAULT_REPOS_LIMIT}，上限 100` },
        offset: { type: 'number', description: '跳过前多少条（分页），默认 0' },
        timeoutMs: { type: 'number', description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          login: { type: 'string' },
          repos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: nullable('知识库 id；未返回时为 null'),
                name: { type: 'string' },
                namespace: { type: 'string' },
                description: { type: 'string' },
                docCount: nullable('文档数；语雀未返回时为 null'),
                public: nullable('是否公开；语雀未返回时为 null'),
                updatedAt: nullable('最后更新时间（ISO）；未返回时为 null'),
              },
            },
          },
          returned: { type: 'number' },
          total: { type: 'number' },
          truncated: { type: 'boolean' },
        },
      },
      render(args, value) {
        const rows = (value?.repos ?? []).map((repo) => `${repo.namespace}  ${repo.name}${repo.docCount === null ? '' : `（${repo.docCount} 篇）`}`)
        const head = `${value?.login ?? '?'} 的知识库：返回 ${value?.returned ?? 0}/${value?.total ?? 0}${value?.truncated ? '（还有更多，用 limit/offset 翻页）' : ''}`
        return [{ type: 'text', text: [head, ...rows].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        requireReady(readiness, '再列知识库')
        const limit = clampLimit(args?.limit, DEFAULT_REPOS_LIMIT, 100)
        const query = text(args?.q).toLowerCase()
        let cursor = Math.max(0, Math.round(Number(args?.offset) || 0))
        const pageSize = query ? 100 : limit
        const seen = []
        let pages = 0
        const me = await api.whoami()
        while (pages < MAX_LIST_PAGES) {
          const page = await api.listRepos({ login: me.login, offset: cursor, limit: pageSize })
          seen.push(...page)
          pages += 1
          if (page.length < pageSize) break
          const hits = query ? seen.filter((repo) => matches(repo.name, query) || matches(repo.namespace, query) || matches(repo.description, query)) : seen
          if (hits.length >= limit) break
          cursor += page.length
        }
        const filtered = query
          ? seen.filter((repo) => matches(repo.name, query) || matches(repo.namespace, query) || matches(repo.description, query))
          : seen
        const repos = filtered.slice(0, limit)
        return { login: me.login, repos, returned: repos.length, total: filtered.length, truncated: filtered.length > repos.length }
      } catch (error) {
        throw fail(error, '列知识库')
      }
    },
  })
}

function registerDocs(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_docs',
    description: '列出某个知识库下的文档（标题/更新时间的精简列表）。namespace 形如 login/repo-name，'
      + '先用 yuque_repos 拿到。q 在本地按标题过滤。只读。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '知识库 namespace，例如 example/mynotes' },
        q: { type: 'string', description: '可选：按标题 / slug 做子串过滤（不区分大小写）' },
        limit: { type: 'number', description: `返回条数，默认 ${DEFAULT_DOCS_LIMIT}，上限 ${MAX_LIMIT}` },
        offset: { type: 'number', description: '跳过前多少条（分页），默认 0' },
        timeoutMs: { type: 'number', description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['namespace'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          namespace: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: nullable('文档 id；未返回时为 null'),
                slug: { type: 'string' },
                title: { type: 'string' },
                updatedAt: nullable('更新时间（ISO）；未返回时为 null'),
                public: nullable('是否公开；未返回时为 null'),
                wordCount: nullable('字数；未返回时为 null'),
              },
            },
          },
          returned: { type: 'number' },
          total: nullable('本次扫描命中的条数（语雀文档列表不带总数）'),
          hasMore: { type: 'boolean' },
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((doc) => `${doc.title}  — ${doc.updatedAt ?? '?'}${doc.slug ? `  [${doc.slug}]` : ''}`)
        const head = `${value?.namespace ?? args?.namespace ?? '?'}：返回 ${value?.returned ?? 0} 篇${value?.hasMore ? '（还有更多，用 limit/offset 翻页）' : ''}`
        return [{ type: 'text', text: [head, ...rows].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        requireReady(readiness, '再列文档')
        const namespace = normalizeNamespace(args?.namespace)
        if (!namespace) throw new Error('yuque: namespace 不能为空（形如 login/repo-name，先用 yuque_repos 看）')
        const limit = clampLimit(args?.limit, DEFAULT_DOCS_LIMIT, MAX_LIMIT)
        const query = text(args?.q).toLowerCase()
        const pageSize = query ? 100 : Math.min(100, limit)
        let cursor = Math.max(0, Math.round(Number(args?.offset) || 0))
        const seen = []
        let pages = 0
        let hasMore = false
        while (pages < MAX_LIST_PAGES) {
          const page = await api.listDocs({ namespace, offset: cursor, limit: pageSize })
          seen.push(...page)
          pages += 1
          hasMore = page.length >= pageSize
          if (!hasMore) break
          const hits = query ? seen.filter((doc) => docMatches(doc, query)) : seen
          if (hits.length >= limit) break
          cursor += page.length
        }
        const filtered = query ? seen.filter((doc) => docMatches(doc, query)) : seen
        const items = filtered.slice(0, limit)
        return { namespace, items, returned: items.length, total: filtered.length, hasMore: hasMore || filtered.length > items.length }
      } catch (error) {
        throw fail(error, '列文档')
      }
    },
  })
}

function registerDocGet(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_doc_get',
    description: '读一篇语雀文档的正文（Markdown）。给 slug 或数字 id 之一。body 按 maxChars 截断，'
      + '并如实返回 truncated / totalChars。只读。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '知识库 namespace，例如 example/mynotes' },
        slug: { type: 'string', description: '文档 slug（与 id 二选一）' },
        id: { type: 'number', description: '文档数字 id（与 slug 二选一）' },
        maxChars: { type: 'number', description: `正文最多返回多少字符，默认 ${DEFAULT_MAX_READ_CHARS}，上限 ${MAX_MAX_READ_CHARS}` },
        timeoutMs: { type: 'number', description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['namespace'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          namespace: { type: 'string' },
          id: nullable('文档 id；未返回时为 null'),
          slug: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          format: { type: 'string' },
          updatedAt: nullable('更新时间（ISO）；未返回时为 null'),
          wordCount: nullable('字数；未返回时为 null'),
          truncated: { type: 'boolean' },
          totalChars: { type: 'number' },
        },
      },
      render(args, value) {
        const head = `${value?.title ?? '(无标题)'}  [${value?.namespace ?? '?'}]${value?.truncated ? `（正文已截断：${value?.totalChars ?? 0} 字符只给了前 ${(value?.body ?? '').length}）` : ''}`
        return [{ type: 'text', text: `${head}\n\n${value?.body ?? ''}` }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { settings, readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        requireReady(readiness, '再读文档')
        const namespace = normalizeNamespace(args?.namespace)
        if (!namespace) throw new Error('yuque: namespace 不能为空（形如 login/repo-name，先用 yuque_repos 看）')
        const slug = text(args?.slug)
        const rawId = args?.id
        const key = slug || (rawId === undefined || rawId === null || rawId === '' ? '' : String(rawId))
        if (!key) throw new Error('yuque: 读文档要给 slug 或 id 之一')
        const maxChars = clampMaxCharsForCall(args?.maxChars ?? settings.maxReadChars ?? DEFAULT_MAX_READ_CHARS)
        const doc = await api.getDoc({ namespace, idOrSlug: key })
        const cut = truncateBody(doc.body, maxChars)
        return {
          namespace, id: doc.id, slug: doc.slug, title: doc.title, body: cut.body, format: 'markdown',
          updatedAt: doc.updatedAt, wordCount: doc.wordCount, truncated: cut.truncated, totalChars: cut.totalChars,
        }
      } catch (error) {
        throw fail(error, '读文档')
      }
    },
  })
}

function registerSearch(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_search',
    description: '在语雀里搜文档。优先用服务端的 /search；部分账号/版本没有这个接口（404/403）时'
      + '自动降级为"遍历知识库、按标题 + 正文前 2000 字本地过滤"，并如实返回 mode: local。只读。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '要搜的关键词（必填）' },
        namespace: { type: 'string', description: '可选：只在这个知识库里搜（形如 login/repo-name）' },
        limit: { type: 'number', description: `返回条数，默认 ${DEFAULT_SEARCH_LIMIT}，上限 ${MAX_SEARCH_LIMIT}` },
        timeoutMs: { type: 'number', description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['q'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          mode: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                namespace: { type: 'string' },
                id: nullable('文档 id；未返回时为 null'),
                slug: { type: 'string' },
                title: { type: 'string' },
                snippet: { type: 'string' },
              },
            },
          },
          returned: { type: 'number' },
          scannedRepos: nullable('本地模式下扫描了几个知识库；服务端模式为 null'),
          scannedDocs: nullable('本地模式下读了几篇正文；服务端模式为 null'),
          note: nullable('关于本次结果来源/局限的说明；无需说明时为 null'),
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((item) => `${item.namespace}  ${item.title}${item.slug ? `  [${item.slug}]` : ''}\n    ${item.snippet}`)
        const head = `搜「${value?.q ?? args?.q}」（${value?.mode === 'server' ? '服务端搜索' : '本地过滤'}）：${value?.returned ?? 0} 条`
        const lines = [head, ...rows]
        if (value?.note) lines.push('', value.note)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { settings, readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        requireReady(readiness, '再搜索')
        const q = text(args?.q)
        if (!q) throw new Error('yuque: q 不能为空')
        const limit = clampLimit(args?.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
        const namespace = normalizeNamespace(args?.namespace)
        const server = await api.searchServer({ q, limit })
        if (server.available) {
          const items = server.items
            .filter((item) => !namespace || item.namespace === namespace)
            .slice(0, limit)
          return {
            q, mode: 'server', items, returned: items.length, scannedRepos: null, scannedDocs: null,
            note: items.length
              ? null
              : '服务端搜索返回 0 条。语雀的搜索接口没有在官方 OpenAPI v2 里完整定义，某些账号会恒返回空；'
                + '可以改用 yuque_docs 带 q 在单个知识库里按标题过滤。',
          }
        }
        const local = await api.searchLocal({ q, namespace, limit, defaultNamespace: settings.defaultNamespace })
        const items = local.items.slice(0, limit)
        return {
          q, mode: 'local', items, returned: items.length,
          scannedRepos: local.scannedRepos, scannedDocs: local.scannedDocs,
          note: `服务端搜索不可用（${server.reason}），已本地过滤：扫了 ${local.scannedRepos} 个知识库，`
            + `${local.scannedDocs} 篇文档读了正文前 2000 字；标题命中不再读正文。`
            + (local.truncated ? '结果达到上限，可能需要缩小范围（传 namespace）。' : ''),
        }
      } catch (error) {
        throw fail(error, '搜索')
      }
    },
  })
}

// ------------------------------------------------------------- configuration

function registerConfigure(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_configure',
    description: '改语雀插件的非秘密设置（defaultNamespace / timeoutMs / requestIntervalMs / readOnly / '
      + 'maxReadChars），并返回保存后的设置；令牌只报"已配置"布尔。**把 readOnly 关成 false 需要 confirm: true**。',
    parameters: {
      type: 'object',
      properties: {
        defaultNamespace: { type: 'string', description: '默认知识库 namespace（留空字符串=清空），例如 example/mynotes' },
        timeoutMs: { type: 'number', description: `单次请求超时（毫秒），${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS}，默认 ${DEFAULT_TIMEOUT_MS}` },
        requestIntervalMs: { type: 'number', description: `请求之间的最小间隔（毫秒），${MIN_REQUEST_INTERVAL_MS}~${MAX_REQUEST_INTERVAL_MS}，默认 ${DEFAULT_REQUEST_INTERVAL_MS}` },
        readOnly: { type: 'boolean', description: '只读开关。设成 false = 允许写工具（写时仍要各自带 confirm: true）' },
        maxReadChars: { type: 'number', description: `yuque_doc_get 的正文上限（字符），默认 ${DEFAULT_MAX_READ_CHARS}` },
        confirm: { type: 'boolean', description: '把 readOnly 关成 false 时必须为 true' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          defaultNamespace: { type: 'string' },
          timeoutMs: { type: 'number' },
          requestIntervalMs: { type: 'number' },
          readOnly: { type: 'boolean' },
          maxReadChars: { type: 'number' },
          tokenConfigured: { type: 'boolean' },
          apiBase: { type: 'string' },
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: [
            `默认知识库：${value?.defaultNamespace || '（未设置）'}`,
            `只读：${value?.readOnly === false ? '关（可写）' : '开'} ｜ 令牌：${value?.tokenConfigured ? '已配置' : '未配置'}`,
            `超时：${value?.timeoutMs}ms ｜ 请求间隔：${value?.requestIntervalMs}ms ｜ 正文上限：${value?.maxReadChars} 字符`,
            `API：${value?.apiBase}`,
          ].join('\n'),
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const patch = {}
        if (args && Object.prototype.hasOwnProperty.call(args, 'defaultNamespace')) {
          patch.defaultNamespace = normalizeNamespace(args.defaultNamespace)
        }
        if (args?.timeoutMs !== undefined) patch.timeoutMs = clampTimeoutMs(args.timeoutMs)
        if (args?.requestIntervalMs !== undefined) patch.requestIntervalMs = clampRequestIntervalMs(args.requestIntervalMs)
        if (args?.maxReadChars !== undefined) patch.maxReadChars = clampMaxReadChars(args.maxReadChars)
        if (args?.readOnly !== undefined) {
          const next = args.readOnly !== false
          if (next === false && args?.confirm !== true) {
            throw new Error(
              'yuque: 关掉只读等于打开写权限（写操作每次仍要各自的 confirm: true）。'
              + '请再调用一次，带上 readOnly: false 与 confirm: true。',
            )
          }
          patch.readOnly = next
        }
        const saved = Object.keys(patch).length
          ? await writeSettingsFile(deps.dshHome, patch)
          : mergeConfig(await readSettingsFile(deps.dshHome), deps.config)
        const record = await readToken(ctx)
        return {
          defaultNamespace: saved.defaultNamespace,
          timeoutMs: saved.timeoutMs,
          requestIntervalMs: saved.requestIntervalMs,
          readOnly: saved.readOnly !== false,
          maxReadChars: saved.maxReadChars,
          tokenConfigured: record.configured === true,
          apiBase: API_BASE,
        }
      } catch (error) {
        throw fail(error, '改设置')
      }
    },
  })
}

/**
 * Register all twelve tools. The returned disposer unregisters them, so
 * disable/enable behaves exactly like a host restart (plugin spec 5).
 *
 * @param {object} ctx cordis host context
 * @param {{ config?: object, fetchImpl?: typeof fetch, dshHome?: string }} [options]
 */
export function registerTools(ctx, options = {}) {
  const deps = {
    config: options.config,
    fetchImpl: options.fetchImpl,
    dshHome: options.dshHome ?? resolveDshHome(),
  }
  const disposers = []
  for (const register of [
    registerTokenTools, registerRepos, registerDocs, registerDocGet, registerSearch,
    registerConfigure, registerWriteTools, registerImportTools,
  ]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Unregistering must not throw during unload; the host is going away.
      }
    }
  }
}
