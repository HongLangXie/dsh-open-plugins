/**
 * Shared test scaffolding for the youdao plugin.
 *
 * Everything here is **fake**: no test in this plugin ever opens a socket. The
 * HTTP layer takes its `fetch` by injection; `fakeYoudaoServer()` below answers
 * the four endpoints this plugin uses from an in-memory tree, so a tool test
 * exercises URL building, form encoding, parsing and the append flow end to end
 * without a network.
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createRuntime } from '../src/runtime.js'
import { normalizePath } from '../src/paths.js'
import { registerTools } from '../src/tools.js'

/** A cookie header fixture. Every value is deliberately long and distinctive. */
export const CSTK = 'CSTK-0123456789abcdef'
export const SESS = 'SESS-fedcba9876543210'
export const LOGIN = 'me%40example.com'
export const COOKIE_HEADER = `YNOTE_CSTK=${CSTK}; YNOTE_LOGIN=${LOGIN}; YNOTE_SESS=${SESS}`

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
 * object here would let code that explodes on a real host pass the suite.
 */
export function cordisLikeCtx(services = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert', 'slots', 'remote'])
  const target = { get: (key) => services[key] }
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      // Declared services are readable as properties (`ctx.tools`), exactly like
      // a real cordis context; anything undeclared already threw above.
      return services[prop] ?? Reflect.get(object, prop, receiver)
    },
  })
}

/** JSON response helper. */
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

/** Plain-text response helper (note bodies are not JSON). */
export function textResponse(status, body) {
  return jsonResponse(status, body)
}

/** Recording fake fetch. `handler(url, init)` returns a response or throws. */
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

/** A throwaway DSH_HOME under the OS temp dir. */
export async function makeTempHome(prefix = 'dsh-youdao-') {
  return mkdtemp(path.join(tmpdir(), prefix))
}

/**
 * Build a full plugin runtime plus a fresh tool registry.
 * @param {object} [options]
 */
export function makeHarness(options = {}) {
  // No default: a missing dshHome would silently read/write the *real*
  // `~/.dsh`, which is exactly the kind of thing tests must never do.
  if (!options.dshHome) throw new Error('makeHarness 需要 dshHome（别读真 DSH_HOME）')
  const credentials = options.credentials ?? fakeCredentials()
  const registry = toolRegistry()
  const ctx = cordisLikeCtx({ tools: registry.service, credentials, logger: { info() {} } })
  const runtime = createRuntime(ctx, {
    config: options.config ?? {},
    dshHome: options.dshHome,
    fetchImpl: options.fetchImpl,
    now: options.now,
    sleep: options.sleep ?? (async () => {}),
  })
  const dispose = registerTools(ctx, runtime)
  return { ctx, runtime, tools: registry.tools, dispose, credentials }
}

/**
 * Assert a tool result is lossless JSON: no `undefined`, no NaN/Infinity, no
 * Date/Map/Set, and a JSON round-trip that equals the original (plugin spec 6).
 * @param {unknown} value
 * @param {string} [label]
 */
