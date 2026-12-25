/**
 * Shared test scaffolding for the github plugin.
 *
 * Everything here is **fake**: no test in this plugin ever opens a socket. The
 * HTTP layer takes its `fetch` by injection, so "did the plugin call the
 * network" is answered by counting calls on the fake, not by observing a server.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { registerTools } from '../src/tools.js'
import { writeSettingsFile } from '../src/settings.js'

/** A realistic-looking PAT: classic tokens are `ghp_` + 36 alphanumerics. */
export const TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwx'

/** Fake `credentials` service, matching the methods this plugin uses. */
export function fakeCredentials() {
  const records = new Map()
  return {
    records,
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key), writable: true }
    },
  }
}

/**
 * A fake cordis context that reproduces the inject rule instead of being a plain
 * object: reaching an undeclared service **throws** rather than returning
 * undefined (plugin spec, "假 ctx 必须模拟 cordis 的 inject 规则"). A plain
 * object here would make the suite pass on code that explodes on a real host.
 */
export function cordisLikeCtx(services = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert', 'slots', 'remote'])
  const target = { get: (key) => services[key] }
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
}

/** JSON response helper; `headers` may be a plain object (the HTTP layer allows both). */
export function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body)
    },
  }
}

/**
 * Recording fake fetch. `handler(url, init)` returns a response or throws.
 * `calls` keeps the exact init objects so a test can assert on headers and body.
 */
export function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init)
  }
  impl.calls = calls
  impl.count = () => calls.length
  return impl
}

/** Answer that never resolves until the request's own deadline aborts it. */
export function hangingFetch() {
  const calls = []
  const impl = (url, init) => {
    calls.push({ url, init })
    return new Promise((resolve, reject) => {
      const signal = init?.signal
      const abort = () => {
        const error = new Error('The operation was aborted due to timeout')
        error.name = 'TimeoutError'
        reject(error)
      }
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort)
    })
  }
  impl.calls = calls
  impl.count = () => calls.length
  return impl
}

