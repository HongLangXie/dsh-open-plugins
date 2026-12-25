/**
 * Shared test scaffolding for the webvault plugin.
 *
 * Everything here is **fake**: no test opens a socket (this plugin never makes a
 * request) and no test touches the real DSH_HOME - each one gets a throwaway
 * temporary directory.
 *
 * The fake `ctx` is deliberately **stricter** than the real host is comfortable
 * with: reaching a service that was not injected throws, exactly like cordis.
 * A plain object here would let `ctx.credentials` through and the suite would go
 * green on code that explodes on a real host (plugin spec 5).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { registerTools } from '../src/tools.js'
import { writeSettingsFile } from '../src/settings.js'

/**
 * Fake `credentials` service: the three methods this plugin uses, plus a call
 * log so "did the removal actually delete the record" is answerable.
 */
export function fakeCredentials() {
  const records = new Map()
  const calls = { read: [], modify: [], delete: [] }
  return {
    records,
    calls,
    async readRecord(key) {
      calls.read.push(key)
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      calls.modify.push(key)
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      calls.delete.push(key)
      records.delete(key)
    },
    async describeRecord(key) {
      return { configured: records.has(key), writable: true }
    },
  }
}

/**
 * A fake cordis context that reproduces the inject rule instead of being a plain
 * object: an undeclared service **throws** rather than returning undefined.
 * @param {object} [services] the services reachable through `ctx.get(key)`
 * @param {{ effect?: (cb: () => unknown, label?: string) => unknown }} [options]
 */
export function cordisLikeCtx(services = {}, options = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert', 'slots', 'remote'])
  const target = {
    get: (key) => services[key],
    logger: { info() {}, warn() {}, error() {} },
  }
  if (typeof options.effect === 'function') target.effect = options.effect
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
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

/**
 * A throwaway DSH_HOME wired into the registered tools.
 * @param {{ config?: object, noCredentials?: boolean, settings?: object, effect?: Function }} [options]
 */
export async function withWebvault(options = {}) {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'webvault-test-'))
  const credentials = options.noCredentials ? null : fakeCredentials()
  const ctx = cordisLikeCtx(
    { credentials: credentials ?? undefined },
    { effect: options.effect },
  )
  const registry = toolRegistry()
  const toolsCtx = new Proxy(ctx, {
    get(object, prop, receiver) {
      if (prop === 'tools') return registry.service
      return Reflect.get(object, prop, receiver)
    },
  })

  await writeSettingsFile(dshHome, options.settings ?? {})
  const dispose = registerTools(toolsCtx, { dshHome, config: options.config ?? {} })

  return {
    dshHome,
    ctx,
    toolsCtx,
    credentials,
    registry,
    dispose,
    names: () => [...registry.tools.keys()],
    tool(name) {
      const definition = registry.tools.get(name)
      if (!definition) throw new Error(`没有注册工具 ${name}（已注册：${[...registry.tools.keys()].join(',')}）`)
      return definition
    },
    /** Run one tool exactly as the host would. */
    call(name, args = {}) {
      return this.tool(name).execute(args)
    },
    async cleanup() {
      await rm(dshHome, { recursive: true, force: true })
    },
  }
}

/**
 * Reject anything the host would refuse as "not lossless JSON": `undefined`
 * properties, `NaN`/`Infinity`, functions, class instances.
 * @param {unknown} value
 * @param {string} [at]
 */
export function assertLossless(value, at = 'value') {
  if (value === null) return
  const type = typeof value
  if (type === 'undefined') throw new Error(`${at} 是 undefined —— 宿主会判"不是无损 JSON"`)
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${at} 是 ${value} —— 宿主会判"不是无损 JSON"`)
    return
  }
  if (type === 'string' || type === 'boolean') return
  if (type !== 'object') throw new Error(`${at} 的类型 ${type} 不能过 JSON 边界`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${at}[${index}]`))
    return
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) throw new Error(`${at} 不是普通对象（${proto?.constructor?.name}）`)
  for (const [key, item] of Object.entries(value)) assertLossless(item, `${at}.${key}`)
}

/** Lossless check **plus** a real serialization round-trip. */
export function assertRoundTrip(value, at = 'value') {
  assertLossless(value, at)
  const roundTripped = JSON.parse(JSON.stringify(value))
  if (JSON.stringify(roundTripped) !== JSON.stringify(value)) {
    throw new Error(`${at} 过一遍 JSON 往返就变了 —— 宿主会判"有损"`)
  }
}