export function assertLossless(value, label = 'value') {
  const seen = new Set()
  const walk = (node, at) => {
    if (node === undefined) throw new Error(`${label}: ${at} 是 undefined —— 宿主会判为有损 JSON`)
    if (typeof node === 'number' && !Number.isFinite(node)) {
      throw new Error(`${label}: ${at} 不是有限数字（NaN/Infinity 会变成 null）`)
    }
    if (typeof node === 'function' || typeof node === 'symbol' || typeof node === 'bigint') {
      throw new Error(`${label}: ${at} 是 ${typeof node}，不能 JSON 序列化`)
    }
    if (node === null || typeof node !== 'object') return
    if (node instanceof Date || node instanceof Map || node instanceof Set) {
      throw new Error(`${label}: ${at} 是 ${node.constructor.name}，序列化会变形`)
    }
    if (seen.has(node)) throw new Error(`${label}: ${at} 有循环引用`)
    seen.add(node)
    if (Array.isArray(node)) node.forEach((item, index) => walk(item, `${at}[${index}]`))
    else for (const [key, item] of Object.entries(node)) walk(item, `${at}.${key}`)
    seen.delete(node)
  }
  walk(value, '$')
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${label}: JSON 往返不相等（有损）`)
  return value
}

/** Execute one registered tool and check its value is lossless JSON. */
export async function callTool(harness, name, args = {}) {
  const definition = harness.tools.get(name)
  if (!definition) throw new Error(`没有注册工具：${name}`)
  const value = await definition.execute(args)
  return assertLossless(value, name)
}

/**
 * In-memory Youdao personal API.
 *
 * Answers `getByPath`, `listPageByParentId`, `method=download` and
 * `method=push`, checks the `cstk` query parameter like the real service does,
 * and keeps the pushed forms so a test can assert on them.
 *
 * @param {{ nodes?: Array<object>, rootId?: string, cstk?: string, onPush?: Function,
 *   pushFailure?: string, failWith?: Function }} [options]
 */
export function fakeYoudaoServer(options = {}) {
  const cstk = options.cstk ?? CSTK
  const rootId = options.rootId ?? 'ROOT-ID-0001'
  const nodes = [
    { id: rootId, name: '根目录', parentId: '', isDir: true, body: '' },
    ...(options.nodes ?? []),
  ]
  const calls = []
  const pushLog = []

  const findById = (id) => nodes.find((node) => node.id === id) ?? null
  const childrenOf = (id) => nodes.filter((node) => node.parentId === id)

  function findByPath(rawPath) {
    const wanted = normalizePath(rawPath)
    if (wanted === '/') return nodes[0]
    let parent = nodes[0]
    let current = null
    for (const part of wanted.split('/').filter(Boolean)) {
      current = nodes.find((node) => node.parentId === parent.id && node.name === part) ?? null
      if (!current) return null
      parent = current
    }
    return current
  }

  function pathOf(node) {
    const parts = []
    let current = node
    let guard = 0
    while (current?.parentId && guard < 32) {
      guard += 1
      parts.unshift(current.name)
      current = findById(current.parentId)
    }
    return parts.length ? `/${parts.join('/')}` : '/'
  }

  const fileEntryOf = (node) => ({
    id: node.id,
    name: node.name,
    dir: node.isDir,
    modifyTimeForSort: Date.parse('2026-10-01T08:30:00Z'),
    createTimeForSort: Date.parse('2026-09-01T08:30:00Z'),
  })

  const respond = (status, body) => jsonResponse(status, body)

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url)
    const search = parsed.searchParams
    calls.push({ url, init, method: init.method ?? 'GET', search, pathname: parsed.pathname })
    if (search.get('cstk') !== cstk) return respond(401, { error: 'invalid cstk' })
    if (typeof options.failWith === 'function') {
      const override = options.failWith(url, init)
      if (override) return override
    }

    if (parsed.pathname.endsWith('/yws/api/personal/file')) {
      const node = findByPath(search.get('path') ?? '/')
      if (!node) return respond(200, {})
      return respond(200, { fileEntry: fileEntryOf(node) })
    }
    if (parsed.pathname.includes('/yws/api/personal/file/')) {
      const dirId = decodeURIComponent(parsed.pathname.split('/').pop())
      const children = childrenOf(dirId)
      return respond(200, { count: children.length, entries: children.map((node) => ({ fileEntry: fileEntryOf(node) })) })
    }
    if (parsed.pathname.endsWith('/yws/api/personal/sync')) {
      const syncMethod = search.get('method')
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ''))
      if (syncMethod === 'download') {
        const node = findById(form.fileId)
        if (!node) return respond(200, JSON.stringify({ success: false, error: 'file not found' }))
        return respond(200, node.body ?? '')
      }
      if (syncMethod === 'push') {
        const observed = options.onPush ? options.onPush(form) : undefined
        pushLog.push({ form, observed })
        if (options.pushFailure) return respond(200, JSON.stringify({ success: false, error: options.pushFailure }))
        if (form.req_from === 'create') {
          if (!findById(form.fileId)) {
            nodes.push({ id: form.fileId, name: form.name, parentId: form.parentId, isDir: false, body: form.bodyString })
          }
        } else {
          const node = findById(form.fileId)
          if (node) node.body = form.bodyString
        }
        return respond(200, JSON.stringify({ success: true }))
      }
      return respond(400, 'unknown sync method')
    }
    return respond(404, 'not found')
  }

  return { fetchImpl, calls, pushLog, nodes, rootId, cstk, findById, findByPath, pathOf, childrenOf }
}