/** Collect registered tool definitions into a name -> definition map. */
export function toolRegistry() {
  const tools = new Map()
  return {
    tools,
    service: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
}

/** A settings file written straight to disk, the way a tool would leave it. */
export function settingsFixture(overrides = {}) {
  return {
    accounts: [{ alias: 'work', login: 'alice', apiBase: 'https://api.github.test' }],
    defaultAccount: 'work',
    readOnly: true,
    timeoutMs: 30000,
    ...overrides,
  }
}

/**
 * Seed a credentials record for one alias - in the **one** shape the host store
 * admits (`kind` + `key`). The fake service does not validate, which is exactly
 * why `settings.test.mjs` pins the field set on its own.
 */
export async function seedSecret(credentials, alias, secret = TOKEN) {
  await credentials.modifyRecord(`github/${alias}`, () => ({ kind: 'api-key', key: secret }))
}

/** Authorization header of the first recorded call. */
export function authHeaderOf(call) {
  const headers = call?.init?.headers ?? {}
  return headers.Authorization ?? headers.authorization ?? null
}

/** The query string of one recorded call, as a URLSearchParams. */
export function queryOf(call) {
  return new URL(call.url).searchParams
}

/**
 * A handler that answers every route the read tools use, so a test can walk all
 * of them with one `withGithub({ handler: defaultRoutes() })`.
 */
export function defaultRoutes(overrides = {}) {
  return (url, init) => {
    const method = String(init?.method ?? 'GET').toUpperCase()
    const path = new URL(url).pathname
    for (const route of overrides.routes ?? []) {
      if (method === route.method && path.endsWith(route.path)) return jsonResponse(route.status ?? 200, route.body, route.headers)
    }
    if (method === 'GET' && path === '/user') {
      return jsonResponse(200, {
        login: 'alice', name: 'Alice Zhang', html_url: 'https://github.com/alice',
        public_repos: 12, total_private_repos: 3, followers: 4,
      }, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4998', 'x-ratelimit-reset': '1893456000' })
    }
    if (method === 'GET' && /\/repos\/[^/]+\/[^/]+$/.test(path)) {
      return jsonResponse(200, {
        full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' }, private: false,
        archived: false, description: '小部件', default_branch: 'main', language: 'JavaScript',
        stargazers_count: 7, forks_count: 2, open_issues_count: 5, pushed_at: '2026-10-01T00:00:00Z',
        updated_at: '2026-10-02T00:00:00Z', html_url: 'https://github.com/acme/widgets',
        visibility: 'public', topics: ['dsh'], size: 128, subscribers_count: 3, has_issues: true,
        created_at: '2025-01-01T00:00:00Z', license: { spdx_id: 'MIT' },
      })
    }
    if (method === 'GET' && path === '/user/repos') return jsonResponse(200, [])
    if (method === 'GET' && path.endsWith('/issues')) return jsonResponse(200, [])
    if (method === 'GET' && path.endsWith('/pulls')) return jsonResponse(200, [])
    if (method === 'GET' && path.endsWith('/actions/runs')) return jsonResponse(200, { total_count: 0, workflow_runs: [] })
    if (method === 'POST' && path.endsWith('/comments')) {
      return jsonResponse(201, { id: 9001, html_url: 'https://github.com/acme/widgets/issues/1#c9001', created_at: '2026-10-20T00:00:00Z' })
    }
    if (method === 'POST' && path.endsWith('/issues')) {
      return jsonResponse(201, {
        number: 42, title: '开个 issue', state: 'open', html_url: 'https://github.com/acme/widgets/issues/42',
      })
    }
    throw new Error(`测试没有给这个路由准备响应：${method} ${path}`)
  }
}

/** Build a throwaway DSH_HOME + the wiring the tools need. */
export async function withGithub(options = {}) {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'github-test-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome

  const credentials = options.noCredentials ? null : fakeCredentials()
  const ctx = cordisLikeCtx({ credentials: credentials ?? undefined, logger: { info() {} } })
  const registry = toolRegistry()
  const toolsCtx = new Proxy(ctx, {
    get(object, prop, receiver) {
      if (prop === 'tools') return registry.service
      return Reflect.get(object, prop, receiver)
    },
  })

  const settings = settingsFixture(options.settings)
  await writeSettingsFile(dshHome, settings)
  const alias = options.alias ?? (settings.defaultAccount || 'work')
  if (credentials && options.token !== null) {
    await seedSecret(credentials, alias, options.token ?? TOKEN)
  }

  const fetchImpl = fakeFetch(options.handler ?? (() => {
    throw new Error('测试没有提供 fetch handler —— 这次调用本来不该发出请求')
  }))
  registerTools(toolsCtx, { config: options.config, fetchImpl })

  return {
    dshHome,
    credentials,
    ctx,
    fetchImpl,
    settings,
    alias,
    tool(name) {
      const definition = registry.tools.get(name)
      if (!definition) throw new Error(`没有注册工具 ${name}（已注册：${[...registry.tools.keys()].join(',')}）`)
      return definition
    },
    names: () => [...registry.tools.keys()],
    async cleanup() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(dshHome, { recursive: true, force: true })
    },
  }
}

/**
 * The host requires tool return values to be **lossless JSON**: an `undefined`
 * property is dropped by `JSON.stringify`, the round trip no longer matches, and
 * the whole tool call fails with `value is not lossless JSON` (plugin spec 6).
 * Copied from `test/operations.test.mjs`, where the trap was
 * first hit on a real host.
 */
export function assertLossless(value, where = '$') {
  if (value === undefined) assertFail(`${where} 是 undefined——宿主会判定"不是无损 JSON"`)
  if (typeof value === 'number' && !Number.isFinite(value)) assertFail(`${where} 是 ${value}——JSON 会把它变成 null`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${where}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) assertLossless(inner, `${where}.${key}`)
  }
}

function assertFail(message) {
  throw new Error(`无损 JSON 断言失败：${message}`)
}
