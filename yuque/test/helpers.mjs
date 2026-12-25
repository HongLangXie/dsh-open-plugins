/**
 * Shared test scaffolding for the yuque plugin.
 *
 * Everything here is **fake**: no test in this plugin ever opens a socket. The
 * HTTP layer takes its `fetch` by injection, so "did the plugin call the
 * network" is answered by counting calls on the fake, not by observing a server.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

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
 * undefined. A plain object here would make the suite pass on code that explodes
 * on a real host.
 */
export function cordisLikeCtx(services = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert'])
  const target = { get: (key) => services[key] }
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      // A declared service is reachable both ways, like a real cordis context.
      if (prop in services) return services[prop]
      return Reflect.get(object, prop, receiver)
    },
  })
}

/** JSON response helper (headers may be a plain object, like the real fetch). */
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

/** Parse a recorded call's URL into `{ path, query }` (api prefix dropped). */
export function routeOf(call) {
  const url = new URL(String(call.url))
  const prefix = '/api/v2'
  const pathname = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname
  return { path: pathname, query: url.searchParams, url: String(call.url) }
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

/** A settings file written straight to disk (missing file = built-in defaults). */
export async function makeHome(settings = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-yuque-'))
  if (Object.keys(settings).length) {
    const dir = path.join(home, 'yuque')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  }
  return home
}

/** The default fixture: writable so the write tools can be exercised. */
export function settingsFixture(overrides = {}) {
  return {
    defaultNamespace: 'alice/mynotes',
    readOnly: true,
    timeoutMs: 30000,
    requestIntervalMs: 300,
    maxReadChars: 20000,
    ...overrides,
  }
}

/**
 * Seed the token in the **one** shape the host store admits (`kind` + `key`).
 * The fake service does not validate, which is why `settings.test.mjs` pins the
 * field set on its own.
 */
export async function seedToken(credentials, token) {
  await credentials.modifyRecord('yuque/token', () => ({ kind: 'api-key', key: token }))
}

/** A long-enough fake token: `requireTokenText` refuses anything under 8 chars. */
export const FAKE_TOKEN = 'yq_test_token_0123456789abcdef'

/**
 * Assert a value survives a JSON round trip unchanged - the host's "lossless
 * JSON" rule, which a plain deepEqual in a test does not catch (plugin spec 6).
 */
export function assertLossless(value, at = '$') {
  if (value === null) return
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${at}: 非有限数字（NaN/Infinity）会被序列化成 null`)
    return
  }
  if (type === 'undefined') throw new Error(`${at}: undefined 会被 JSON 丢掉，宿主判为"有损"`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${at}[${index}]`))
    return
  }
  if (type === 'object') {
    const roundTripped = JSON.parse(JSON.stringify(value))
    assert.deepEqual(Object.keys(roundTripped).sort(), Object.keys(value).sort(), `${at}: 往返后键集变了（有 undefined 值？）`)
    assert.deepEqual(roundTripped, value, `${at}: 往返后值变了`)
    for (const [key, item] of Object.entries(value)) assertLossless(item, `${at}.${key}`)
    return
  }
  throw new Error(`${at}: ${type} 不是 JSON 能表达的类型`)
}

/** Call a registered tool by name. */
export async function callTool(registry, name, args) {
  const tool = registry.tools.get(name)
  if (!tool) throw new Error(`工具没注册：${name}`)
  return tool.execute(args)
}
